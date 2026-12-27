defmodule Mix.Tasks.Lattice.ExportVectors.DualAuthorityFixture do
  @moduledoc false

  use Lattice.Replica

  state do
    field(:clerk_locked?, authority: :clerk, default: false)
    field(:mayor_locked?, authority: :mayor, default: false)
  end

  command(:close_clerk, [], do: [{:clerk_locked?, {:write, true}}])
  command(:close_mayor, [], do: [{:mayor_locked?, {:write, true}}])

  succession(:clerk, to: "realm:successor", after: {:dormant_ticks, 3})
  succession(:mayor, to: "realm:successor", after: {:dormant_ticks, 3})
end

defmodule Mix.Tasks.Lattice.ExportVectors.PolicyFixture do
  @moduledoc false

  # Plan 158 Wave A2 export fixture: mirrors the shape of
  # `Lattice2.ApplicationPolicyContextTest.PolicyReplica` (the RED regression
  # this corpus builds on) so the exported vectors prove the EXIT wording
  # against the same policy the BEAM tests already pin, rather than a
  # divergent stand-in. Event payloads are plain string-keyed maps (not
  # tuples) so `Jason.encode!/1` can serialize materialized state directly.

  use Lattice.Replica

  alias Lattice.Op

  state do
    field(:events, merge: :causal_list, default: [])
  end

  command(:source, [:label], do: [{:events, {:append, %{"kind" => "source", "label" => label}}}])

  command(:reference, [:target_id],
    do: [{:events, {:append, %{"kind" => "reference", "target" => target_id}}}]
  )

  command(:deny, [:label], do: [{:events, {:append, %{"kind" => "denied", "label" => label}}}])

  command(:claim, [:key, :label],
    do: [{:events, {:append, %{"kind" => "claim", "key" => key, "label" => label}}}]
  )

  # `deny` is unconditionally application-denied -- a minimal, unambiguous
  # source of the `:application_denied` reason for the target-reason-taxonomy
  # and state-exclusion vectors.
  def command_op_status(%Op{body: {:deny, [_label]}}, _visible_ids, _context),
    do: {:error, :application_denied}

  # `reference` requires its `target_id` to be a causally-visible, honored
  # `source` op -- exactly the causal-context contract Plan 158 Wave A2 adds:
  # a concurrent/future op (present in the log but outside `visible_ids`) is
  # `:application_target_not_visible`; a causally-visible but quarantined
  # target (regardless of which precedence tier denied it) is
  # `:application_target_quarantined`; a causally-visible, honored, wrong-kind
  # target is `:application_wrong_target`.
  def command_op_status(
        %Op{body: {:reference, [target_id]}},
        visible_ids,
        %{visible_ops: visible_ops, verdicts: verdicts}
      ) do
    cond do
      not MapSet.member?(visible_ids, target_id) ->
        {:error, :application_target_not_visible}

      not Map.has_key?(visible_ops, target_id) ->
        {:error, :application_target_not_visible}

      Map.get(verdicts, target_id) != :honored ->
        {:error, :application_target_quarantined}

      not match?(%Op{kind: :command, body: {:source, [_]}}, visible_ops[target_id]) ->
        {:error, :application_wrong_target}

      true ->
        :ok
    end
  end

  def command_op_status(_op, _visible_ids, _context), do: :ok

  # Full-frontier: concurrently `claim`ed keys resolve to exactly one
  # canonical (smallest-id) winner; every other individually-honored claim on
  # that key loses as `:application_conflict`. This is the one phase allowed
  # to compare concurrent ops (Plan 158 Wave A2).
  def command_conflicts(ops, verdicts, ancestors) do
    ops
    |> Map.values()
    |> Enum.filter(fn
      %Op{id: id, kind: :command, body: {:claim, [_key, _label]}} ->
        Map.get(verdicts, id) == :honored

      _other ->
        false
    end)
    |> Enum.group_by(fn %Op{body: {:claim, [key, _label]}} -> key end)
    |> Enum.reduce(%{}, fn {_key, claims}, conflicts ->
      claims
      |> Enum.sort_by(& &1.id)
      |> conflict_losers(ancestors)
      |> Enum.reduce(conflicts, &Map.put(&2, &1.id, :application_conflict))
    end)
  end

  defp conflict_losers([], _ancestors), do: []

  defp conflict_losers([winner | rest], ancestors) do
    Enum.filter(rest, fn candidate ->
      winner_visible = Map.get(ancestors, candidate.id, MapSet.new())
      candidate_visible = Map.get(ancestors, winner.id, MapSet.new())

      not MapSet.member?(winner_visible, winner.id) and
        not MapSet.member?(candidate_visible, candidate.id)
    end)
  end
end

defmodule Mix.Tasks.Lattice.ExportVectors do
  @moduledoc """
  Export TypeScript client conformance vectors from `Lattice.Sim`.

  The exported JSON is Tier A only: op ids are opaque handles, and the TS
  reducer must reproduce Sim's state, quarantine set, and deterministic order.
  Tier B canonical bytes stay absent until the CBOR/ADR-P08 work lands.
  """

  use Mix.Task

  alias Lattice.Authority
  alias Lattice.Authority.{BeaconCertificate, Consent, Delegation, SuccessionCertificate}
  alias Lattice.Canonical
  alias Lattice.Carrier.Wire, as: CarrierWire
  alias Lattice.Carrier.WireVocabulary
  alias Lattice.{Identity, Log, Op, Sim, Sync}
  alias Mix.Tasks.Lattice.ExportVectors.DualAuthorityFixture
  alias Mix.Tasks.Lattice.ExportVectors.PolicyFixture
  alias Toolshed.Tool
  alias Township.Matter

  @shortdoc "Export Lattice.Sim conformance vectors for the TS client"
  @zoning_replica "replica:matter:zoning-variance-24"
  @join_replica "replica:matter:join-w0"
  @succession_replica "replica:matter:succession-w3"
  @unproven_succession_replica "replica:matter:succession-unproven-tick"
  @witnessed_succession_replica "replica:matter:succession-witnessed-recovery"
  @genesis_projection_replica "replica:matter:genesis-projection-parity"
  @witnessed_recovery_realms [
    "clerk",
    "resident",
    "witness_a",
    "witness_b",
    "witness_c",
    "mallory",
    "mallory_witness_a",
    "mallory_witness_b"
  ]
  @genesis_projection_realms [
    "clerk",
    "resident",
    "witness_a",
    "witness_b",
    "witness_c",
    "mallory"
  ]
  @random_realms ["clerk", "resident", "neighbor"]
  @randomized_seeds [101, 202, 303, 404, 505]
  @carrier_replica "replica:matter:township-g1"
  @carrier_seed "township-g1"
  @carrier_realms ["clerk", "resident"]
  # Resolved against the umbrella root (not the cwd) so a run from `apps/lattice_core` agrees.
  @umbrella_root Path.expand("../../../../..", __DIR__)
  @vectors_dir Path.join(@umbrella_root, "clients/lattice-client/test/vectors")
  @vocabulary_path Path.join(@umbrella_root, "clients/lattice-client/src/wire_vocabulary.ts")

  @impl Mix.Task
  def run(argv) do
    {opts, _, _} = OptionParser.parse(argv, strict: [out: :string])
    out = opts[:out] || @vectors_dir
    File.mkdir_p!(out)

    for scenario <- scenarios() do
      path = Path.join(out, "#{scenario.name}.json")
      File.write!(path, Jason.encode!(to_vector(scenario), pretty: true))
      Mix.shell().info("wrote #{path}")
    end

    write_lifecycle(out)
    write_size_exempt(out)

    # Only a run into the committed vectors directory regenerates src/; a scratch --out
    # directory (the tests') has no side effect on the tree.
    if Path.expand(out) == @vectors_dir do
      File.write!(@vocabulary_path, vocabulary_ts())
      Mix.shell().info("wrote #{@vocabulary_path}")
    end

    :ok
  end

  # Row 823: a handover is exempt from the size limit only when its delegation carries a valid
  # signature. A subdirectory: these are authoring answers, not a reducer vector.
  defp write_size_exempt(out) do
    path = Path.join([out, "size_exempt", "handover.json"])
    File.mkdir_p!(Path.dirname(path))
    File.write!(path, Jason.encode!(size_exempt_handover(), pretty: true))
    Mix.shell().info("wrote #{path}")
  end

  defp size_exempt_handover do
    replica = "replica:matter:size-exempt-handover"

    [clerk, resident] =
      Enum.map(["clerk", "resident"], &Identity.from_seed(&1, "size-exempt:#{&1}"))

    handover_id = &Base.url_encode64(:crypto.hash(:sha256, &1), padding: false)
    deps = for i <- 1..1_500, do: handover_id.("dep:#{i}")

    d =
      Delegation.new(clerk, replica, resident.pub,
        ops: [:post],
        roles: [:clerk],
        parent_id: handover_id.("parent")
      )

    <<first, rest::binary>> = d.sig
    bad_sig = %{d | sig: <<Bitwise.bxor(first, 1), rest::binary>>}
    bad_id = %{d | id: handover_id.("another id")}

    encoding =
      Canonical.delegation_bytes(
        d.replica,
        d.issuer,
        d.audience,
        d.parent_id,
        d.ops,
        d.roles,
        d.live,
        d.expires_epoch
      )

    other_key = %{d | sig: Identity.sign(resident, encoding)}

    cases =
      for {name, body} <- [
            {"transfer", {:transfer, :clerk, d, 1}},
            {"transfer with an altered signature", {:transfer, :clerk, bad_sig, 1}},
            {"transfer with an altered id", {:transfer, :clerk, bad_id, 1}},
            {"transfer signed by another key", {:transfer, :clerk, other_key, 1}},
            {"succeed", {:succeed, :clerk, d, 1}},
            {"succeed with an altered signature", {:succeed, :clerk, bad_sig, 1}}
          ] do
        expected =
          case Op.authored(clerk, replica, deps, :authority, body) do
            {:ok, _} -> "authored"
            {:error, :op_too_large} -> "op_too_large"
          end

        frame = clerk |> Op.new(replica, [], :authority, body) |> CarrierWire.encode_op()
        %{name: name, kind: "authority", body: frame["body"], expected: expected}
      end

    %{
      generatedBy: "Lattice.Op.authored/6",
      replica: replica,
      depCount: length(deps),
      cases: cases
    }
  end

  # Row 805: the ended-log predicate. A subdirectory, because conformance loads every
  # top-level .json as a reducer vector.
  defp write_lifecycle(out) do
    path = Path.join([out, "lifecycle", "tombstoned.json"])
    File.mkdir_p!(Path.dirname(path))
    vector = %{generatedBy: "Lattice.Authority.tombstoned?/1", cases: lifecycle_cases()}
    File.write!(path, Jason.encode!(vector, pretty: true))
    Mix.shell().info("wrote #{path}")
  end

  defp lifecycle_cases do
    [
      lifecycle_root_thread(),
      lifecycle_root_space(),
      lifecycle_none(),
      lifecycle_member(),
      lifecycle_admin_not_root(),
      lifecycle_other_root_key(),
      lifecycle_foreign_replica(),
      lifecycle_bad_signature(),
      lifecycle_missing_dependency(),
      lifecycle_later_posts(),
      lifecycle_concurrent_posts(),
      lifecycle_no_genesis()
    ]
  end

  defp lifecycle_sim(module, name, realms \\ ["owner", "member"]) do
    Sim.new(module, "replica:lifecycle:#{name}", realms, seed: "lifecycle")
    |> Sim.create_replica(hd(realms))
    |> elem(0)
  end

  defp lifecycle_end(sim, realm),
    do: Sim.append(sim, realm, :tombstone, {:tombstone, sim.replica})

  defp lifecycle_post(sim, realm, text),
    do: Sim.append(sim, realm, :command, {:post, [text]}, cap: hd(sim.caps[realm]).id)

  defp lifecycle_member_joins(sim) do
    {sim, _} = Sim.grant(sim, "owner", "member", ops: [:post], roles: [])
    Sim.sync_all(sim)
  end

  defp lifecycle_frames(sim, realm \\ "owner"), do: carrier_ops(Sim.log(sim, realm))

  # `expected` is only ever the BEAM's answer for a log that accepted the listed frames;
  # `intended` stops a fixture that no longer shows what its name says.
  defp lifecycle_case(name, sim, frames, intended) do
    log =
      Enum.reduce(frames, Log.new(sim.replica), fn frame, log ->
        {:ok, op} = CarrierWire.decode_op(frame)
        log |> Log.accept(op) |> elem(1)
      end)

    expected = Lattice.Authority.tombstoned?(log)

    if expected != intended do
      raise "lifecycle case #{name}: BEAM answers #{expected}, intended #{intended}"
    end

    product = sim.module |> Module.split() |> Enum.join(".")
    %{name: name, product: product, replica: sim.replica, frames: frames, expected: expected}
  end

  defp lifecycle_root_thread do
    {sim, _} = lifecycle_sim(Treehouse.Thread, "root") |> lifecycle_end("owner")
    lifecycle_case("root tombstone", sim, lifecycle_frames(sim), true)
  end

  defp lifecycle_root_space do
    {sim, _} = lifecycle_sim(Treehouse.Space, "root-space") |> lifecycle_end("owner")
    lifecycle_case("root tombstone of a Space", sim, lifecycle_frames(sim), true)
  end

  defp lifecycle_none do
    sim = lifecycle_sim(Treehouse.Thread, "none")
    lifecycle_case("no tombstone", sim, lifecycle_frames(sim), false)
  end

  defp lifecycle_member do
    sim = lifecycle_sim(Treehouse.Thread, "member") |> lifecycle_member_joins()
    {sim, _} = lifecycle_end(sim, "member")
    lifecycle_case("non-root member tombstone", sim, lifecycle_frames(sim, "member"), false)
  end

  defp lifecycle_admin_not_root do
    sim = lifecycle_sim(Treehouse.Space, "admin")
    {sim, _} = Sim.transfer(sim, "owner", "member", :admin, ops: [:remove_member])
    sim = Sim.sync_all(sim)

    if Lattice.Authority.holder(Treehouse.Space, Sim.log(sim, "member"), :admin) !=
         Sim.identity(sim, "member").pub,
       do: raise("lifecycle admin transfer was not honored")

    {sim, _} = lifecycle_end(sim, "member")
    lifecycle_case("admin who is not root", sim, lifecycle_frames(sim, "member"), false)
  end

  defp lifecycle_other_root_key do
    other = lifecycle_sim(Treehouse.Thread, "other", ["stranger"])

    sim =
      lifecycle_sim(Treehouse.Thread, "other-key", ["owner", "stranger"])
      |> Sim.sync_all()

    if Sim.identity(sim, "stranger").pub != Sim.identity(other, "stranger").pub,
      do: raise("lifecycle stranger is not the other replica's root")

    {sim, _} = lifecycle_end(sim, "stranger")
    lifecycle_case("root key of another replica", sim, lifecycle_frames(sim, "stranger"), false)
  end

  defp lifecycle_foreign_replica do
    sim = lifecycle_sim(Treehouse.Thread, "beside")
    {foreign, _} = lifecycle_sim(Treehouse.Space, "beside-ended") |> lifecycle_end("owner")
    frames = lifecycle_frames(sim) ++ lifecycle_frames(foreign)
    lifecycle_case("foreign replica tombstone beside this log", sim, frames, false)
  end

  defp lifecycle_bad_signature do
    {sim, tombstone} = lifecycle_sim(Treehouse.Thread, "signature") |> lifecycle_end("owner")
    <<first, rest::binary>> = tombstone.sig
    forged = carrier_frame(%{tombstone | sig: <<rem(first + 1, 256), rest::binary>>})

    frames =
      Enum.map(lifecycle_frames(sim), fn frame ->
        if frame["id"] == tombstone.id, do: forged, else: frame
      end)

    lifecycle_case("root tombstone with a bad signature", sim, frames, false)
  end

  defp lifecycle_missing_dependency do
    sim = lifecycle_sim(Treehouse.Thread, "missing")
    {sim, post} = lifecycle_post(sim, "owner", "held back")
    {sim, _} = lifecycle_end(sim, "owner")
    frames = Enum.reject(lifecycle_frames(sim), &(&1["id"] == post.id))
    lifecycle_case("root tombstone with an unheld dependency", sim, frames, false)
  end

  defp lifecycle_later_posts do
    sim = lifecycle_sim(Treehouse.Thread, "later") |> lifecycle_member_joins()
    {sim, _} = lifecycle_end(sim, "owner")
    {sim, _} = sim |> Sim.sync_all() |> lifecycle_post("member", "after the end")
    lifecycle_case("root tombstone then a later post", sim, lifecycle_frames(sim, "member"), true)
  end

  defp lifecycle_concurrent_posts do
    sim = lifecycle_sim(Treehouse.Thread, "concurrent") |> lifecycle_member_joins()
    {sim, _} = lifecycle_end(sim, "owner")
    {sim, _} = lifecycle_post(sim, "member", "meanwhile")
    sim = Sim.sync_all(sim)
    lifecycle_case("root tombstone beside a concurrent post", sim, lifecycle_frames(sim), true)
  end

  defp lifecycle_no_genesis do
    sim = lifecycle_sim(Treehouse.Thread, "no-genesis")
    owner = Sim.identity(sim, "owner")
    op = Op.new(owner, sim.replica, [], :tombstone, {:tombstone, sim.replica})
    lifecycle_case("no genesis", sim, [carrier_frame(op)], false)
  end

  # The TypeScript runtime loads the same closed wire vocabulary the BEAM does (plan 190).
  # It is written to src/, never into the vectors directory: conformance loads every
  # top-level .json there as a vector.
  defp vocabulary_ts do
    names = Enum.map_join(WireVocabulary.names(), "", &"  #{Jason.encode!(&1)},\n")

    reasons =
      WireVocabulary.reasons()
      |> Enum.map(&Atom.to_string/1)
      |> Enum.sort()
      |> Enum.map_join("", &"  #{Jason.encode!(&1)},\n")

    """
    // GENERATED by `mix lattice.export_vectors` from Lattice.Carrier.WireVocabulary
    // (apps/lattice_core/lib/lattice/carrier/wire_vocabulary.ex). Do not edit by hand.
    //
    // Plan 190: carrier op admission depends only on the frame bytes and this closed list of
    // atom names, in both runtimes.

    export const WIRE_VOCABULARY: readonly string[] = [
    #{names}];

    export const WIRE_REPORT_REASONS: readonly string[] = [
    #{reasons}];

    const WIRE_VOCABULARY_SET: ReadonlySet<string> = new Set(WIRE_VOCABULARY);

    export function isWireVocabularyName(name: string): boolean {
      return WIRE_VOCABULARY_SET.has(name);
    }
    """
  end

  defp scenarios do
    fixed = [
      township_join_w0(),
      township_zoning_variance_24(),
      township_succession_w3(),
      township_succession_unproven_tick(),
      township_succession_witnessed_recovery(),
      township_genesis_projection_parity(),
      township_authority_forged_root(),
      township_authority_embedded_replica_bypass(),
      township_authority_forged_delegation_id(),
      township_authority_forged_delegation_sig(),
      township_authority_delegation_id_collision(),
      township_authority_forged_transfer(),
      township_authority_double_transfer(),
      township_authority_unattenuated_transfer(),
      township_authority_rooted_transfer_not_holder(),
      township_authority_unrooted_grant(),
      township_authority_succession_capability_laundering(),
      township_authority_rooted_grant_as_genesis(),
      township_authority_nongenesis_root(),
      township_authority_cross_role_succession_transfer(),
      township_authority_revoked_transfer(),
      township_authority_revoked_succession(),
      township_authority_conflicting_succession_policy(),
      township_authority_unarmed_succession_policy(),
      township_authority_malformed_recovery_policy(),
      township_authority_incomplete_recovery_policy(),
      township_authority_malformed_dormant_stale_claim(),
      township_authority_malformed_dormant_claim(),
      township_authority_successorless_policy(),
      township_authority_non_map_policy(),
      township_authority_non_atom_policy_key(),
      township_authority_delegation_width(),
      township_authority_succession_short_holder(),
      township_authority_beacon_policy_non_atom_key(),
      township_authority_succession_shared_name(),
      township_authority_shared_name_keys(),
      township_authority_holder_field_name(),
      township_authority_two_role_genesis(),
      township_authority_dormant_succession_stale_holder(),
      township_authority_dormant_succession_stale_acquire(),
      township_authority_command_shaped_revoke(),
      township_authority_succession_genesis_poisoning(),
      township_authority_replayed_genesis(),
      township_authority_malformed_heartbeat(),
      township_authority_malformed_transfer(),
      township_authority_undeclared_role_tick(),
      township_authority_tuple_arity(),
      township_authority_id_bytes(),
      township_authority_cap_on_non_command(),
      township_authority_non_atom_role(),
      township_authority_repeated_genesis_policy(),
      township_authority_repeated_genesis_successorless(),
      township_authority_repeated_genesis_wide_policy(),
      township_authority_repeated_genesis_non_map(),
      township_foreign_replica_injection(),
      township_authority_cross_replica_replay(),
      township_link_election(),
      township_capability_missing(),
      township_capability_invalid(),
      township_capability_wrong_audience(),
      township_capability_operation_not_granted(),
      township_capability_not_visible(),
      township_capability_role_not_granted(),
      township_capability_revoked_causal(),
      township_capability_revoked_chain(),
      township_revoke_unauthorized(),
      township_lease_valid_causal(),
      township_lease_expired(),
      township_lease_expired_chain(),
      township_lease_renewed(),
      township_beacon_unauthorized(),
      township_beacon_witnessed_advance(),
      township_beacon_witnessed_subthreshold(),
      township_beacon_witnessed_founder_loss(),
      township_beacon_witnessed_concurrent(),
      township_beacon_witnessed_horizon(),
      township_beacon_witnessed_unbound_root(),
      township_beacon_witnessed_large_policy_integer(),
      township_beacon_witnessed_policy_metadata(),
      township_beacon_witnessed_certificate_metadata(),
      township_beacon_witnessed_high_integer_metadata(),
      township_wire_malformed_atom_refusal(),
      township_wire_delegation_shape_refusal(),
      township_wire_malformed_term_refusal(),
      township_wire_noncanonical_integer_refusal(),
      township_wire_depth_refusal(),
      township_wire_high_ticks(),
      township_wire_high_dormant_ticks(),
      township_wire_high_integer_positions(),
      township_wire_high_recovery_claims(),
      township_wire_high_recovery_policies(),
      township_delegation_chain(),
      township_wire_number_spelling_refusal(),
      township_wire_reader_agreement(),
      township_beacon_witnessed_high_legacy(),
      township_beacon_witnessed_high_nonroot(),
      township_beacon_witnessed_raw_duplicate_deps(),
      township_policy_honored_target(),
      township_policy_target_reason_taxonomy(),
      township_policy_concurrent_target_not_visible(),
      township_policy_application_denied_excluded_from_state(),
      township_policy_full_frontier_conflict_delivery_order(),
      township_policy_partial_frontier_reclassification(),
      township_causal_list_partition(),
      township_partial_log_lww(),
      toolshed_custody_consent(),
      toolshed_consent_request_id_bytes(),
      treehouse_space_membership(),
      treehouse_space_roles(),
      treehouse_space_succession(),
      treehouse_thread_archive(),
      treehouse_thread_conflicts(),
      treehouse_space_map_order(),
      treehouse_thread_role_names(),
      treehouse_space_role_names(),
      treehouse_space_role_names_bounded(),
      township_role_names(),
      toolshed_role_names(),
      township_carrier_w1()
    ]

    fixed ++ Enum.map(@randomized_seeds, &township_random/1)
  end

  # Historical signed fixtures retain their original pre-catalog ceiling.
  defp treehouse_preview_commands,
    do: [
      :create_space,
      :create_thread,
      :issue_invitation,
      :revoke_invitation,
      :admit_member,
      :remove_member
    ]

  defp treehouse_space_map_order do
    sim =
      Sim.new(Treehouse.Space, "treehouse:space:map-order", ["root"],
        seed: "treehouse-space:map_order"
      )

    {sim, _} = Sim.create_replica(sim, "root", ops: treehouse_preview_commands())
    values = ["One more", "One", "One\"", "One/", "One\\", "One]", "One\u{10000}", "One\u{E000}"]

    sim =
      Enum.reduce(values, sim, fn title, sim ->
        Sim.command(sim, "root", :create_thread, ["same-replica", title]) |> elem(0)
      end)

    sim =
      Enum.reduce(values, sim, fn replica, sim ->
        Sim.command(sim, "root", :create_thread, [replica, "same-title"]) |> elem(0)
      end)

    treehouse_scenario("treehouse_space_map_order", sim, Sim.log(sim, "root"), [
      %{name: "complete", log: Sim.log(sim, "root")}
    ])
  end

  defp treehouse_space_membership do
    sim =
      Sim.new(Treehouse.Space, "treehouse:space:membership", ["root", "alice", "bob"],
        seed: "treehouse-membership"
      )

    {sim, _} = Sim.create_replica(sim, "root", ops: treehouse_preview_commands())
    {sim, _} = Sim.command(sim, "root", :create_space, ["Canopy"])
    {sim, _} = Sim.command(sim, "root", :create_thread, ["treehouse:thread:one", "One"])
    alice = Base.encode64(Sim.identity(sim, "alice").pub)
    bob = Base.encode64(Sim.identity(sim, "bob").pub)
    {sim, invite} = Sim.command(sim, "root", :issue_invitation, [alice, ["treehouse:thread:one"]])
    signature = Treehouse.Invitation.accept(Sim.identity(sim, "alice"), Sim.replica(sim), invite)
    {sim, _} = Sim.command(sim, "root", :admit_member, [invite.id, bob, "member", signature])
    {sim, _} = Sim.command(sim, "root", :admit_member, [invite.id, alice, "member", signature])
    admitted = Sim.log(sim, "root")
    {sim, _} = Sim.command(sim, "root", :admit_member, [invite.id, alice, "member", signature])
    {sim, _} = Sim.command(sim, "root", :revoke_invitation, [invite.id])
    {sim, _} = Sim.command(sim, "root", :admit_member, [invite.id, alice, "member", signature])
    {sim, _} = Sim.command(sim, "root", :remove_member, [alice])
    {sim, _} = Sim.command(sim, "root", :issue_invitation, ["bad-key", ["treehouse:thread:one"]])
    {sim, _} = Sim.command(sim, "root", :create_thread, [nil, 42])
    {sim, _} = Sim.command(sim, "root", :issue_invitation, [[alice], ["treehouse:thread:one"]])
    {sim, _} = Sim.command(sim, "root", :revoke_invitation, [[invite.id]])
    {sim, _} = Sim.command(sim, "root", :admit_member, [invite.id, alice, ["member"], signature])
    {sim, _} = Sim.command(sim, "root", :create_thread, ["\u{E000}", "BMP"])
    {sim, _} = Sim.command(sim, "root", :create_thread, ["\u{10000}", "Supplementary"])

    {sim, bob_invite} =
      Sim.command(sim, "root", :issue_invitation, [
        bob,
        ["treehouse:thread:one", "\u{E000}", "\u{10000}"]
      ])

    scope = ["treehouse:thread:one", "\u{E000}", "\u{10000}"]
    {sim, alice_invite} = Sim.command(sim, "root", :issue_invitation, [alice, scope])

    alice_signature =
      Treehouse.Invitation.accept(Sim.identity(sim, "alice"), Sim.replica(sim), alice_invite)

    bob_signature =
      Treehouse.Invitation.accept(Sim.identity(sim, "bob"), Sim.replica(sim), bob_invite)

    {_, left} =
      Sim.command(sim, "root", :admit_member, [alice_invite.id, alice, "member", alice_signature])

    {_, right} =
      Sim.command(sim, "root", :admit_member, [bob_invite.id, bob, "member", bob_signature])

    {log, %{pending: []}} = Sync.deliver(Sim.log(sim, "root"), [left, right])
    {reverse, %{pending: []}} = Sync.deliver(Sim.log(sim, "root"), [right, left])

    unless Lattice.state(Treehouse.Space, log) == Lattice.state(Treehouse.Space, reverse),
      do: raise("Treehouse admission-order divergence")

    treehouse_scenario("treehouse_space_membership", sim, log, [
      %{name: "admitted", log: admitted}
    ])
  end

  defp treehouse_space_succession do
    # Legacy/root-only replay qualification: this is not R04's bounded family.
    sim =
      Sim.new(Treehouse.Space, "treehouse:space:succession", ["root", "alice", "bob"],
        seed: "treehouse-space:succession"
      )

    {sim, _} =
      Sim.create_replica(sim, "root",
        ops: treehouse_preview_commands(),
        policies: %{
          admin: %{
            successor: "alice",
            recovery: %{mode: :witnessed, version: 1, witnesses: ["root", "bob"], threshold: 2}
          }
        }
      )

    {sim, _} = Sim.command(sim, "root", :create_space, ["Before succession"])
    sim = Sim.sync_all(sim)
    before = Sim.log(sim, "root")
    {sim, _} = Sim.succeed(sim, "alice", :admin, witnesses: ["root", "bob"], ops: [:create_space])
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "alice", :create_space, ["Witnessed role replay"])
    {sim, _} = Sim.command(sim, "root", :create_space, ["Stale founder"])
    sim = Sim.sync_all(sim)

    treehouse_scenario("treehouse_space_succession", sim, Sim.log(sim, "root"), [
      %{name: "before succession", log: before}
    ])
  end

  defp treehouse_space_roles do
    sim =
      Sim.new(Treehouse.Space, "treehouse:space:roles", ["root", "alice", "bob"],
        seed: "treehouse-space:roles"
      )

    {sim, genesis} = Sim.create_replica(sim, "root", ops: treehouse_preview_commands())
    {:genesis, parent, _} = genesis.body
    root = Sim.identity(sim, "root")
    alice = Sim.identity(sim, "alice")
    bob = Sim.identity(sim, "bob")
    log = Sim.log(sim, "root")
    {moderator, moderator_cap} = Treehouse.Space.change_moderator(root, log, alice.pub, parent)
    log = Log.append!(log, moderator)
    {admin, admin_cap} = Treehouse.Space.transfer_admin(root, log, bob.pub, parent)
    log = Log.append!(log, admin)
    transferred = log
    {stale, _} = Treehouse.Space.change_moderator(root, log, bob.pub, parent)
    {current, _} = Treehouse.Space.change_moderator(alice, log, bob.pub, moderator_cap)
    log = log |> Log.append!(stale) |> Log.append!(current)

    name =
      Op.new(bob, log.replica, Log.frontier(log), :command, {:create_space, ["Transferred"]},
        cap: admin_cap.id
      )

    forged =
      Delegation.genesis(alice, log.replica,
        ops: MapSet.to_list(parent.ops),
        roles: [:admin, :moderator]
      )

    impostor = Op.new(alice, log.replica, [], :authority, {:genesis, forged, %{}})
    log = log |> Log.append!(name) |> Log.append!(impostor)

    treehouse_scenario("treehouse_space_roles", sim, log, [
      %{name: "independent holders", log: transferred}
    ])
  end

  defp treehouse_thread_setup(name) do
    sim =
      Sim.new(Treehouse.Thread, "treehouse:thread:" <> name, ["root", "alice", "bob"],
        seed: "treehouse-thread:" <> name
      )

    {sim, _} = Sim.create_replica(sim, "root")
    {sim, _} = Sim.command(sim, "root", :create_thread, ["Canopy"])
    {sim, _} = Sim.grant(sim, "root", "alice", ops: [:post, :author_edit, :author_tombstone])
    {sim, _} = Sim.grant(sim, "root", "bob", ops: [:post, :author_edit, :author_tombstone])
    Sim.sync_all(sim)
  end

  defp treehouse_thread_archive do
    sim = treehouse_thread_setup("archive")
    {sim, post} = Sim.command(sim, "alice", :post, ["retained"])
    {sim, other} = Sim.command(sim, "alice", :post, ["moderated"])
    {sim, edit} = Sim.command(sim, "alice", :author_edit, [post.id, post.id, "edited"])
    sim = Sim.sync_all(sim)
    {sim, forged} = Sim.command(sim, "bob", :author_edit, [post.id, edit.id, "forged"])
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "alice", :author_edit, [post.id, forged.id, "laundered"])
    sim = Sim.sync_all(sim)
    before_archive = Sim.log(sim, "root")
    {sim, _} = Sim.command(sim, "root", :archive_thread, [])
    {sim, _} = Sim.command(sim, "root", :archive_thread, [])
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "alice", :post, ["late"])
    {sim, _} = Sim.command(sim, "alice", :author_edit, [post.id, edit.id, "late edit"])
    {sim, _} = Sim.command(sim, "alice", :author_tombstone, [post.id, edit.id])
    {sim, _} = Sim.command(sim, "bob", :author_tombstone, [post.id, edit.id])
    {sim, _} = Sim.command(sim, "root", :moderator_tombstone, [other.id, other.id])
    sim = Sim.sync_all(sim)

    treehouse_scenario("treehouse_thread_archive", sim, Sim.log(sim, "root"), [
      %{name: "before archive", log: before_archive}
    ])
  end

  defp treehouse_thread_conflicts do
    sim = treehouse_thread_setup("conflicts")
    {sim, post} = Sim.command(sim, "alice", :post, ["original"])
    sim = Sim.sync_all(sim)
    {_, left} = Sim.command(sim, "alice", :author_edit, [post.id, post.id, "left"])
    {_, right} = Sim.command(sim, "alice", :author_edit, [post.id, post.id, "right"])
    {_, archive} = Sim.command(sim, "root", :archive_thread, [])
    {_, concurrent_post} = Sim.command(sim, "alice", :post, ["concurrent"])
    base = Sim.log(sim, "root")
    {log, report} = Sync.deliver(base, [left, right, archive, concurrent_post])
    {reverse, reverse_report} = Sync.deliver(base, [concurrent_post, archive, right, left])

    unless report.pending == [] and reverse_report.pending == [] and
             Lattice.state(Treehouse.Thread, log) == Lattice.state(Treehouse.Thread, reverse),
           do: raise("Treehouse delivery-order divergence")

    treehouse_scenario("treehouse_thread_conflicts", sim, log, [
      %{name: "before partition", log: base}
    ])
  end

  # A transfer or succession moves a declared role. One that names anything else, such as a state
  # field, moves no holder, writes no field and has no reason of its own.
  defp treehouse_thread_role_names do
    treehouse_role_names("treehouse_thread_role_names", Treehouse.Thread, fn sim ->
      {sim, _} = Sim.command(sim, "root", :create_thread, ["Canopy"])
      {sim, {:post, ["cited"]}, :none}
    end)
  end

  defp treehouse_space_role_names do
    treehouse_role_names("treehouse_space_role_names", Treehouse.Space, &space_role_names_setup/1)
  end

  # The bounded family judges every succession, whatever its role names.
  defp treehouse_space_role_names_bounded do
    nonce = :crypto.hash(:sha256, "role-names") |> Base.url_encode64(padding: false)

    treehouse_role_names(
      "treehouse_space_role_names_bounded",
      Treehouse.Space,
      &space_role_names_setup/1,
      "replica:treehouse:space:#{nonce}#authority:bounded-continuation-v1"
    )
  end

  defp space_role_names_setup(sim) do
    {sim, _} = Sim.command(sim, "root", :create_space, ["Grove"])
    # Every Space command needs a role, so the cited delegation is found and then lacks it.
    {sim, {:create_thread, ["thread:cited", "Cited"]}, :role_not_granted}
  end

  defp treehouse_role_names(name, module, setup, replica \\ nil) do
    ["treehouse", kind, suffix] = String.split(name, "_", parts: 3)
    replica = replica || "treehouse:#{kind}:#{suffix}"

    {sim, log, before} =
      role_names_log(module, replica, "treehouse-#{kind}:#{suffix}", setup)

    treehouse_scenario(name, sim, log, [%{name: "before role ops", log: before}])
  end

  defp township_role_names do
    role_names_scenario("township_role_names", Matter, "replica:matter:role-names", fn sim ->
      {sim, _} = Sim.command(sim, "root", :set_title, ["Agenda"])
      {sim, {:post, ["cited"]}, :none}
    end)
  end

  defp toolshed_role_names do
    role_names_scenario("toolshed_role_names", Tool, "replica:tool:role-names", fn sim ->
      {sim, _} = Sim.command(sim, "root", :describe, ["6ft ladder"])
      {sim, {:note_condition, ["cited"]}, :none}
    end)
  end

  defp role_names_scenario(name, module, replica, setup) do
    {sim, log, before} = role_names_log(module, replica, name, setup)
    realms = realm_index(sim)

    %{
      name: name,
      kind: "adversarial",
      module: module,
      log: log,
      realms: realms,
      perspectives: [%{name: "before role ops", log: before}],
      replica: log.replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(module, log)
    }
  end

  defp role_names_log(module, replica, seed, setup) do
    sim = Sim.new(module, replica, ["root", "member", "outsider"], seed: seed)
    {sim, genesis} = Sim.create_replica(sim, "root")
    {:genesis, root_cap, _policies} = genesis.body
    {sim, {command, args}, cited_reason} = setup.(sim)
    {sim, member_cap} = Sim.grant(sim, "root", "member", ops: [command])
    sim = Sim.sync_all(sim)
    before = Sim.log(sim, "root")
    [root, member, outsider] = Enum.map(["root", "member", "outsider"], &Sim.identity(sim, &1))

    passed_on =
      Delegation.new(member, sim.replica, outsider.pub, ops: [command], parent_id: member_cap.id)

    from_holder =
      Delegation.new(root, sim.replica, member.pub, ops: [command], parent_id: root_cap.id)

    claim = Delegation.new(outsider, sim.replica, outsider.pub, ops: [command])
    unrooted = Delegation.new(outsider, sim.replica, outsider.pub, ops: [])

    fields = module.__lattice_fields__() |> Enum.map(&elem(&1, 0)) |> Enum.sort()
    first = hd(fields)

    # `:none` is an op with no reason. Only the bounded family gives an undeclared role one.
    {tick_reason, continuation_reason} =
      if String.contains?(sim.replica, "#authority:"),
        do: {:continuation_required, :malformed_term},
        else: {:none, :unauthorized_continuation}

    # `:post` is a wire name that is no field here, and any VM that loads the modules knows it.
    undeclared =
      Enum.flat_map(fields ++ [:post], fn name ->
        [
          {"member", {:transfer, name, passed_on, 0}, :none},
          {"root", {:transfer, name, from_holder, 0}, :none},
          {"outsider", {:succeed, name, claim, 3}, tick_reason}
        ]
      end) ++
        [
          {"outsider", {:transfer, first, unrooted, 0}, :unrooted_delegation},
          {"outsider", {:succeed, first, claim, {:witnessed, %{}}}, tick_reason},
          {"outsider", {:succeed, first, claim, {:continuation_v1, %{}}}, continuation_reason},
          {"root",
           {:genesis, Delegation.genesis(root, sim.replica, ops: [command], roles: [first]), %{}},
           :none}
        ]

    {sim, undeclared_reasons} = append_role_ops(sim, undeclared)
    log = Sim.log(sim, "root")

    unless Lattice.state(module, log) == Lattice.state(module, before) and
             Authority.analyze(module, log).holders == Authority.analyze(module, before).holders do
      raise "expected an undeclared role to move no state and no holder"
    end

    role = module |> authority_roles() |> Enum.min()

    held =
      Delegation.new(root, sim.replica, member.pub,
        ops: [command],
        roles: [role],
        parent_id: root_cap.id
      )

    claimed = Delegation.new(outsider, sim.replica, outsider.pub, ops: [command], roles: [role])

    real_claim_reason =
      if tick_reason == :none, do: :unauthorized_succession, else: :continuation_required

    {sim, role_reasons} =
      append_role_ops(sim, [
        {"member", {:transfer, role, passed_on, 0}, :invalid_transfer},
        {"outsider", {:succeed, role, claimed, 3}, real_claim_reason},
        {"root", {:transfer, role, held, 0}, :none}
      ])

    # The delegation each role op carries is judged on its own, whatever the role names.
    {sim, cited} = Sim.command(sim, "outsider", command, args, cap: passed_on.id)
    {sim, refused} = Sim.command(sim, "outsider", command, args, cap: claim.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "root")

    command_reasons =
      role_reason(cited, cited_reason) ++ role_reason(refused, :invalid_capability)

    expected = Enum.sort(undeclared_reasons ++ role_reasons ++ command_reasons)

    actual = authority_quarantine(module, log)

    unless actual == expected,
      do:
        raise(
          "unexpected role-name reasons: #{inspect(actual -- expected)} instead of #{inspect(expected -- actual)}"
        )

    unless Authority.holder(module, log, role) == member.pub,
      do: raise("expected the declared role to move")

    {sim, log, before}
  end

  # One causal chain, so each op is the latest writer when it is appended.
  defp append_role_ops(sim, entries) do
    {reasons, sim} =
      Enum.flat_map_reduce(entries, sim, fn {realm, body, reason}, acc ->
        {acc, op} = Sim.append(acc, realm, :authority, body)
        {role_reason(op, reason), Sim.sync_all(acc)}
      end)

    {sim, reasons}
  end

  defp role_reason(_op, :none), do: []
  defp role_reason(op, reason), do: [[op.id, Atom.to_string(reason)]]

  defp treehouse_scenario(name, sim, log, perspectives) do
    realms = realm_index(sim)
    observation = Treehouse.ReadModel.observe(sim.module, log)

    %{
      name: name,
      kind: "treehouse",
      module: sim.module,
      log: log,
      realms: realms,
      perspectives: perspectives,
      replica: log.replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      canonicalOps: canonical_ops(log),
      treehouseObservation: %{
        "operationCount" => observation.operation_count,
        "posts" =>
          Enum.map(
            observation.posts,
            &%{"id" => &1.id, "author" => Base.encode64(&1.author), "text" => &1.text}
          )
      },
      authorityQuarantine: authority_quarantine(sim.module, log)
    }
  end

  defp township_zoning_variance_24 do
    sim = Sim.new(Matter, @zoning_replica, ["clerk", "resident"], seed: "township")

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {sim, _grant} =
      Sim.grant(sim, "clerk", "resident", ops: [:admit, :post, :set_summary, :set_title])

    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "clerk", :admit, ["clerk"])
    {sim, _} = Sim.command(sim, "clerk", :admit, ["resident"])
    {sim, _} = Sim.command(sim, "clerk", :set_title, ["Zoning Variance #24"])
    {sim, _} = Sim.command(sim, "clerk", :post, ["clerk: hearing Tue 6pm"])
    {sim, _} = Sim.command(sim, "resident", :post, ["resident: I will attend"])

    sim = Sim.partition(sim, "clerk", "resident")
    {clerk_branch, _} = Sim.command(sim, "clerk", :set_summary, ["Leaning approve"])
    {resident_branch, _} = Sim.command(sim, "resident", :set_summary, ["Needs traffic study"])

    {resident_branch, _} =
      Sim.command(resident_branch, "resident", :post, ["resident: posted while offline"])

    healed = resident_branch |> Sim.heal("clerk", "resident") |> Sim.sync_all()
    {healed, _close} = Sim.command(healed, "clerk", :close_matter, [])

    {healed, _transfer} =
      Sim.transfer(healed, "clerk", "resident", :clerk,
        at_tick: 1,
        ops: [:close_matter, :reopen_matter]
      )

    {stale_branch, _stale} = Sim.command(clerk_branch, "clerk", :reopen_matter, [])

    {merged, _left_report, _right_report} =
      Sync.reconcile(Sim.log(healed, "clerk"), Sim.log(stale_branch, "clerk"))

    realms = realm_index(healed)

    %{
      name: "township_zoning_variance_24",
      log: merged,
      realms: realms,
      perspectives: [
        %{name: "clerk_mid_partition", log: Sim.log(clerk_branch, "clerk")},
        %{name: "resident_mid_partition", log: Sim.log(resident_branch, "resident")}
      ],
      replica: Sim.replica(healed),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(merged),
      authorityQuarantine: authority_quarantine(merged)
    }
  end

  defp township_join_w0 do
    sim = Sim.new(Matter, @join_replica, ["clerk", "resident"], seed: "township:w0")

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {sim, _grant} = Sim.grant(sim, "clerk", "resident", ops: [:admit, :post, :set_summary])
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "clerk", :admit, ["clerk"])
    {sim, _} = Sim.command(sim, "clerk", :admit, ["resident"])
    sim = Sim.sync_all(sim)

    %{
      name: "township_join_w0",
      log: Sim.log(sim, "resident"),
      realms: realm_index(sim),
      perspectives: []
    }
  end

  defp township_succession_w3 do
    sim = Sim.new(Matter, @succession_replica, ["clerk", "resident"], seed: "township:w3")

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {sim, _grant} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "clerk", :post, ["a durable civic record"])
    {sim, _heartbeat} = Sim.heartbeat(sim, "clerk", :clerk, 1)
    sim = Sim.sync_all(sim)

    {stale_branch, _stale_close} = Sim.command(sim, "clerk", :close_matter, [])

    {sim, _succession} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 4,
        ops: [:close_matter, :reopen_matter]
      )

    sim = Sim.sync_all(sim)
    {sim, _resident_close} = Sim.command(sim, "resident", :close_matter, [])
    sim = Sim.sync_all(sim)

    {merged, _left_report, _right_report} =
      Sync.reconcile(Sim.log(sim, "clerk"), Sim.log(stale_branch, "clerk"))

    realms = realm_index(sim)

    %{
      name: "township_succession_w3",
      log: merged,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(merged),
      authorityQuarantine: authority_quarantine(merged)
    }
  end

  defp township_succession_unproven_tick do
    sim =
      Sim.new(Matter, @unproven_succession_replica, ["clerk", "resident"],
        seed: "township:succession-unproven-tick"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    sim = Sim.sync_all(sim)

    {sim, succession} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 1_000_000,
        ops: [:close_matter, :reopen_matter]
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    realms = realm_index(sim)

    %{
      name: "township_succession_unproven_tick",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(log),
      successionOperationId: succession.id,
      tickProvenance: "author_asserted_untrusted"
    }
  end

  defp township_succession_witnessed_recovery do
    sim =
      Sim.new(Matter, @witnessed_succession_replica, @witnessed_recovery_realms,
        seed: "township:succession-witnessed-recovery"
      )

    {sim, genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{
          clerk: %{
            successor: "resident",
            recovery: %{
              mode: :witnessed,
              version: 1,
              witnesses: ["witness_a", "witness_b", "witness_c"],
              threshold: 2
            }
          }
        }
      )

    clerk = Sim.identity(sim, "clerk")
    mallory = Sim.identity(sim, "mallory")
    mallory_witness_a = Sim.identity(sim, "mallory_witness_a")
    mallory_witness_b = Sim.identity(sim, "mallory_witness_b")

    impostor_recovery = %{
      mode: :witnessed,
      version: 1,
      witnesses: [mallory_witness_a.pub, mallory_witness_b.pub],
      threshold: 2
    }

    impostor_delegation =
      Delegation.genesis(mallory, Sim.replica(sim),
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    {sim, impostor_genesis} =
      Sim.append(
        sim,
        "mallory",
        :authority,
        {:genesis, impostor_delegation,
         %{clerk: %{successor: mallory.pub, recovery: impostor_recovery}}}
      )

    {:ok, impostor_claim} =
      SuccessionCertificate.claim(
        Sim.replica(sim),
        :clerk,
        clerk.pub,
        genesis.id,
        mallory.pub,
        impostor_recovery
      )

    impostor_certificate =
      SuccessionCertificate.new(impostor_claim, [mallory_witness_a, mallory_witness_b])

    {sim, impostor_succession} =
      Sim.succeed(sim, "mallory", :clerk, certificate: impostor_certificate)

    sim = Sim.sync_all(sim)
    {sim, denied} = Sim.succeed(sim, "resident", :clerk, witnesses: ["witness_a"])

    {sim, honored} =
      Sim.succeed(sim, "resident", :clerk, witnesses: ["witness_a", "witness_b"])

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    realms = realm_index(sim)
    analysis = Authority.analyze(Matter, log)
    %{recovery: recovery} = Map.fetch!(analysis.policies, :clerk)
    {:ok, normalized_policy} = SuccessionCertificate.normalize_policy(recovery)

    {:succeed, :clerk, _delegation, {:witnessed, %{claim: claim}}} = honored.body

    %{
      name: "township_succession_witnessed_recovery",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(log),
      witnessedRecovery: %{
        "deniedOperationId" => denied.id,
        "honoredOperationId" => honored.id,
        "impostorPolicyGenesisOperationId" => impostor_genesis.id,
        "impostorPolicySuccessionOperationId" => impostor_succession.id,
        "policyId" => claim.policy_id,
        "claim" => witnessed_claim_json(claim),
        "policy" => witnessed_policy_json(normalized_policy)
      }
    }
  end

  defp township_genesis_projection_parity do
    sim =
      Sim.new(Matter, @genesis_projection_replica, @genesis_projection_realms,
        seed: "township:genesis-projection-parity"
      )

    {sim, first_genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{
          clerk: %{
            successor: "resident",
            recovery: %{
              mode: :witnessed,
              version: 1,
              witnesses: ["witness_a", "witness_b"],
              threshold: 2
            }
          }
        }
      )

    first_log = Sim.log(sim, "clerk")
    first_analysis = Authority.analyze(Matter, first_log)
    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    witness_b = Sim.identity(sim, "witness_b")
    witness_c = Sim.identity(sim, "witness_c")

    second_recovery = %{
      mode: :witnessed,
      version: 1,
      witnesses: [witness_b.pub, witness_c.pub],
      threshold: 2
    }

    second_policy = %{successor: resident.pub, recovery: second_recovery}

    second_delegation =
      Delegation.genesis(clerk, Sim.replica(sim),
        ops: [:close_matter],
        roles: [:clerk],
        live: true
      )

    {sim, second_genesis} =
      Sim.append(
        sim,
        "clerk",
        :authority,
        {:genesis, second_delegation, %{clerk: second_policy}}
      )

    sim = Sim.sync_all(sim)
    mallory = Sim.identity(sim, "mallory")

    impostor_delegation =
      Delegation.genesis(mallory, Sim.replica(sim),
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    impostor_policy = %{
      successor: mallory.pub,
      recovery: %{
        mode: :witnessed,
        version: 1,
        witnesses: [mallory.pub],
        threshold: 1
      }
    }

    {sim, impostor_genesis} =
      Sim.append(
        sim,
        "mallory",
        :authority,
        {:genesis, impostor_delegation, %{clerk: impostor_policy}}
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    realms = realm_index(sim)
    analysis = Authority.analyze(Matter, log)

    first_epoch = Map.fetch!(first_analysis.holder_epochs, :clerk)
    current_epoch = Map.fetch!(analysis.holder_epochs, :clerk)
    effective_policy = Map.fetch!(analysis.policies, :clerk)

    unless first_epoch == %{holder: clerk.pub, op_id: first_genesis.id} and
             current_epoch == %{holder: clerk.pub, op_id: second_genesis.id} and
             first_analysis.policies.clerk != effective_policy and
             effective_policy == second_policy and
             first_genesis.id in second_genesis.deps and
             second_genesis.id in impostor_genesis.deps and
             first_genesis.body != second_genesis.body and
             second_delegation.id != elem(first_genesis.body, 1).id and
             not Map.has_key?(analysis.reasons, first_genesis.id) and
             not Map.has_key?(analysis.reasons, second_genesis.id) and
             Map.get(analysis.reasons, impostor_genesis.id) == :impostor_genesis and
             Authority.root(log) == clerk.pub do
      raise "valid-genesis projection probe diverged from the expected BEAM oracle"
    end

    {:ok, normalized_policy} = SuccessionCertificate.normalize_policy(second_recovery)
    {:ok, policy_id} = SuccessionCertificate.policy_id(normalized_policy)

    %{
      name: "township_genesis_projection_parity",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(log),
      genesisProjection: %{
        "role" => "clerk",
        "acquisitionOperationIds" => [first_epoch.op_id, current_epoch.op_id],
        "holderPubkey" => Base.encode64(current_epoch.holder),
        "holderEpochOperationId" => current_epoch.op_id,
        "effectivePolicy" =>
          normalized_policy
          |> witnessed_policy_json()
          |> Map.put("successorPubkey", Base.encode64(effective_policy.successor)),
        "winningPolicyGenesisOperationId" => second_genesis.id,
        "policyId" => policy_id,
        "impostorGenesisOperationId" => impostor_genesis.id
      }
    }
  end

  defp township_authority_forged_root do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-forged-root",
        ["clerk", "mallory"],
        seed: "township:authority-forged-root"
      )

    clerk = Sim.identity(sim, "clerk")
    mallory = Sim.identity(sim, "mallory")
    replica = Authority.bind_replica(Sim.replica(sim), clerk.pub)

    impostor_delegation =
      Delegation.genesis(mallory, replica,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    impostor_genesis =
      Op.new(
        mallory,
        replica,
        [],
        :authority,
        {:genesis, impostor_delegation, %{}}
      )

    log = Log.append!(Log.new(replica), impostor_genesis)
    authority_quarantine = authority_quarantine(log)

    unless [impostor_genesis.id, "impostor_genesis"] in authority_quarantine do
      raise "expected impostor genesis #{impostor_genesis.id} to quarantine"
    end

    unless is_nil(Authority.holder(Matter, log, :clerk)) do
      raise "expected impostor genesis to leave clerk unassigned"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_forged_root",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_embedded_replica_bypass do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-embedded-replica-bypass",
        ["clerk", "mallory"],
        seed: "township:authority-embedded-replica-bypass"
      )

    clerk = Sim.identity(sim, "clerk")
    mallory = Sim.identity(sim, "mallory")
    replica = Authority.bind_replica(Sim.replica(sim), clerk.pub)

    embedded_replica =
      Authority.bind_replica("replica:matter:mallory-root-claim", mallory.pub)

    impostor_delegation =
      Delegation.genesis(mallory, embedded_replica,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    impostor_genesis =
      Op.new(
        mallory,
        replica,
        [],
        :authority,
        {:genesis, impostor_delegation, %{}}
      )

    unless Op.valid?(impostor_genesis) and Delegation.valid_sig?(impostor_delegation) do
      raise "expected embedded-replica bypass evidence to be cryptographically valid"
    end

    log = Log.append!(Log.new(replica), impostor_genesis)
    authority_quarantine = authority_quarantine(log)

    unless [impostor_genesis.id, "wrong_replica"] in authority_quarantine do
      raise "expected embedded-replica bypass #{impostor_genesis.id} to quarantine"
    end

    unless is_nil(Authority.holder(Matter, log, :clerk)) do
      raise "expected embedded-replica bypass to leave clerk unassigned"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_embedded_replica_bypass",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_forged_delegation_id do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-forged-delegation-id",
        ["clerk"],
        seed: "township:authority-forged-delegation-id"
      )

    clerk = Sim.identity(sim, "clerk")
    replica = Authority.bind_replica(Sim.replica(sim), clerk.pub)

    pristine_delegation =
      Delegation.genesis(clerk, replica,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    pristine_genesis =
      Op.new(
        clerk,
        replica,
        [],
        :authority,
        {:genesis, pristine_delegation, %{}}
      )

    pristine_log = Log.append!(Log.new(replica), pristine_genesis)

    unless Authority.holder(Matter, pristine_log, :clerk) == clerk.pub and
             authority_quarantine(pristine_log) == [] do
      raise "expected pristine delegation genesis to establish clerk authority"
    end

    forged_id = String.duplicate("A", 43)
    forged_delegation = %{pristine_delegation | id: forged_id}
    pristine_bytes = Canonical.delegation_payload(pristine_delegation)
    forged_bytes = Canonical.delegation_payload(forged_delegation)

    unless forged_id != pristine_delegation.id and
             String.match?(forged_id, ~r/\A[A-Za-z0-9_-]{43}\z/) and
             pristine_bytes == forged_bytes and
             Identity.verify(forged_delegation.issuer, forged_bytes, forged_delegation.sig) and
             not Delegation.valid_sig?(forged_delegation) do
      raise "expected forged delegation to differ only by its plausible declared id"
    end

    forged_genesis =
      Op.new(
        clerk,
        replica,
        [],
        :authority,
        {:genesis, forged_delegation, %{}}
      )

    unless Op.valid?(forged_genesis) do
      raise "expected forged-delegation-id outer op to be cryptographically valid"
    end

    log = Log.append!(Log.new(replica), forged_genesis)
    authority_quarantine = authority_quarantine(log)

    unless [forged_genesis.id, "bad_delegation_sig"] in authority_quarantine do
      raise "expected forged delegation id #{forged_genesis.id} to quarantine"
    end

    unless is_nil(Authority.holder(Matter, log, :clerk)) do
      raise "expected forged delegation id to leave clerk unassigned"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_forged_delegation_id",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_forged_delegation_sig do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-forged-delegation-sig",
        ["clerk"],
        seed: "township:authority-forged-delegation-sig"
      )

    clerk = Sim.identity(sim, "clerk")
    replica = Authority.bind_replica(Sim.replica(sim), clerk.pub)

    pristine_delegation =
      Delegation.genesis(clerk, replica,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    pristine_genesis =
      Op.new(
        clerk,
        replica,
        [],
        :authority,
        {:genesis, pristine_delegation, %{}}
      )

    pristine_log = Log.append!(Log.new(replica), pristine_genesis)

    unless Authority.holder(Matter, pristine_log, :clerk) == clerk.pub and
             authority_quarantine(pristine_log) == [] do
      raise "expected pristine delegation genesis to establish clerk authority"
    end

    <<first_sig_byte, rest_sig::binary>> = pristine_delegation.sig

    forged_delegation = %{
      pristine_delegation
      | sig: <<Bitwise.bxor(first_sig_byte, 1), rest_sig::binary>>
    }

    pristine_bytes = Canonical.delegation_payload(pristine_delegation)
    forged_bytes = Canonical.delegation_payload(forged_delegation)

    unless byte_size(pristine_delegation.sig) == 64 and
             byte_size(forged_delegation.sig) == 64 and
             forged_delegation.id == pristine_delegation.id and
             forged_delegation.sig != pristine_delegation.sig and
             pristine_bytes == forged_bytes and
             Identity.verify(pristine_delegation.issuer, pristine_bytes, pristine_delegation.sig) and
             not Identity.verify(
               forged_delegation.issuer,
               forged_bytes,
               forged_delegation.sig
             ) and
             not Delegation.valid_sig?(forged_delegation) do
      raise "expected forged delegation to differ only by one signature bit"
    end

    forged_genesis =
      Op.new(
        clerk,
        replica,
        [],
        :authority,
        {:genesis, forged_delegation, %{}}
      )

    unless Op.valid?(forged_genesis) do
      raise "expected forged-delegation-signature outer op to be cryptographically valid"
    end

    log = Log.append!(Log.new(replica), forged_genesis)
    authority_quarantine = authority_quarantine(log)

    unless [forged_genesis.id, "bad_delegation_sig"] in authority_quarantine do
      raise "expected forged delegation signature #{forged_genesis.id} to quarantine"
    end

    unless is_nil(Authority.holder(Matter, log, :clerk)) do
      raise "expected forged delegation signature to leave clerk unassigned"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_forged_delegation_sig",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_delegation_id_collision do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-delegation-id-collision",
        ["clerk"],
        seed: "township:authority-delegation-id-collision"
      )

    clerk = Sim.identity(sim, "clerk")
    replica = Authority.bind_replica(Sim.replica(sim), clerk.pub)

    pristine_delegation =
      Delegation.genesis(clerk, replica,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    pristine_genesis =
      Op.new(
        clerk,
        replica,
        [],
        :authority,
        {:genesis, pristine_delegation, %{}}
      )

    pristine_log = Log.append!(Log.new(replica), pristine_genesis)

    unless Authority.holder(Matter, pristine_log, :clerk) == clerk.pub and
             authority_quarantine(pristine_log) == [] do
      raise "expected pristine collision control to establish clerk authority"
    end

    <<first_sig_byte, rest_sig::binary>> = pristine_delegation.sig

    forged_delegation = %{
      pristine_delegation
      | sig: <<Bitwise.bxor(first_sig_byte, 1), rest_sig::binary>>
    }

    pristine_bytes = Canonical.delegation_payload(pristine_delegation)
    forged_bytes = Canonical.delegation_payload(forged_delegation)

    unless byte_size(pristine_delegation.sig) == 64 and
             byte_size(forged_delegation.sig) == 64 and
             forged_delegation.id == pristine_delegation.id and
             forged_delegation.sig != pristine_delegation.sig and
             pristine_bytes == forged_bytes and
             Identity.verify(pristine_delegation.issuer, pristine_bytes, pristine_delegation.sig) and
             not Identity.verify(
               forged_delegation.issuer,
               forged_bytes,
               forged_delegation.sig
             ) and
             not Delegation.valid_sig?(forged_delegation) do
      raise "expected collision forgery to differ only by one signature bit"
    end

    forged_genesis =
      Op.new(
        clerk,
        replica,
        [],
        :authority,
        {:genesis, forged_delegation, %{}}
      )

    unless Op.valid?(pristine_genesis) and Op.valid?(forged_genesis) and
             forged_genesis.id < pristine_genesis.id do
      raise "expected valid outer ops with forged introduction first in canonical order"
    end

    log =
      replica
      |> Log.new()
      |> Log.append!(forged_genesis)
      |> Log.append!(pristine_genesis)

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[forged_genesis.id, "bad_delegation_sig"]] do
      raise "expected only the forged same-id introduction to quarantine"
    end

    unless Authority.holder(Matter, log, :clerk) == clerk.pub do
      raise "expected forged same-id introduction not to poison pristine authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_delegation_id_collision",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_forged_transfer do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-forged-transfer",
        ["clerk", "mallory"],
        seed: "township:authority-forged-transfer"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    sim = Sim.sync_all(sim)
    sim = Sim.partition(sim, "clerk", "mallory")

    clerk = Sim.identity(sim, "clerk")
    mallory = Sim.identity(sim, "mallory")
    replica = Sim.replica(sim)

    forged_delegation =
      Delegation.genesis(mallory, replica,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    unless Delegation.valid_sig?(forged_delegation) do
      raise "expected the non-holder's self-issued delegation to stay structurally valid"
    end

    {sim, forged_transfer} =
      Sim.append(sim, "mallory", :authority, {:transfer, :clerk, forged_delegation, 0})

    {sim, mallory_command} =
      Sim.command(sim, "mallory", :close_matter, [], cap: forged_delegation.id)

    {sim, clerk_command} = Sim.command(sim, "clerk", :close_matter, [])

    sim = sim |> Sim.heal("clerk", "mallory") |> Sim.sync_all()
    log = Sim.log(sim, "clerk")

    unless MapSet.member?(Log.op_ids(log), clerk_command.id) do
      raise "expected the legitimate clerk command to reach the merged log"
    end

    authority_quarantine = authority_quarantine(log)

    # The forged self-issued delegation is now refused at the root-binding gate,
    # before the role-holder checks that previously produced the weaker reasons.
    expected_quarantine =
      Enum.sort([
        [forged_transfer.id, "invalid_transfer"],
        [mallory_command.id, "invalid_capability"]
      ])

    unless authority_quarantine == expected_quarantine do
      raise "expected only the forged transfer and its follow-up command to quarantine"
    end

    unless Authority.holder(Matter, log, :clerk) == clerk.pub do
      raise "expected the forged non-holder transfer not to move clerk authority"
    end

    unless Lattice.state(Matter, log).clerk_locked? == true do
      raise "expected the legitimate concurrent clerk command to stay honored"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_forged_transfer",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_double_transfer do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-double-transfer",
        ["clerk", "resident", "mallory"],
        seed: "township:authority-double-transfer:v2:0"
      )

    {sim, genesis} = Sim.create_replica(sim, "clerk")
    {:genesis, genesis_delegation, _policies} = genesis.body

    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    mallory = Sim.identity(sim, "mallory")
    replica = Sim.replica(sim)

    to_resident =
      Delegation.new(clerk, replica, resident.pub,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        parent_id: genesis_delegation.id
      )

    to_mallory =
      Delegation.new(clerk, replica, mallory.pub,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        parent_id: genesis_delegation.id
      )

    unless Delegation.attenuates?(to_resident, genesis_delegation) and
             Delegation.attenuates?(to_mallory, genesis_delegation) do
      raise "expected both equivocating transfers to carry sound delegations"
    end

    first_transfer =
      Op.new(clerk, replica, [genesis.id], :authority, {:transfer, :clerk, to_resident, 0})

    second_transfer =
      Op.new(clerk, replica, [genesis.id], :authority, {:transfer, :clerk, to_mallory, 0})

    unless first_transfer.id < second_transfer.id do
      raise "expected the resident transfer to sort first so the mallory branch equivocates"
    end

    log =
      replica
      |> Log.new()
      |> Log.append!(genesis)
      |> Log.append!(first_transfer)
      |> Log.append!(second_transfer)

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[second_transfer.id, "double_transfer"]] do
      raise "expected only the equivocating second transfer to quarantine"
    end

    unless Authority.holder(Matter, log, :clerk) == resident.pub do
      raise "expected the first transfer in canonical order to move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_double_transfer",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_unattenuated_transfer do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-unattenuated-transfer",
        ["clerk", "resident"],
        seed: "township:authority-unattenuated-transfer"
      )

    {sim, genesis} = Sim.create_replica(sim, "clerk")
    {:genesis, genesis_delegation, _policies} = genesis.body

    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    replica = Sim.replica(sim)

    overbroad =
      Delegation.new(clerk, replica, resident.pub,
        ops: [:close_matter, :seize_records],
        roles: [:clerk],
        parent_id: genesis_delegation.id
      )

    unless Delegation.valid_sig?(overbroad) and
             not Delegation.attenuates?(overbroad, genesis_delegation) do
      raise "expected a validly signed delegation that exceeds its parent capability"
    end

    transfer =
      Op.new(clerk, replica, [genesis.id], :authority, {:transfer, :clerk, overbroad, 0})

    log =
      replica
      |> Log.new()
      |> Log.append!(genesis)
      |> Log.append!(transfer)

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[transfer.id, "invalid_transfer"]] do
      raise "expected the unattenuated transfer to quarantine as invalid"
    end

    unless Authority.holder(Matter, log, :clerk) == clerk.pub do
      raise "expected the unattenuated transfer not to move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_unattenuated_transfer",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_capability_missing do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-missing",
        ["clerk", "resident"],
        seed: "township:capability-missing"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    sim = Sim.sync_all(sim)
    rejected_post = "resident: missing capability"
    missing_delegation_id = String.duplicate("U", 43)

    {sim, target} =
      Sim.command(sim, "resident", :post, [rejected_post], cap: missing_delegation_id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, target.id, :no_capability)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_capability_missing", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "no_capability",
      "rejectedPost" => rejected_post,
      "missingDelegationId" => missing_delegation_id
    })
  end

  defp township_authority_unrooted_grant do
    sim =
      Sim.new(
        Matter,
        "replica:matter:unrooted-grant",
        ["clerk", "mallory"],
        seed: "township:unrooted-grant"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    sim = Sim.sync_all(sim)
    mallory = Sim.identity(sim, "mallory")
    replica = Sim.replica(sim)

    unrooted =
      Delegation.genesis(mallory, replica,
        ops: [:post],
        roles: [],
        live: true
      )

    unless Delegation.valid_sig?(unrooted) do
      raise "expected the unrooted self-issued delegation to stay structurally valid"
    end

    introduction =
      Op.new(
        mallory,
        replica,
        Log.frontier(Sim.log(sim, "clerk")),
        :authority,
        {:grant, unrooted}
      )

    log = Sim.log(sim, "clerk") |> Log.append!(introduction)
    rejected_post = "mallory: forged unrooted capability"

    target =
      Op.new(
        mallory,
        replica,
        Log.frontier(log),
        :command,
        {:post, [rejected_post]},
        cap: unrooted.id
      )

    log = Log.append!(log, target)

    assert_authority_reason!(log, introduction.id, :unrooted_delegation)
    assert_authority_reason!(log, target.id, :invalid_capability)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_authority_unrooted_grant", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "invalid_capability",
      "rejectedPost" => rejected_post,
      "unrootedDelegationId" => unrooted.id,
      "unrootedDelegationIntroductionId" => introduction.id
    })
  end

  defp township_authority_succession_capability_laundering do
    sim =
      Sim.new(
        Matter,
        "replica:matter:succession-capability-laundering",
        ["clerk", "resident", "mallory"],
        seed: "township:succession-capability-laundering"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    sim = Sim.sync_all(sim)
    mallory = Sim.identity(sim, "mallory")

    unrooted =
      Delegation.genesis(mallory, Sim.replica(sim),
        ops: [:post],
        roles: [:clerk],
        live: true
      )

    {sim, succession} =
      Sim.append(sim, "mallory", :authority, {:succeed, :clerk, unrooted, 0})

    rejected_post = "mallory: succession-laundered capability"

    {sim, post} =
      Sim.command(sim, "mallory", :post, [rejected_post], cap: unrooted.id)

    resident = Sim.identity(sim, "resident")

    child =
      Delegation.new(mallory, Sim.replica(sim), resident.pub,
        ops: [:post],
        parent_id: unrooted.id
      )

    {sim, child_grant} = Sim.append(sim, "mallory", :authority, {:grant, child})
    rejected_child_post = "resident: child of rejected succession capability"

    {sim, child_post} =
      Sim.command(sim, "resident", :post, [rejected_child_post], cap: child.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, succession.id, :unauthorized_succession)
    assert_authority_reason!(log, post.id, :invalid_capability)
    assert_authority_honored!(log, child_grant.id)
    assert_authority_reason!(log, child_post.id, :invalid_capability)
    assert_post_absent!(log, rejected_post)
    assert_post_absent!(log, rejected_child_post)

    capability_scenario("township_authority_succession_capability_laundering", sim, log, %{
      "targetOperationId" => post.id,
      "expectedReason" => "invalid_capability",
      "successionOperationId" => succession.id,
      "unrootedDelegationId" => unrooted.id,
      "childGrantOperationId" => child_grant.id,
      "childCommandOperationId" => child_post.id,
      "childDelegationId" => child.id
    })
  end

  defp township_authority_rooted_grant_as_genesis do
    sim =
      Sim.new(
        Matter,
        "replica:matter:rooted-grant-as-genesis",
        ["clerk", "mallory"],
        seed: "township:rooted-grant-as-genesis"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    {sim, rooted} =
      Sim.grant(sim, "clerk", "mallory",
        ops: [:close_matter],
        roles: [:clerk]
      )

    sim = Sim.sync_all(sim)
    clerk = Sim.identity(sim, "clerk")
    mallory = Sim.identity(sim, "mallory")

    rooted_child =
      Delegation.new(mallory, Sim.replica(sim), clerk.pub,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: rooted.id
      )

    injected_policy = %{
      clerk: %{successor: mallory.pub, dormant_ticks: 0}
    }

    {sim, forged_genesis} =
      Sim.append(sim, "mallory", :authority, {:genesis, rooted_child, injected_policy})

    {sim, forged_succession} =
      Sim.succeed(sim, "mallory", :clerk,
        at_tick: 0,
        ops: [:close_matter]
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, forged_genesis.id, :invalid_genesis)
    assert_authority_reason!(log, forged_succession.id, :unauthorized_succession)

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "clerk").pub do
      raise "expected a rooted grant reintroduced as genesis not to inject succession policy"
    end

    capability_scenario("township_authority_rooted_grant_as_genesis", sim, log, %{
      "targetOperationId" => forged_genesis.id,
      "expectedReason" => "invalid_genesis",
      "rootedDelegationId" => rooted.id,
      "rootedChildDelegationId" => rooted_child.id,
      "forgedSuccessionOperationId" => forged_succession.id
    })
  end

  defp township_authority_nongenesis_root do
    sim =
      Sim.new(
        Matter,
        "replica:matter:nongenesis-root",
        ["clerk", "mallory", "resident"],
        seed: "township:nongenesis-root"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    mallory = Sim.identity(sim, "mallory")
    resident = Sim.identity(sim, "resident")

    malformed =
      Delegation.new(mallory, Sim.replica(sim), resident.pub,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: nil
      )

    {sim, malformed_genesis} =
      Sim.append(sim, "mallory", :authority, {:genesis, malformed, %{}})

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, malformed_genesis.id, :nongenesis_root)

    capability_scenario("township_authority_nongenesis_root", sim, log, %{
      "targetOperationId" => malformed_genesis.id,
      "expectedReason" => "nongenesis_root",
      "malformedDelegationId" => malformed.id
    })
  end

  defp township_authority_cross_role_succession_transfer do
    sim =
      Sim.new(
        DualAuthorityFixture,
        "replica:dual-authority:cross-role-succession-transfer",
        ["root", "successor", "target"],
        seed: "dual-authority:cross-role-succession-transfer"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "root",
        policies: %{clerk: %{successor: "successor", dormant_ticks: 3}}
      )

    root = Sim.identity(sim, "root")

    mayor_genesis =
      Delegation.genesis(root, Sim.replica(sim),
        ops: [:close_mayor],
        roles: [:mayor],
        live: true
      )

    {sim, _mayor_genesis} =
      Sim.append(sim, "root", :authority, {:genesis, mayor_genesis, %{}})

    {sim, _mayor_delegation} =
      Sim.transfer(sim, "root", "successor", :mayor,
        at_tick: 0,
        ops: [:close_mayor]
      )

    sim = Sim.sync_all(sim)
    successor = Sim.identity(sim, "successor")
    target = Sim.identity(sim, "target")

    succession_root =
      Delegation.new(successor, Sim.replica(sim), successor.pub,
        ops: [:close_clerk, :close_mayor],
        roles: [:clerk, :mayor],
        parent_id: nil
      )

    {sim, succession} =
      Sim.append(sim, "successor", :authority, {:succeed, :clerk, succession_root, 3})

    cross_role_child =
      Delegation.new(successor, Sim.replica(sim), target.pub,
        ops: [:close_mayor],
        roles: [:mayor],
        parent_id: succession_root.id
      )

    {sim, cross_role_transfer} =
      Sim.append(
        sim,
        "successor",
        :authority,
        {:transfer, :mayor, cross_role_child, 4}
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "root")

    analysis = Authority.analyze(DualAuthorityFixture, log)

    unless is_nil(analysis.reasons[succession.id]) do
      raise "expected clerk succession to be honored"
    end

    unless analysis.reasons[cross_role_transfer.id] == :invalid_transfer do
      raise "expected cross-role candidate transfer to quarantine as invalid_transfer"
    end

    unless Authority.holder(DualAuthorityFixture, log, :mayor) == successor.pub do
      raise "expected clerk succession not to activate candidate authority for mayor"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_cross_role_succession_transfer",
      kind: "adversarial",
      module: DualAuthorityFixture,
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(DualAuthorityFixture, log),
      capabilityCase: %{
        "targetOperationId" => cross_role_transfer.id,
        "expectedReason" => "invalid_transfer",
        "successionOperationId" => succession.id
      }
    }
  end

  defp township_authority_revoked_transfer do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-revoked-transfer",
        ["clerk", "resident", "neighbor"],
        seed: "township:authority-revoked-transfer"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    {sim, to_resident} =
      Sim.transfer(sim, "clerk", "resident", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync_all(sim)
    {sim, revoke} = Sim.revoke(sim, "clerk", to_resident.id)
    sim = Sim.sync_all(sim)

    {sim, to_neighbor} =
      Sim.transfer(sim, "resident", "neighbor", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    transfer = find_transfer_op!(Map.values(Log.ops(log)), to_neighbor.id)

    unless to_neighbor.parent_id == to_resident.id and revoke.id in transfer.deps do
      raise "expected the resident to transfer under a child of its revoked delegation"
    end

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[transfer.id, "revoked_capability"]] do
      raise "expected only the transfer under the revoked chain to quarantine"
    end

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "resident").pub do
      raise "expected the revoked-chain transfer not to move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_revoked_transfer",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_revoked_succession do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-revoked-succession",
        ["clerk", "resident"],
        seed: "township:authority-revoked-succession"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {sim, grant} =
      Sim.grant(sim, "clerk", "resident",
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk]
      )

    sim = Sim.sync_all(sim)
    {sim, revoke} = Sim.revoke(sim, "clerk", grant.id)
    sim = Sim.sync_all(sim)

    # A legacy succession may cite a self-issued child of a rooted grant, so the
    # grant's revoke names the claim's chain.
    resident = Sim.identity(sim, "resident")

    succession_child =
      Delegation.new(resident, Sim.replica(sim), resident.pub,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        parent_id: grant.id
      )

    {sim, succession} =
      Sim.append(sim, "resident", :authority, {:succeed, :clerk, succession_child, 3})

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    unless revoke.id in succession.deps do
      raise "expected the succession to follow the revoke of its parent grant"
    end

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[succession.id, "revoked_capability"]] do
      raise "expected only the succession under the revoked chain to quarantine"
    end

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "clerk").pub do
      raise "expected the revoked-chain succession not to move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_revoked_succession",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  # Row 191: a policy carrying both `dormant_ticks` and `recovery` refuses every
  # succession proof shape with one reason, before either arm runs.
  defp township_authority_conflicting_succession_policy do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-conflicting-succession-policy",
        ["clerk", "resident", "witness_a", "witness_b"],
        seed: "township:authority-conflicting-succession-policy"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{
          clerk: %{
            successor: "resident",
            dormant_ticks: 3,
            recovery: %{
              mode: :witnessed,
              version: 1,
              witnesses: ["witness_a", "witness_b"],
              threshold: 2
            }
          }
        }
      )

    sim = Sim.sync_all(sim)

    {sim, legacy} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 3,
        ops: [:close_matter, :reopen_matter]
      )

    {sim, witnessed} =
      Sim.succeed(sim, "resident", :clerk,
        witnesses: ["witness_a", "witness_b"],
        ops: [:close_matter, :reopen_matter]
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine ==
             Enum.sort([
               [legacy.id, "invalid_recovery_policy"],
               [witnessed.id, "invalid_recovery_policy"]
             ]) do
      raise "expected both proof shapes to quarantine on the conflicting policy"
    end

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "clerk").pub do
      raise "expected the conflicting policy not to move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_conflicting_succession_policy",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  # Row 191: a hand-authored genesis policy with neither arm refuses a tick proof as
  # `:invalid_succession` and a certificate as `:witnessed_recovery_not_configured`.
  defp township_authority_unarmed_succession_policy do
    hand_authored_policy_vector(
      "township_authority_unarmed_succession_policy",
      fn resident -> %{successor: resident.pub} end,
      ["invalid_succession", "witnessed_recovery_not_configured"]
    )
  end

  # Row 191: a malformed `recovery` arm refuses both proof shapes as
  # `:invalid_recovery_policy`.
  defp township_authority_malformed_recovery_policy do
    hand_authored_policy_vector(
      "township_authority_malformed_recovery_policy",
      fn resident ->
        %{
          successor: resident.pub,
          recovery: %{mode: :witnessed, version: 1, witnesses: [], threshold: 2}
        }
      end,
      ["invalid_recovery_policy", "invalid_recovery_policy"]
    )
  end

  # Row 191: a `recovery` arm whose only defect is a missing `threshold` is refused the same way.
  defp township_authority_incomplete_recovery_policy do
    hand_authored_policy_vector(
      "township_authority_incomplete_recovery_policy",
      fn resident ->
        %{
          successor: resident.pub,
          recovery: %{mode: :witnessed, version: 1, witnesses: [resident.pub]}
        }
      end,
      ["invalid_recovery_policy", "invalid_recovery_policy"]
    )
  end

  # Row 191 review: a role policy without `:successor`, or one that is not a map, names no
  # successor; both proof shapes refuse as unauthorized_succession rather than raising.
  defp township_authority_successorless_policy do
    hand_authored_policy_vector(
      "township_authority_successorless_policy",
      fn _resident -> %{dormant_ticks: 0} end,
      ["unauthorized_succession", "unauthorized_succession"]
    )
  end

  defp township_authority_non_map_policy do
    hand_authored_policy_vector(
      "township_authority_non_map_policy",
      fn _resident -> "x" end,
      ["unauthorized_succession", "unauthorized_succession"]
    )
  end

  # Row 205: a policies map keyed by non-atoms is admitted and ignored; the schema role
  # `:clerk` has no policy, so both proof shapes refuse as unauthorized_succession.
  defp township_authority_non_atom_policy_key do
    hand_authored_policies_vector(
      "township_authority_non_atom_policy_key",
      fn resident ->
        p = %{successor: resident.pub, dormant_ticks: 0}
        %{"clerk" => p, 7 => p, {:clerk} => p}
      end,
      ["unauthorized_succession", "unauthorized_succession"]
    )
  end

  defp hand_authored_policy_vector(name, policy_fun, reasons) do
    hand_authored_policies_vector(name, fn r -> %{clerk: policy_fun.(r)} end, reasons)
  end

  defp hand_authored_policies_vector(name, policies_fun, [tick_reason, certificate_reason]) do
    sim =
      Sim.new(
        Matter,
        "replica:matter:" <> String.replace_prefix(name, "township_", ""),
        ["clerk", "resident", "witness_a", "witness_b"],
        seed: "township:" <> name
      )

    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")

    delegation =
      Delegation.genesis(clerk, Sim.replica(sim),
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    {sim, genesis} =
      Sim.append(
        sim,
        "clerk",
        :authority,
        {:genesis, delegation, policies_fun.(resident)}
      )

    sim = Sim.sync_all(sim)

    {sim, tick_claim} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 3,
        ops: [:close_matter, :reopen_matter]
      )

    # No valid recovery policy exists to derive a claim from, so the certificate signs
    # a claim bound to an unpinned policy id; the policy arm refuses it first.
    certificate =
      SuccessionCertificate.new(
        %{
          version: 1,
          replica: Sim.replica(sim),
          role: :clerk,
          holder: clerk.pub,
          holder_epoch: genesis.id,
          successor: resident.pub,
          policy_id: "unpinned"
        },
        Enum.map(["witness_a", "witness_b"], &Sim.identity(sim, &1))
      )

    {sim, certificate_claim} =
      Sim.succeed(sim, "resident", :clerk,
        certificate: certificate,
        ops: [:close_matter, :reopen_matter]
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine ==
             Enum.sort([
               [tick_claim.id, tick_reason],
               [certificate_claim.id, certificate_reason]
             ]) do
      raise "expected #{name} to refuse both proof shapes with the pinned reasons"
    end

    unless Authority.holder(Matter, log, :clerk) == clerk.pub do
      raise "expected #{name} not to move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: name,
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  # Row 801: core reads an audience of any length, and refuses a delegation whose issuer or
  # signature has the wrong one. A term that is no delegation, where one belongs, is inert.
  defp township_authority_delegation_width do
    {sim, root} = authority_shape_sim("authority-delegation-width")
    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    short = :binary.part(resident.pub, 0, 31)
    long = resident.pub <> <<0>>

    delegate = fn audience, ops ->
      Delegation.new(clerk, sim.replica, audience,
        ops: ops,
        roles: [:clerk],
        parent_id: root.id
      )
    end

    short_grant = delegate.(short, [:post])
    long_grant = delegate.(long, [:post])
    short_issuer = %{delegate.(resident.pub, [:admit]) | issuer: short}
    signed = delegate.(resident.pub, [:remove_member])
    short_sig = %{signed | sig: :binary.part(signed.sig, 0, 63)}
    handover = delegate.(short, [:close_matter, :reopen_matter])
    own_grant = delegate.(resident.pub, [:close_matter])

    {sim, grants} =
      append_all(sim, "clerk", :authority, [
        {:grant, short_grant},
        {:grant, long_grant},
        {:grant, short_issuer},
        {:grant, short_sig},
        {:grant, own_grant}
      ])

    {sim, inert} =
      append_all(sim, "clerk", :authority, [
        {:genesis, "none", %{}},
        {:grant, "none"},
        {:transfer, :clerk, "none", 1},
        {:succeed, :clerk, "none", 1}
      ])

    {sim, [transfer]} =
      append_all(sim, "clerk", :authority, [{:transfer, :clerk, handover, 2}])

    {sim, close} = Sim.command(sim, "clerk", :close_matter, [], cap: root.id)

    # The resident's own key can use neither the short audience's grant nor its role.
    sim = Sim.sync_all(sim)
    {sim, borrowed} = Sim.command(sim, "resident", :post, ["borrowed"], cap: short_grant.id)
    {sim, held} = Sim.command(sim, "resident", :close_matter, [], cap: own_grant.id)

    [short_grant_op, long_grant_op, issuer_op, sig_op, own_grant_op] = grants

    scenario =
      authority_shape_scenario(
        "township_authority_delegation_width",
        sim,
        Enum.map([short_grant_op, long_grant_op, own_grant_op, transfer | inert], &{&1, nil}) ++
          [
            {issuer_op, :bad_delegation_sig},
            {sig_op, :bad_delegation_sig},
            {close, :not_holder},
            {borrowed, :capability_wrong_audience},
            {held, :not_holder}
          ]
      )

    unless Authority.holder(Matter, scenario.log, :clerk) == short do
      raise "expected the transfer to move clerk authority to the short audience"
    end

    realms = Map.put(scenario.realms, short, "short")
    %{scenario | realms: realms, realmByPubkey: carrier_realm_by_pubkey(realms)}
  end

  # Row 801: a seated holder of any length reaches the certificate checks, which name the refusal.
  defp township_authority_succession_short_holder do
    {sim, root} = authority_shape_sim_unstarted("authority-succession-short-holder")
    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    witness = Sim.identity(sim, "mallory")
    short = :binary.part(resident.pub, 0, 31)
    recovery = %{mode: :witnessed, version: 1, witnesses: [witness.pub], threshold: 1}

    {sim, genesis} =
      Sim.append(
        sim,
        "clerk",
        :authority,
        {:genesis, root, %{clerk: %{successor: resident.pub, recovery: recovery}}}
      )

    handover =
      Delegation.new(clerk, sim.replica, short,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: root.id
      )

    {sim, [transfer]} =
      append_all(sim, "clerk", :authority, [{:transfer, :clerk, handover, 1}])

    sim = Sim.sync_all(sim)
    {sim, empty} = Sim.succeed(sim, "resident", :clerk, certificate: %{})
    sim = Sim.sync_all(sim)

    {:ok, claim} =
      SuccessionCertificate.claim(
        Sim.replica(sim),
        :clerk,
        clerk.pub,
        genesis.id,
        resident.pub,
        recovery
      )

    {sim, stale} =
      Sim.succeed(sim, "resident", :clerk,
        certificate: SuccessionCertificate.new(claim, [witness])
      )

    scenario =
      authority_shape_scenario("township_authority_succession_short_holder", sim, [
        {genesis, nil},
        {transfer, nil},
        {empty, :malformed_recovery_certificate},
        {stale, :recovery_claim_mismatch}
      ])

    realms = Map.put(scenario.realms, short, "short")
    %{scenario | realms: realms, realmByPubkey: carrier_realm_by_pubkey(realms)}
  end

  # Row 801: a policy under a key that is no atom leaves the beacon policy beside it in force.
  defp township_authority_beacon_policy_non_atom_key do
    {sim, root} = authority_shape_sim_unstarted("authority-beacon-policy-non-atom-key")
    witnesses = Enum.map(["resident", "mallory"], &Sim.identity(sim, &1).pub)

    policy = %{
      mode: :witnessed,
      version: 1,
      witnesses: witnesses,
      threshold: 2,
      max_epoch_step: 10
    }

    {sim, genesis} =
      Sim.append(
        sim,
        "clerk",
        :authority,
        {:genesis, root, %{"x" => 1, __beacon__: policy}}
      )

    sim = Sim.sync_all(sim)
    {sim, beacon} = Sim.beacon(sim, "clerk", 1, witnesses: ["resident", "mallory"])

    authority_shape_scenario(
      "township_authority_beacon_policy_non_atom_key",
      sim,
      [{genesis, nil}, {beacon, nil}]
    )
  end

  # Row 800: succession and heartbeats are the holder keys, never the names a realm map gives
  # them. `mallory` shares the named successor's name and `trudy` the holder's.
  defp township_authority_succession_shared_name do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-succession-shared-name",
        ["clerk", "resident", "mallory", "trudy"],
        seed: "township:authority-succession-shared-name"
      )

    {sim, genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 5}}
      )

    sim = Sim.sync_all(sim)
    {sim, heartbeat} = Sim.heartbeat(sim, "trudy", :clerk, 100)
    sim = Sim.sync_all(sim)

    {sim, outsider} =
      Sim.succeed(sim, "mallory", :clerk, at_tick: 10, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync_all(sim)

    # The same outsider again, under granted delegations where only one end is its own key: one
    # the named successor made out to it, and one it made out to the named successor.
    successor = Sim.identity(sim, "resident")
    mallory = Sim.identity(sim, "mallory")
    {:genesis, root, _policies} = genesis.body

    delegate = fn issuer, audience, parent ->
      Delegation.new(issuer, sim.replica, audience,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: parent.id
      )
    end

    to_successor = delegate.(Sim.identity(sim, "clerk"), successor.pub, root)
    to_mallory = delegate.(Sim.identity(sim, "clerk"), mallory.pub, root)

    {sim, grants} =
      append_all(sim, "clerk", :authority, [{:grant, to_successor}, {:grant, to_mallory}])

    sim = Sim.sync_all(sim)
    from_successor = delegate.(successor, mallory.pub, to_successor)
    from_mallory = delegate.(mallory, successor.pub, to_mallory)

    {sim, onward} =
      Enum.map_reduce(
        [{"resident", from_successor}, {"mallory", from_mallory}],
        sim,
        fn {realm, delegation}, sim ->
          {sim, op} = Sim.append(sim, realm, :authority, {:grant, delegation})
          {op, Sim.sync_all(sim)}
        end
      )
      |> then(fn {ops, sim} -> {sim, ops} end)

    {sim, borrowers} =
      Enum.map_reduce([from_successor, from_mallory], sim, fn delegation, sim ->
        {sim, op} = Sim.append(sim, "mallory", :authority, {:succeed, :clerk, delegation, 10})
        {op, Sim.sync_all(sim)}
      end)
      |> then(fn {ops, sim} -> {sim, ops} end)

    {sim, claim} =
      Sim.succeed(sim, "resident", :clerk, at_tick: 10, ops: [:close_matter, :reopen_matter])

    scenario =
      authority_shape_scenario("township_authority_succession_shared_name", sim, [
        {genesis, nil},
        {heartbeat, nil},
        {outsider, :unauthorized_succession},
        {claim, nil}
        | Enum.map(grants ++ onward, &{&1, nil}) ++
            Enum.map(borrowers, &{&1, :invalid_succession})
      ])

    shared = %{"mallory" => "resident", "trudy" => "clerk"}

    realms =
      Map.new(scenario.realms, fn {pub, name} -> {pub, Map.get(shared, name, name)} end)

    %{scenario | realms: realms, realmByPubkey: carrier_realm_by_pubkey(realms)}
  end

  # Row 800: outsider keys that bear the names of a member, the holder and the root author what
  # only those may. Core compares keys, so each is refused.
  defp township_authority_shared_name_keys do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-shared-name-keys",
        ["clerk", "resident", "neighbor", "twin", "mallory", "trudy", "eve", "wit"],
        seed: "township:authority-shared-name-keys"
      )

    recovery = %{mode: :witnessed, version: 1, witnesses: ["wit"], threshold: 1}

    {sim, genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", recovery: recovery}}
      )

    {:genesis, root, _policies} = genesis.body
    {sim, member} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    {sim, gated} = Sim.grant(sim, "clerk", "trudy", ops: [:close_matter], roles: [:clerk])
    {sim, spare} = Sim.grant(sim, "clerk", "twin", ops: [:close_matter], roles: [:clerk])
    sim = Sim.sync_all(sim)
    ops = [:close_matter, :reopen_matter]
    {sim, held} = Sim.transfer(sim, "clerk", "neighbor", :clerk, ops: ops)
    sim = Sim.sync_all(sim)
    {sim, lent} = Sim.grant(sim, "neighbor", "trudy", ops: [:close_matter], roles: [:clerk])
    sim = Sim.sync_all(sim)

    {sim, borrowed} = Sim.command(sim, "mallory", :post, ["borrowed"], cap: member.id)
    {sim, gated_command} = Sim.command(sim, "trudy", :close_matter, [], cap: gated.id)
    {sim, lent_transfer} = Sim.append(sim, "trudy", :authority, {:transfer, :clerk, lent, 0})

    own =
      Delegation.new(
        Sim.identity(sim, "trudy"),
        sim.replica,
        Sim.identity(sim, "trudy").pub,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: lent.id
      )

    {sim, own_transfer} = Sim.append(sim, "trudy", :authority, {:transfer, :clerk, own, 0})
    {sim, revoke} = Sim.revoke(sim, "eve", member.id)
    {sim, beacon} = Sim.beacon(sim, "eve", 5)
    eve = Sim.identity(sim, "eve").pub

    policies = %{
      :clerk => %{successor: Sim.identity(sim, "trudy").pub, dormant_ticks: 0},
      :__beacon__ => %{
        mode: :witnessed,
        version: 1,
        witnesses: [eve],
        threshold: 1,
        max_epoch_step: 10
      }
    }

    {sim, replayed} = Sim.append(sim, "eve", :authority, {:genesis, root, policies})
    {sim, witnessed_beacon} = Sim.beacon(sim, "eve", 7, witnesses: ["eve"])
    sim = Sim.sync(sim, "trudy", "eve")
    {sim, claim} = Sim.succeed(sim, "trudy", :clerk, at_tick: 10, ops: [:close_matter])
    sim = Sim.sync_all(sim)

    # The holder hands over to a second key of its own name. A claim and a second transfer that
    # never saw the handover follow, then the old holder acts again.
    # The holder itself cannot transfer under a delegation another key of its name issued.
    {sim, foreign_transfer} =
      Sim.append(sim, "neighbor", :authority, {:transfer, :clerk, own, 0})

    sim = Sim.sync_all(sim)
    before = Log.frontier(Sim.log(sim, "neighbor"))
    {sim, unseen_claim} = Sim.succeed(sim, "resident", :clerk, witnesses: ["wit"])
    neighbor = Sim.identity(sim, "neighbor")

    second =
      Delegation.new(neighbor, sim.replica, Sim.identity(sim, "resident").pub,
        ops: ops,
        roles: [:clerk],
        parent_id: held.id
      )

    second_op =
      Op.new(neighbor, sim.replica, before, :authority, {:transfer, :clerk, second, 0})

    twin = Sim.identity(sim, "twin")

    early =
      Delegation.new(twin, sim.replica, Sim.identity(sim, "resident").pub,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: spare.id
      )

    {sim, early_transfer} =
      Sim.append(sim, "twin", :authority, {:transfer, :clerk, early, 0})

    # Canonical order breaks a tie by id, so the tick is picked to order the handover first.
    {sim, handover, handover_op} =
      Enum.find_value(0..63, fn tick ->
        {next, handover} =
          Sim.transfer(sim, "neighbor", "twin", :clerk, ops: ops, at_tick: tick)

        op = find_transfer_op!(Map.values(Log.ops(Sim.log(next, "neighbor"))), handover.id)

        if op.id < Enum.min([second_op.id, unseen_claim.id, early_transfer.id]),
          do: {next, handover, op}
      end)

    logs = Map.update!(sim.logs, "neighbor", &Log.append!(&1, second_op))
    sim = Sim.sync_all(%{sim | logs: logs})
    {sim, old_command} = Sim.command(sim, "neighbor", :close_matter, [], cap: held.id)

    again =
      Delegation.new(neighbor, sim.replica, Sim.identity(sim, "resident").pub,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: held.id
      )

    {sim, old_transfer} = Sim.append(sim, "neighbor", :authority, {:transfer, :clerk, again, 0})
    sim = Sim.sync_all(sim)
    {sim, kept} = Sim.command(sim, "resident", :post, ["kept"], cap: member.id)
    {sim, new_command} = Sim.command(sim, "twin", :close_matter, [], cap: handover.id)

    # The new holder grants a delegation and then hands over under that same one.
    {sim, regrant} = Sim.grant(sim, "twin", "resident", ops: [:close_matter], roles: [:clerk])
    regrant_op = find_grant_op!(Map.values(Log.ops(Sim.log(sim, "twin"))), regrant.id)
    {sim, reuse} = Sim.append(sim, "twin", :authority, {:transfer, :clerk, regrant, 0})

    cases = [
      {"a command citing the member grant", borrowed, :capability_wrong_audience},
      {"a holder-gated command", gated_command, :not_holder},
      {"a transfer under the holder delegation", lent_transfer, :invalid_transfer},
      {"a transfer under an own delegation", own_transfer, :transfer_not_holder},
      {"a revoke", revoke, :unauthorized_revoke},
      {"a beacon", beacon, :unauthorized_beacon},
      {"the root genesis again", replayed, :unauthorized_genesis},
      {"a witnessed beacon under its own policy", witnessed_beacon, :unauthorized_beacon},
      {"a succession under its own policy", claim, :unauthorized_succession},
      {"a claim that never saw the handover", unseen_claim, :recovery_claim_mismatch},
      {"a second transfer that never saw the handover", second_op, :double_transfer},
      {"the holder transfers under a delegation it did not issue", foreign_transfer,
       :invalid_transfer},
      {"the new holder transfers before the handover reaches it", early_transfer,
       :transfer_not_holder},
      {"the old holder commands", old_command, :not_holder},
      {"the old holder transfers", old_transfer, :transfer_not_holder},
      {"the handover", handover_op, nil},
      {"the member commands", kept, nil},
      {"the new holder commands", new_command, nil},
      {"the new holder grants", regrant_op, nil},
      {"a transfer under the delegation just granted", reuse, nil}
    ]

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    for {_name, op, reason} <- cases, reason == nil do
      assert_authority_honored!(log, op.id)
    end

    for {_name, op, reason} <- cases, reason != nil do
      assert_authority_reason!(log, op.id, reason)
    end

    scenario =
      capability_scenario("township_authority_shared_name_keys", sim, log, %{
        "case" => "shared_name_keys",
        "holderPubkey" => Base.encode64(Authority.holder(Matter, log, :clerk)),
        "targets" =>
          Enum.map(cases, fn {name, op, reason} ->
            %{
              "name" => name,
              "operationId" => op.id,
              "reason" => reason && Atom.to_string(reason)
            }
          end)
      })

    shared = %{
      "twin" => "neighbor",
      "mallory" => "resident",
      "trudy" => "neighbor",
      "eve" => "clerk"
    }

    realms = Map.new(scenario.realms, fn {pub, name} -> {pub, Map.get(shared, name, name)} end)
    %{scenario | realms: realms, realmByPubkey: carrier_realm_by_pubkey(realms)}
  end

  # Row 800: a role's holder field may have another name than the role.
  defp township_authority_holder_field_name do
    {sim, root} = authority_shape_sim("authority-holder-field-name")
    {sim, close} = Sim.command(sim, "clerk", :close_matter, [], cap: root.id)

    rename = fn map ->
      {value, map} = Map.pop!(map, "clerk")
      Map.put(map, "chair", value)
    end

    "township_authority_holder_field_name"
    |> authority_shape_scenario(sim, [{close, nil}])
    |> Map.put(:transform, fn vector ->
      vector
      |> update_in(["schema", "fields"], rename)
      |> update_in(["expectAtFullFrontier", "state"], rename)
      |> update_in(["expectAtFullFrontier", "winners"], rename)
    end)
  end

  # Row 800: one genesis seats every role its delegation names.
  defp township_authority_two_role_genesis do
    sim =
      Sim.new(
        DualAuthorityFixture,
        "replica:matter:authority-two-role-genesis",
        ["root"],
        seed: "township:authority-two-role-genesis"
      )

    {sim, genesis} = Sim.create_replica(sim, "root")
    log = Sim.log(sim, "root")
    root = Sim.identity(sim, "root").pub

    unless authority_quarantine(DualAuthorityFixture, log) == [] and
             Authority.holder(DualAuthorityFixture, log, :clerk) == root and
             Authority.holder(DualAuthorityFixture, log, :mayor) == root do
      raise "expected one root genesis to seat both roles"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_two_role_genesis",
      kind: "adversarial",
      module: DualAuthorityFixture,
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: [],
      # The winner column reads one field per operation; this one seats both roles.
      transform: &put_in(&1, ["expectAtFullFrontier", "winners", "mayor"], genesis.id)
    }
  end

  # Row 191 review: a non-integer `dormant_ticks` reaches Elixir's dormant clause, whose
  # stale-holder check refuses a claim that never saw the current acquire before it reads
  # the tick threshold.
  defp township_authority_malformed_dormant_stale_claim do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-malformed-dormant-stale-claim",
        ["clerk", "resident", "neighbor"],
        seed: "township:authority-malformed-dormant-stale-claim:1"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: "x"}}
      )

    sim = Sim.sync_all(sim)
    sim = sim |> Sim.partition("clerk", "resident") |> Sim.partition("neighbor", "resident")

    {sim, to_neighbor} =
      Sim.transfer(sim, "clerk", "neighbor", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync(sim, "clerk", "neighbor")

    {sim, succession} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 3,
        ops: [:close_matter, :reopen_matter]
      )

    sim =
      sim
      |> Sim.heal("clerk", "resident")
      |> Sim.heal("neighbor", "resident")
      |> Sim.sync_all()

    log = Sim.log(sim, "clerk")
    transfer = find_transfer_op!(Map.values(Log.ops(log)), to_neighbor.id)

    unless transfer.id not in succession.deps and transfer.id < succession.id do
      raise "expected the unseen transfer to be concurrent with and judged before the claim"
    end

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[succession.id, "double_transfer"]] do
      raise "expected the stale claim under a malformed dormant policy to be double_transfer"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_malformed_dormant_stale_claim",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  # Row 191 review: a claim that saw the current acquire, under a non-integer
  # `dormant_ticks`, refuses as invalid_succession instead of raising in the judge.
  defp township_authority_malformed_dormant_claim do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-malformed-dormant-claim",
        ["clerk", "resident"],
        seed: "township:authority-malformed-dormant-claim"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: "x"}}
      )

    sim = Sim.sync_all(sim)

    {sim, succession} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 3,
        ops: [:close_matter, :reopen_matter]
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[succession.id, "invalid_succession"]] do
      raise "expected a malformed dormant threshold to refuse the claim as invalid_succession"
    end

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "clerk").pub do
      raise "expected the malformed dormant policy not to move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_malformed_dormant_claim",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_dormant_succession_stale_holder do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-dormant-succession-stale-holder",
        ["clerk", "resident", "neighbor"],
        # Seed chosen so canonical order judges the unseen transfer before the claim.
        seed: "township:authority-dormant-succession-stale-holder:3"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    sim = Sim.sync_all(sim)
    sim = sim |> Sim.partition("clerk", "resident") |> Sim.partition("neighbor", "resident")

    {sim, to_neighbor} =
      Sim.transfer(sim, "clerk", "neighbor", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync(sim, "clerk", "neighbor")

    {sim, succession} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 3,
        ops: [:close_matter, :reopen_matter]
      )

    sim =
      sim
      |> Sim.heal("clerk", "resident")
      |> Sim.heal("neighbor", "resident")
      |> Sim.sync_all()

    log = Sim.log(sim, "clerk")
    transfer = find_transfer_op!(Map.values(Log.ops(log)), to_neighbor.id)

    unless transfer.id not in succession.deps and transfer.id < succession.id do
      raise "expected the unseen transfer to be concurrent with and judged before the claim"
    end

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[succession.id, "double_transfer"]] do
      raise "expected only the claim that never saw the transfer to quarantine"
    end

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "neighbor").pub do
      raise "expected the transfer recipient to keep clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_dormant_succession_stale_holder",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_dormant_succession_stale_acquire do
    # The role leaves the clerk and comes back while the successor is partitioned:
    # the holder key the claim saw is the current one, the acquire is not. A judge
    # that compared holder keys alone would honor the stale claim.
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-dormant-succession-stale-acquire",
        ["clerk", "resident", "neighbor"],
        # Seed chosen so canonical order judges the unseen return before the claim.
        seed: "township:authority-dormant-succession-stale-acquire:1"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    sim = Sim.sync_all(sim)
    sim = sim |> Sim.partition("clerk", "resident") |> Sim.partition("neighbor", "resident")

    {sim, to_neighbor} =
      Sim.transfer(sim, "clerk", "neighbor", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync(sim, "clerk", "neighbor")

    {sim, to_clerk} =
      Sim.transfer(sim, "neighbor", "clerk", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync(sim, "clerk", "neighbor")

    {sim, succession} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 3,
        ops: [:close_matter, :reopen_matter]
      )

    sim =
      sim
      |> Sim.heal("clerk", "resident")
      |> Sim.heal("neighbor", "resident")
      |> Sim.sync_all()

    log = Sim.log(sim, "clerk")
    ops = Map.values(Log.ops(log))
    outbound = find_transfer_op!(ops, to_neighbor.id)
    return = find_transfer_op!(ops, to_clerk.id)

    unless outbound.id not in succession.deps and return.id not in succession.deps and
             return.id < succession.id do
      raise "expected the unseen round trip to be concurrent with and judged before the claim"
    end

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[succession.id, "double_transfer"]] do
      raise "expected only the claim that never saw the round trip to quarantine"
    end

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "clerk").pub do
      raise "expected the clerk to keep clerk authority after the round trip"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_dormant_succession_stale_acquire",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_command_shaped_revoke do
    sim =
      Sim.new(
        Matter,
        "replica:matter:authority-command-shaped-revoke",
        ["clerk", "resident", "neighbor"],
        seed: "township:authority-command-shaped-revoke"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    {sim, to_resident} =
      Sim.transfer(sim, "clerk", "resident", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync_all(sim)

    # Only an :authority op revokes; a command carrying a revoke-shaped body is a
    # malformed command and confers no revocation.
    {sim, fake_command} = Sim.append(sim, "clerk", :command, {:revoke, to_resident.id})
    sim = Sim.sync_all(sim)

    {sim, to_neighbor} =
      Sim.transfer(sim, "resident", "neighbor", :clerk, ops: [:close_matter, :reopen_matter])

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    transfer = find_transfer_op!(Map.values(Log.ops(log)), to_neighbor.id)

    unless to_neighbor.parent_id == to_resident.id and fake_command.id in transfer.deps do
      raise "expected the resident to transfer under a child of d1 after the command-shaped revoke"
    end

    authority_quarantine = authority_quarantine(log)

    unless authority_quarantine == [[fake_command.id, "malformed_command"]] do
      raise "expected only the command-shaped revoke to quarantine, as malformed_command"
    end

    unless Authority.holder(Matter, log, :clerk) == Sim.identity(sim, "neighbor").pub do
      raise "expected the transfer under d1's child to stay honored and move clerk authority"
    end

    realms = realm_index(sim)

    %{
      name: "township_authority_command_shaped_revoke",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine
    }
  end

  defp township_authority_succession_genesis_poisoning do
    sim =
      Sim.new(
        Matter,
        "replica:matter:succession-genesis-poisoning",
        ["clerk", "resident", "mallory"],
        seed: "township:succession-genesis-poisoning"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    sim = Sim.sync_all(sim)

    {sim, succession} =
      Sim.succeed(sim, "resident", :clerk,
        at_tick: 3,
        ops: [:close_matter, :reopen_matter]
      )

    {:succeed, :clerk, successor_delegation, 3} = succession.body
    sim = Sim.sync_all(sim)

    {sim, poisoned_genesis} =
      Sim.append(sim, "mallory", :authority, {:genesis, successor_delegation, %{}})

    sim = Sim.sync_all(sim)

    {sim, transfer_delegation} =
      Sim.transfer(sim, "resident", "mallory", :clerk,
        at_tick: 4,
        ops: [:close_matter]
      )

    sim = Sim.sync_all(sim)

    {sim, close} =
      Sim.command(sim, "mallory", :close_matter, [], cap: transfer_delegation.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_honored!(log, succession.id)
    assert_authority_reason!(log, poisoned_genesis.id, :impostor_genesis)
    assert_authority_honored!(log, close.id)

    capability_scenario("township_authority_succession_genesis_poisoning", sim, log, %{
      "targetOperationId" => poisoned_genesis.id,
      "expectedReason" => "impostor_genesis",
      "successionOperationId" => succession.id,
      "honoredCommandOperationId" => close.id,
      "successorDelegationId" => successor_delegation.id,
      "transferDelegationId" => transfer_delegation.id
    })
  end

  defp township_authority_rooted_transfer_not_holder do
    sim =
      Sim.new(
        Matter,
        "replica:matter:rooted-transfer-not-holder",
        ["clerk", "resident", "mallory"],
        seed: "township:rooted-transfer-not-holder"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    {sim, resident_grant} =
      Sim.grant(sim, "clerk", "resident",
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk]
      )

    sim = Sim.sync_all(sim)
    resident = Sim.identity(sim, "resident")
    mallory = Sim.identity(sim, "mallory")
    clerk = Sim.identity(sim, "clerk")
    replica = Sim.replica(sim)

    rooted_transfer_delegation =
      Delegation.new(resident, replica, mallory.pub,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        parent_id: resident_grant.id
      )

    unless Delegation.attenuates?(rooted_transfer_delegation, resident_grant) do
      raise "expected the non-holder transfer delegation to remain properly rooted"
    end

    log = Sim.log(sim, "clerk")

    transfer =
      Op.new(
        resident,
        replica,
        Log.frontier(log),
        :authority,
        {:transfer, :clerk, rooted_transfer_delegation, 0}
      )

    log = Log.append!(log, transfer)

    assert_authority_reason!(log, transfer.id, :transfer_not_holder)

    unless Authority.holder(Matter, log, :clerk) == clerk.pub do
      raise "expected the rooted non-holder transfer not to move clerk authority"
    end

    capability_scenario("township_authority_rooted_transfer_not_holder", sim, log, %{
      "targetOperationId" => transfer.id,
      "expectedReason" => "transfer_not_holder",
      "rootedDelegationId" => rooted_transfer_delegation.id,
      "parentDelegationId" => resident_grant.id
    })
  end

  defp township_authority_replayed_genesis do
    sim =
      Sim.new(
        Matter,
        "replica:matter:replayed-genesis",
        ["clerk", "resident", "mallory"],
        seed: "township:replayed-genesis"
      )

    {sim, genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {:genesis, genesis_delegation, _policies} = genesis.body
    sim = Sim.sync_all(sim)
    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    mallory = Sim.identity(sim, "mallory")
    replica = Sim.replica(sim)

    {sim, replayed_genesis} =
      Sim.append(
        sim,
        "mallory",
        :authority,
        {:genesis, genesis_delegation, %{clerk: %{successor: mallory.pub, dormant_ticks: 0}}}
      )

    sim = Sim.sync_all(sim)
    {sim, clerk_command} = Sim.command(sim, "clerk", :close_matter, [])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    analysis = Authority.analyze(Matter, log)

    assert_authority_honored!(log, clerk_command.id)
    assert_authority_reason!(log, replayed_genesis.id, :unauthorized_genesis)

    unless analysis.holders[:clerk] == clerk.pub do
      raise "expected replayed genesis not to move the clerk holder"
    end

    unless analysis.policies.clerk.successor == resident.pub do
      raise "expected replayed genesis not to replace the root-authored succession policy"
    end

    capability_scenario("township_authority_replayed_genesis", sim, log, %{
      "targetOperationId" => replayed_genesis.id,
      "expectedReason" => "unauthorized_genesis",
      "honoredClerkOperationId" => clerk_command.id,
      "expectedSuccessorPubkey" => Base.encode64(resident.pub),
      "replica" => replica
    })
  end

  defp township_foreign_replica_injection do
    sim = carrier_base_sim()
    log = Sim.log(sim, "resident")

    genuine_genesis_id =
      log
      |> Log.topo_ops()
      |> Enum.find(&(&1.kind == :authority and match?({:genesis, _, _}, &1.body)))
      |> Map.fetch!(:id)

    {foreign_replica, foreign_op} =
      Enum.find_value(0..10_000, fn attempt ->
        attacker =
          Identity.from_seed(
            "foreign-attacker",
            "township:foreign-replica-injection:#{attempt}"
          )

        replica =
          Authority.bind_replica(
            "replica:matter:foreign-replica-injection",
            attacker.pub
          )

        delegation =
          Delegation.genesis(attacker, replica,
            ops: [:close_matter, :reopen_matter],
            roles: [:clerk],
            live: true
          )

        op = Op.new(attacker, replica, [], :authority, {:genesis, delegation, %{}})
        if op.id < genuine_genesis_id, do: {replica, op}
      end) ||
        raise "could not deterministically grind a foreign root op before the genuine genesis"

    unless Op.valid?(foreign_op) do
      raise "expected foreign-replica injection evidence to carry a validly signed op"
    end

    capability_scenario("township_foreign_replica_injection", sim, log, %{
      "case" => "foreign_replica_injection",
      "foreignReplica" => foreign_replica,
      "foreignCarrierOp" => carrier_frame(foreign_op),
      "genuineGenesisOperationId" => genuine_genesis_id
    })
  end

  # Plan 162 step 2b(d): a delegation chain minted for a same-root *sibling*
  # replica is retained as evidence but rejected by `validate_delegation/6`.
  # Commands report the structural `:wrong_replica` reason; a transfer citing
  # the invalid chain reports `:invalid_transfer` and cannot move the holder.
  defp township_authority_cross_replica_replay do
    sim =
      Sim.new(
        Matter,
        "replica:matter:cross-replica-replay",
        ["clerk", "mallory"],
        seed: "township:cross-replica-replay"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    sim = Sim.sync_all(sim)
    clerk = Sim.identity(sim, "clerk")
    mallory = Sim.identity(sim, "mallory")
    replica = Sim.replica(sim)

    sibling_replica =
      Authority.bind_replica("replica:matter:cross-replica-sibling", clerk.pub)

    sibling_genesis =
      Delegation.genesis(clerk, sibling_replica,
        ops: [:post],
        roles: [:clerk],
        live: true
      )

    sibling_grant =
      Delegation.new(clerk, sibling_replica, mallory.pub,
        ops: [:post],
        parent_id: sibling_genesis.id
      )

    sibling_transfer =
      Delegation.new(clerk, sibling_replica, mallory.pub,
        ops: [:post],
        roles: [:clerk],
        parent_id: sibling_genesis.id
      )

    log = Sim.log(sim, "clerk")

    replayed_genesis =
      Op.new(
        mallory,
        replica,
        Log.frontier(log),
        :authority,
        {:genesis, sibling_genesis, %{}}
      )

    log = Log.append!(log, replayed_genesis)

    replayed_grant =
      Op.new(mallory, replica, Log.frontier(log), :authority, {:grant, sibling_grant})

    log = Log.append!(log, replayed_grant)
    rejected_post = "mallory: cross-replica replayed capability"

    target =
      Op.new(
        mallory,
        replica,
        Log.frontier(log),
        :command,
        {:post, [rejected_post]},
        cap: sibling_grant.id
      )

    log = Log.append!(log, target)

    # Sibling transfer authored by the current holder. It reaches the role
    # timeline but its foreign delegation is refused as :invalid_transfer.
    replayed_transfer =
      Op.new(
        clerk,
        replica,
        Log.frontier(log),
        :authority,
        {:transfer, :clerk, sibling_transfer, 1}
      )

    log = Log.append!(log, replayed_transfer)

    # `validate_delegation/6`'s replica arm fires ahead of the genesis arms, so
    # a same-root sibling genesis is refused as :wrong_replica.
    assert_authority_reason!(log, replayed_genesis.id, :wrong_replica)
    assert_authority_reason!(log, target.id, :wrong_replica)
    assert_authority_reason!(log, replayed_transfer.id, :invalid_transfer)
    assert_post_absent!(log, rejected_post)

    unless Authority.analyze(Matter, log).holders.clerk == clerk.pub do
      raise "expected sibling transfer replay not to move the clerk holder"
    end

    capability_scenario("township_authority_cross_replica_replay", sim, log, %{
      "case" => "cross_replica_replay",
      "targetOperationId" => target.id,
      "expectedReason" => "wrong_replica",
      "transferExpectedReason" => "invalid_transfer",
      "rejectedPost" => rejected_post,
      "siblingReplica" => sibling_replica,
      "siblingGrantDelegationId" => sibling_grant.id,
      "siblingTransferDelegationId" => sibling_transfer.id,
      "replayedGenesisOperationId" => replayed_genesis.id,
      "replayedTransferOperationId" => replayed_transfer.id
    })
  end

  defp township_authority_malformed_heartbeat do
    sim =
      Sim.new(
        Matter,
        "replica:matter:malformed-heartbeat",
        ["clerk", "resident"],
        seed: "township:malformed-heartbeat"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {sim, heartbeat} = Sim.append(sim, "clerk", :authority, {:heartbeat, :clerk, "9"})
    sim = Sim.sync_all(sim)
    {sim, succession} = Sim.succeed(sim, "resident", :clerk, at_tick: 3)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, heartbeat.id, :malformed_term)
    assert_authority_honored!(log, succession.id)

    unless Authority.analyze(Matter, log).holders.clerk == Sim.identity(sim, "resident").pub do
      raise "expected malformed heartbeat not to block the legitimate succession"
    end

    capability_scenario("township_authority_malformed_heartbeat", sim, log, %{
      "targetOperationId" => heartbeat.id,
      "expectedReason" => "malformed_term",
      "honoredSuccessionOperationId" => succession.id
    })
  end

  defp township_authority_malformed_transfer do
    sim =
      Sim.new(
        Matter,
        "replica:matter:malformed-transfer",
        ["clerk", "mallory"],
        seed: "township:malformed-transfer"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    {sim, delegation} =
      Sim.transfer(sim, "clerk", "mallory", :clerk, at_tick: "9", ops: [:post])

    transfer =
      sim
      |> Sim.log("clerk")
      |> Log.topo_ops()
      |> Enum.find(fn
        %{body: {:transfer, :clerk, %Delegation{id: id}, "9"}} -> id == delegation.id
        _other -> false
      end)

    unless match?(%Op{}, transfer), do: raise("missing malformed transfer operation")

    sim = Sim.sync_all(sim)
    rejected_post = "mallory: malformed transfer capability"
    {sim, target} = Sim.command(sim, "mallory", :post, [rejected_post], cap: delegation.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, transfer.id, :malformed_term)
    assert_authority_reason!(log, target.id, :no_capability)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_authority_malformed_transfer", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "no_capability",
      "rejectedPost" => rejected_post,
      "malformedTransferOperationId" => transfer.id,
      "malformedTransferDelegationId" => delegation.id
    })
  end

  # Tick shape must quarantine independently of the role timeline: a signed
  # heartbeat or transfer naming a role the schema never declared still
  # carries a malformed tick, and both runtimes must report :malformed_term
  # rather than silently ignoring the op on the BEAM side only.
  defp township_authority_undeclared_role_tick do
    sim =
      Sim.new(
        Matter,
        "replica:matter:undeclared-role-tick",
        ["clerk", "resident"],
        seed: "township:undeclared-role-tick"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, heartbeat} = Sim.append(sim, "clerk", :authority, {:heartbeat, :ghost, "9"})

    {sim, delegation} =
      Sim.transfer(sim, "clerk", "resident", :ghost, at_tick: "9", ops: [:post])

    transfer =
      sim
      |> Sim.log("clerk")
      |> Log.topo_ops()
      |> Enum.find(fn
        %{body: {:transfer, :ghost, %Delegation{id: id}, "9"}} -> id == delegation.id
        _other -> false
      end)

    unless match?(%Op{}, transfer), do: raise("missing undeclared-role transfer operation")

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, heartbeat.id, :malformed_term)
    assert_authority_reason!(log, transfer.id, :malformed_term)

    unless Authority.analyze(Matter, log).holders.clerk == Sim.identity(sim, "clerk").pub do
      raise "expected undeclared-role ticks not to disturb the clerk holder"
    end

    capability_scenario("township_authority_undeclared_role_tick", sim, log, %{
      "targetOperationId" => heartbeat.id,
      "expectedReason" => "malformed_term",
      "undeclaredTransferOperationId" => transfer.id,
      "undeclaredTransferDelegationId" => delegation.id
    })
  end

  # Row 768: `Lattice.Authority` matches authority bodies by exact tuple shape. A body with a
  # missing or an additional element introduces no delegation, moves no holder, carries no
  # policy and has no reason of its own, so a command citing its delegation has no capability.
  # A `:continuation_v1` proof is the exception: its body is refused by name at any arity.
  defp township_authority_tuple_arity do
    {sim, root} = authority_shape_sim("tuple-arity")
    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    [d1, d2, d3, d4, d5, d6] = shape_delegations(sim, root, "clerk", "resident", 6)
    claim = Delegation.new(resident, sim.replica, resident.pub, ops: [:post], roles: [:clerk])

    second_root =
      Delegation.genesis(clerk, sim.replica, ops: [:post], roles: [:clerk], live: true)

    policies = %{clerk: %{successor: resident.pub, dormant_ticks: 0}}

    {sim, live} = Sim.grant(sim, "clerk", "resident", ops: [:post, :set_title])

    {sim, _bodies} =
      append_all(sim, "clerk", :authority, [
        {:genesis, second_root},
        {:genesis, second_root, policies, :extra},
        {},
        {:grant},
        {:grant, d1, :extra},
        {:transfer, :clerk, d2},
        {:transfer, :clerk, d3, 1, :extra},
        {:heartbeat, :clerk},
        {:heartbeat, :clerk, "9", :extra},
        {:revoke},
        {:revoke, live.id, :extra}
      ])

    sim = Sim.sync_all(sim)

    {sim, [_short, _long, continuation, exact_claim]} =
      append_all(sim, "resident", :authority, [
        {:succeed, :clerk, d4},
        {:succeed, :clerk, d5, 3, :extra},
        {:succeed, :clerk, d6, {:continuation_v1, %{}}, :extra},
        {:succeed, :clerk, claim, 3}
      ])

    {sim, cited} = post_with_caps(sim, "resident", Enum.map([d1, d2, d3, d4, d5, d6], & &1.id))
    {sim, [_honored]} = post_with_caps(sim, "resident", [live.id])

    authority_shape_scenario(
      "township_authority_tuple_arity",
      sim,
      [{continuation, :unauthorized_continuation}, {exact_claim, :unauthorized_succession}] ++
        Enum.map(cited, &{&1, :no_capability})
    )
  end

  # Row 768: a cited or revoked delegation id is compared as the exact bytes on the op. An id
  # that differs by one byte, is not text, or is not a binary names no delegation.
  defp township_authority_id_bytes do
    {sim, root} = authority_shape_sim("id-bytes")
    [delegation] = shape_delegations(sim, root, "clerk", "resident", 1)
    {sim, _grant} = Sim.append(sim, "clerk", :authority, {:grant, delegation})

    other_ids = [
      <<0xEF, 0xBB, 0xBF>> <> delegation.id,
      <<0xFF>> <> delegation.id,
      delegation.id <> <<0>>,
      "",
      7,
      :extra,
      [delegation.id]
    ]

    {sim, revokes} = append_all(sim, "clerk", :authority, Enum.map(other_ids, &{:revoke, &1}))
    sim = Sim.sync_all(sim)
    {sim, refused} = post_with_caps(sim, "resident", other_ids)
    {sim, [_honored]} = post_with_caps(sim, "resident", [delegation.id])

    # Argument text keeps the same bytes, since a command may carry an id as an argument.
    marked = <<0xEF, 0xBB, 0xBF>> <> "resident: marked post"
    {sim, _honored} = Sim.command(sim, "resident", :post, [marked], cap: delegation.id)

    authority_shape_scenario(
      "township_authority_id_bytes",
      sim,
      Enum.map(revokes, &{&1, :unauthorized_revoke}) ++ Enum.map(refused, &{&1, :no_capability})
    )
  end

  # Row 768: only a command cites a capability. The `cap` of any other kind is signed but never
  # read, so its value changes neither the op's effect nor its reason.
  defp township_authority_cap_on_non_command do
    {sim, root} = authority_shape_sim("cap-on-non-command")
    unread = ["unknown", <<0xFF, 0xFE>>, 7, :extra, [], %{}]
    delegations = shape_delegations(sim, root, "clerk", "resident", length(unread) + 1)
    {revoked, granted} = List.pop_at(delegations, -1)

    sim =
      Enum.zip(granted, unread)
      |> Enum.reduce(sim, fn {delegation, cap}, acc ->
        {acc, _} = Sim.append(acc, "clerk", :authority, {:grant, delegation}, cap: cap)
        acc
      end)

    {sim, _} = Sim.append(sim, "clerk", :authority, {:grant, revoked})
    {sim, _} = Sim.append(sim, "clerk", :authority, {:revoke, revoked.id}, cap: 7)
    sim = Sim.sync_all(sim)

    {sim, _request} =
      Sim.append(sim, "resident", :inbox, {:request, "minutes", {:post, []}}, cap: 7)

    {sim, tombstone} = Sim.append(sim, "resident", :tombstone, {:extra}, cap: 7)
    {sim, _honored} = post_with_caps(sim, "resident", Enum.map(granted, & &1.id))
    {sim, [after_revoke]} = post_with_caps(sim, "resident", [revoked.id])

    authority_shape_scenario("township_authority_cap_on_non_command", sim, [
      {tombstone, :unauthorized_tombstone},
      {after_revoke, :revoked_capability}
    ])
  end

  # Row 768: a role that is not an atom names no declared role. The op moves no holder and has
  # no reason of its own, but the delegation it carries is still introduced. Tick shape is
  # checked for every role, and a `:continuation_v1` proof is judged for every role.
  defp township_authority_non_atom_role do
    {sim, root} = authority_shape_sim("non-atom-role")
    roles = ["clerk", 7, nil, [:clerk]]
    transfers = shape_delegations(sim, root, "clerk", "resident", 5)
    claims = shape_delegations(sim, root, "clerk", "mallory", 5)
    {bad_tick, transfers} = List.pop_at(transfers, -1)
    {continued, claims} = List.pop_at(claims, -1)

    {sim, _} =
      append_all(
        sim,
        "clerk",
        :authority,
        Enum.map(roles, &{:heartbeat, &1, 9}) ++
          Enum.map(Enum.zip(roles, transfers), fn {role, d} -> {:transfer, role, d, 1} end) ++
          Enum.map(Enum.zip(roles, claims), fn {role, d} -> {:succeed, role, d, 3} end)
      )

    {sim, malformed} =
      append_all(sim, "clerk", :authority, [
        {:heartbeat, "clerk", "9"},
        {:transfer, "clerk", bad_tick, "9"}
      ])

    {sim, continuation} =
      Sim.append(
        sim,
        "clerk",
        :authority,
        {:succeed, "clerk", continued, {:continuation_v1, %{}}}
      )

    sim = Sim.sync_all(sim)
    {sim, _honored} = post_with_caps(sim, "resident", Enum.map(transfers, & &1.id))
    {sim, _honored} = post_with_caps(sim, "mallory", Enum.map(claims, & &1.id))
    {sim, [uncited]} = post_with_caps(sim, "resident", [bad_tick.id])

    authority_shape_scenario(
      "township_authority_non_atom_role",
      sim,
      [{continuation, :unauthorized_continuation}, {uncited, :no_capability}] ++
        Enum.map(malformed, &{&1, :malformed_term})
    )
  end

  # Row 768: every valid root genesis merges its policy map over the earlier ones, so the last
  # value for a role is the one a succession is judged by, including a value that names no
  # usable successor. A `policies` term that is not a map carries nothing to merge.
  defp township_authority_repeated_genesis_policy do
    repeated_genesis_policy_vector(
      "township_authority_repeated_genesis_policy",
      fn _resident -> %{clerk: "x"} end,
      :unauthorized_succession
    )
  end

  defp township_authority_repeated_genesis_successorless do
    repeated_genesis_policy_vector(
      "township_authority_repeated_genesis_successorless",
      fn _resident -> %{clerk: %{dormant_ticks: 0}} end,
      :unauthorized_succession
    )
  end

  defp township_authority_repeated_genesis_wide_policy do
    repeated_genesis_policy_vector(
      "township_authority_repeated_genesis_wide_policy",
      fn resident ->
        %{clerk: %{:successor => resident.pub, "note" => 1, :dormant_ticks => 9}}
      end,
      :premature_succession
    )
  end

  defp township_authority_repeated_genesis_non_map do
    repeated_genesis_policy_vector(
      "township_authority_repeated_genesis_non_map",
      fn _resident -> "x" end,
      nil
    )
  end

  defp repeated_genesis_policy_vector(name, later_policies, reason) do
    sim =
      Sim.new(
        Matter,
        "replica:matter:" <> String.replace_prefix(name, "township_", ""),
        ["clerk", "resident"],
        seed: "township:" <> name
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")

    repeated =
      Delegation.genesis(clerk, sim.replica, ops: [:post], roles: [:clerk], live: true)

    {sim, _} =
      Sim.append(sim, "clerk", :authority, {:genesis, repeated, later_policies.(resident)})

    sim = Sim.sync_all(sim)
    {sim, succession} = Sim.succeed(sim, "resident", :clerk, at_tick: 3, ops: [:close_matter])
    authority_shape_scenario(name, sim, [{succession, reason}])
  end

  defp authority_shape_sim(label) do
    sim =
      Sim.new(Matter, "replica:matter:" <> label, ["clerk", "resident", "mallory"],
        seed: "township:" <> label
      )

    {sim, genesis} = Sim.create_replica(sim, "clerk")
    {:genesis, root, _policies} = genesis.body
    {Sim.sync_all(sim), root}
  end

  # The same realms before any operation, with the root delegation a genesis would carry.
  defp authority_shape_sim_unstarted(label) do
    sim =
      Sim.new(Matter, "replica:matter:" <> label, ["clerk", "resident", "mallory"],
        seed: "township:" <> label
      )

    root =
      Delegation.genesis(Sim.identity(sim, "clerk"), sim.replica,
        ops: [:close_matter, :reopen_matter],
        roles: [:clerk],
        live: true
      )

    {sim, root}
  end

  # Distinct delegations under the root, each of which allows `:post`.
  defp shape_delegations(sim, root, issuer, audience, count) do
    others = [:set_title, :set_summary, :admit, :remove_member, :close_matter, :reopen_matter]

    [[] | Enum.map(others, &[&1])]
    |> Enum.take(count)
    |> Enum.map(fn ops ->
      Delegation.new(
        Sim.identity(sim, issuer),
        sim.replica,
        Sim.identity(sim, audience).pub,
        ops: [:post | ops],
        roles: [:clerk],
        parent_id: root.id
      )
    end)
  end

  defp append_all(sim, realm, kind, bodies) do
    {ops, sim} =
      Enum.map_reduce(bodies, sim, fn body, acc ->
        {acc, op} = Sim.append(acc, realm, kind, body)
        {op, acc}
      end)

    {sim, ops}
  end

  defp post_with_caps(sim, realm, caps) do
    {ops, sim} =
      caps
      |> Enum.with_index()
      |> Enum.map_reduce(sim, fn {cap, index}, acc ->
        {acc, op} = Sim.command(acc, realm, :post, ["#{realm}: post #{index}"], cap: cap)
        {op, acc}
      end)

    {sim, ops}
  end

  # The whole reason map is pinned, so an op that should be honored cannot gain one unseen.
  defp authority_shape_scenario(name, sim, expected) do
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    realms = realm_index(sim)
    reasons = authority_quarantine(log)

    unless reasons ==
             Enum.sort(for {op, reason} <- expected, reason, do: [op.id, Atom.to_string(reason)]) do
      raise "expected #{name} to have exactly the pinned reasons, got #{inspect(reasons)}"
    end

    %{
      name: name,
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: reasons
    }
  end

  defp township_link_election do
    sim =
      Sim.new(
        Matter,
        "replica:matter:link-election",
        ["clerk", "resident"],
        seed: "township:link-election"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    {sim, delegation} =
      Sim.grant(sim, "clerk", "resident", ops: [:link_election])

    sim = Sim.sync_all(sim)
    spec_digest = String.duplicate("E", 43)

    {sim, link} =
      Sim.command(
        sim,
        "resident",
        :link_election,
        [spec_digest],
        cap: delegation.id
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    assert_authority_honored!(log, link.id)

    capability_scenario("township_link_election", sim, log, %{
      "case" => "link_election",
      "linkOperationId" => link.id,
      "specDigest" => spec_digest,
      "commandNames" =>
        Enum.map(Matter.__lattice_commands__(), fn {name, _arity, _args} ->
          Atom.to_string(name)
        end),
      "commandTable" =>
        Enum.map(Matter.__lattice_commands__(), fn {name, arity, _args} ->
          [Atom.to_string(name), arity]
        end)
    })
  end

  defp township_capability_invalid do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-invalid",
        ["clerk", "resident"],
        seed: "township:capability-invalid"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    clerk = Sim.identity(sim, "clerk")
    resident = Sim.identity(sim, "resident")
    replica = Sim.replica(sim)
    missing_parent_id = String.duplicate("M", 43)

    invalid_delegation =
      Delegation.new(clerk, replica, resident.pub,
        ops: [:post],
        parent_id: missing_parent_id
      )

    unless Delegation.valid_sig?(invalid_delegation) do
      raise "expected missing-parent delegation to remain structurally signed"
    end

    introduction =
      Op.new(
        clerk,
        replica,
        Log.frontier(Sim.log(sim, "clerk")),
        :authority,
        {:grant, invalid_delegation}
      )

    log = Sim.log(sim, "clerk") |> Log.append!(introduction)
    rejected_post = "resident: invalid capability chain"

    target =
      Op.new(
        resident,
        replica,
        Log.frontier(log),
        :command,
        {:post, [rejected_post]},
        cap: invalid_delegation.id
      )

    log = Log.append!(log, target)

    assert_authority_reason!(log, introduction.id, :missing_parent)
    assert_authority_reason!(log, target.id, :invalid_capability)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_capability_invalid", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "invalid_capability",
      "rejectedPost" => rejected_post,
      "invalidDelegationIntroductionId" => introduction.id,
      "invalidDelegationId" => invalid_delegation.id,
      "missingParentDelegationId" => missing_parent_id
    })
  end

  defp township_capability_wrong_audience do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-wrong-audience",
        ["clerk", "resident", "mallory"],
        seed: "township:capability-wrong-audience"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    sim = Sim.sync_all(sim)
    rejected_post = "mallory: borrowed resident capability"

    {sim, target} =
      Sim.command(sim, "mallory", :post, [rejected_post], cap: delegation.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, target.id, :capability_wrong_audience)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_capability_wrong_audience", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "capability_wrong_audience",
      "rejectedPost" => rejected_post
    })
  end

  defp township_capability_operation_not_granted do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-operation-not-granted",
        ["clerk", "resident"],
        seed: "township:capability-operation-not-granted"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:set_title])
    sim = Sim.sync_all(sim)
    rejected_post = "resident: operation outside delegation"

    {sim, target} =
      Sim.command(sim, "resident", :post, [rejected_post], cap: delegation.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, target.id, :operation_not_granted)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_capability_operation_not_granted", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "operation_not_granted",
      "rejectedPost" => rejected_post
    })
  end

  defp township_capability_not_visible do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-not-visible",
        ["clerk", "resident"],
        seed: "township:capability-not-visible"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    sim = sim |> Sim.sync_all() |> Sim.partition("clerk", "resident")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:post])

    introduction =
      sim
      |> Sim.log("clerk")
      |> Log.topo_ops()
      |> Enum.find(fn
        %Op{kind: :authority, body: {:grant, %Delegation{id: id}}} ->
          id == delegation.id

        _op ->
          false
      end)

    introduction =
      case introduction do
        %Op{} = op -> op
        nil -> raise "missing not-visible delegation introduction"
      end

    rejected_post = "resident: capability was not visible"

    {sim, target} =
      Sim.command(sim, "resident", :post, [rejected_post], cap: delegation.id)

    sim = sim |> Sim.heal("clerk", "resident") |> Sim.sync_all()
    log = Sim.log(sim, "clerk")

    if introduction.id in target.deps do
      raise "expected not-visible command to exclude its grant introduction"
    end

    assert_authority_reason!(log, target.id, :capability_not_visible)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_capability_not_visible", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "capability_not_visible",
      "rejectedPost" => rejected_post,
      "delegationIntroductionId" => introduction.id
    })
  end

  defp township_capability_role_not_granted do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-role-not-granted",
        ["clerk", "resident"],
        seed: "township:capability-role-not-granted"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    sim = Sim.sync_all(sim)
    {sim, setup} = Sim.command(sim, "clerk", :close_matter, [])
    sim = Sim.sync_all(sim)
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:reopen_matter])
    sim = Sim.sync_all(sim)

    {sim, target} =
      Sim.command(sim, "resident", :reopen_matter, [], cap: delegation.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_honored!(log, setup.id)
    assert_authority_reason!(log, target.id, :role_not_granted)

    unless Lattice.state(Matter, log).clerk_locked? do
      raise "expected role-less reopen command to preserve the closed matter"
    end

    capability_scenario("township_capability_role_not_granted", sim, log, %{
      "targetOperationId" => target.id,
      "expectedReason" => "role_not_granted",
      "setupOperationId" => setup.id
    })
  end

  defp township_capability_revoked_causal do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-revoked-causal",
        ["clerk", "resident"],
        seed: "township:capability-revoked-causal"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    sim = Sim.sync_all(sim)

    before_post = "resident: causally before revoke"
    {sim, before} = Sim.command(sim, "resident", :post, [before_post], cap: delegation.id)
    sim = Sim.sync_all(sim)
    sim = Sim.partition(sim, "clerk", "resident")

    concurrent_post = "resident: concurrent with revoke"

    {sim, concurrent} =
      Sim.command(sim, "resident", :post, [concurrent_post], cap: delegation.id)

    {sim, revoke} = Sim.revoke(sim, "clerk", delegation.id)
    sim = sim |> Sim.heal("clerk", "resident") |> Sim.sync_all()
    after_post = "resident: causally after revoke"
    {sim, after_revoke} = Sim.command(sim, "resident", :post, [after_post], cap: delegation.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_honored!(log, before.id)
    assert_authority_reason!(log, concurrent.id, :revoked_capability)
    assert_authority_reason!(log, after_revoke.id, :revoked_capability)

    unless before.id in revoke.deps and concurrent.id not in revoke.deps and
             revoke.id not in concurrent.deps and revoke.id in after_revoke.deps do
      raise "expected before/concurrent/after revoke causal relationships"
    end

    posts = Lattice.state(Matter, log).posts

    unless before_post in posts and concurrent_post not in posts and after_post not in posts do
      raise "expected only the causally-before command to materialize"
    end

    capability_scenario("township_capability_revoked_causal", sim, log, %{
      "delegationId" => delegation.id,
      "beforeOperationId" => before.id,
      "beforePost" => before_post,
      "concurrentOperationId" => concurrent.id,
      "concurrentPost" => concurrent_post,
      "revokeOperationId" => revoke.id,
      "afterOperationId" => after_revoke.id,
      "afterPost" => after_post
    })
  end

  defp township_capability_revoked_chain do
    sim =
      Sim.new(
        Matter,
        "replica:matter:capability-revoked-chain",
        ["clerk", "resident", "mallory"],
        seed: "township:capability-revoked-chain"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, parent} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    sim = Sim.sync_all(sim)
    {sim, child} = Sim.grant(sim, "resident", "mallory", ops: [:post])
    sim = Sim.sync_all(sim)
    {sim, revoke} = Sim.revoke(sim, "clerk", parent.id)
    sim = Sim.sync_all(sim)
    rejected_post = "mallory: child use after parent revoke"

    {sim, target} =
      Sim.command(sim, "mallory", :post, [rejected_post], cap: child.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    unless child.parent_id == parent.id and revoke.id in target.deps do
      raise "expected child delegation use to follow its parent revoke"
    end

    assert_authority_reason!(log, target.id, :revoked_capability)
    assert_post_absent!(log, rejected_post)

    capability_scenario("township_capability_revoked_chain", sim, log, %{
      "parentDelegationId" => parent.id,
      "childDelegationId" => child.id,
      "revokeOperationId" => revoke.id,
      "targetOperationId" => target.id,
      "rejectedPost" => rejected_post
    })
  end

  defp township_revoke_unauthorized do
    sim =
      Sim.new(
        Matter,
        "replica:matter:revoke-unauthorized",
        ["clerk", "resident", "mallory"],
        seed: "township:revoke-unauthorized"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    sim = Sim.sync_all(sim)
    {sim, bad_revoke} = Sim.revoke(sim, "mallory", delegation.id)
    sim = Sim.sync_all(sim)
    honored_post = "resident: honored after unauthorized revoke"

    {sim, target} =
      Sim.command(sim, "resident", :post, [honored_post], cap: delegation.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    unless bad_revoke.id in target.deps do
      raise "expected honored control command to be causally after the bad revoke"
    end

    assert_authority_reason!(log, bad_revoke.id, :unauthorized_revoke)
    assert_authority_honored!(log, target.id)

    unless honored_post in Lattice.state(Matter, log).posts do
      raise "expected unauthorized revoke to leave the delegation usable"
    end

    capability_scenario("township_revoke_unauthorized", sim, log, %{
      "delegationId" => delegation.id,
      "revokeOperationId" => bad_revoke.id,
      "targetOperationId" => target.id,
      "honoredPost" => honored_post
    })
  end

  # --- Plan 149 lease vectors (V6) -----------------------------------------

  # Plan 179: new vectors only; all legacy scenario inputs remain unchanged.
  defp beacon_sim(name) do
    sim =
      Sim.new(
        Matter,
        "replica:matter:beacon-#{name}",
        ["clerk", "resident", "w0", "w1", "w2", "w3"],
        seed: "township:beacon"
      )

    policies = %{
      __beacon__: %{
        mode: :witnessed,
        version: 1,
        witnesses: ["w0", "w1", "w2", "w3"],
        threshold: 2,
        max_epoch_step: 10
      }
    }

    policies =
      if name == "founder-loss",
        do:
          Map.put(policies, :clerk, %{
            successor: "resident",
            recovery: %{
              mode: :witnessed,
              version: 1,
              witnesses: ["w0", "w1", "w2", "w3"],
              threshold: 2
            }
          }),
        else: policies

    Sim.create_replica(sim, "clerk", policies: policies)
  end

  defp township_beacon_witnessed_unbound_root do
    sim =
      Sim.new(Matter, "replica:matter:beacon-unbound-root", ["clerk", "resident", "outsider"],
        seed: "beacon:unbound-review"
      )

    root = Sim.identity(sim, "clerk")
    root_delegation = Delegation.genesis(root, sim.replica, ops: [:post], roles: [:clerk])
    {sim, _} = Sim.append(sim, "clerk", :authority, {:genesis, root_delegation, %{}})
    sim = %{sim | caps: Map.put(sim.caps, "clerk", [root_delegation])} |> Sim.sync_all()
    {sim, lease} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    outsider = Sim.identity(sim, "outsider")
    outsider_delegation = Delegation.genesis(outsider, sim.replica, ops: [:post])

    policy = %{
      mode: :witnessed,
      version: 1,
      witnesses: [outsider.pub],
      threshold: 1,
      max_epoch_step: 10
    }

    {sim, _} =
      Sim.append(
        sim,
        "outsider",
        :authority,
        {:genesis, outsider_delegation, %{__beacon__: policy}}
      )

    sim = Sim.sync_all(sim)
    {sim, bad} = Sim.beacon(sim, "outsider", 4, witnesses: ["outsider"])
    sim = Sim.sync_all(sim)

    {sim, post} =
      Sim.command(sim, "resident", :post, ["lease survives impostor policy"], cap: lease.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    assert_authority_reason!(log, bad.id, :unauthorized_beacon)
    assert_authority_honored!(log, post.id)
    false = Authority.expired?(log, lease.id)

    {sim, _} =
      Sim.append(sim, "clerk", :authority, {:genesis, root_delegation, %{__beacon__: policy}})

    sim = Sim.sync_all(sim)
    {sim, good} = Sim.beacon(sim, "outsider", 4, witnesses: ["outsider"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    assert_authority_honored!(log, good.id)
    true = Authority.expired?(log, lease.id)

    capability_scenario_with_canonical_ops("township_beacon_witnessed_unbound_root", sim, log, %{
      "case" => "witnessed_unbound_root",
      "impostorBeaconOperationId" => bad.id,
      "beaconOperationId" => good.id,
      "honoredOperationId" => post.id
    })
  end

  defp township_beacon_witnessed_large_policy_integer do
    {sim, _} = beacon_sim("large-policy-integer")
    root = Sim.identity(sim, "clerk")
    delegation = Delegation.genesis(root, sim.replica, ops: [:post], roles: [:clerk])

    policy = %{
      mode: :witnessed,
      version: 1,
      witnesses: Enum.map(["w0", "w1"], &Sim.identity(sim, &1).pub),
      threshold: 2,
      max_epoch_step: 10
    }

    {sim, invalid_ids} =
      Enum.reduce([:version, :threshold, :max_epoch_step], {sim, []}, fn field, {acc, ids} ->
        {acc, genesis} =
          Sim.append(
            acc,
            "clerk",
            :authority,
            {:genesis, delegation, %{__beacon__: Map.put(policy, field, 9_007_199_254_740_992)}}
          )

        acc = Sim.sync_all(acc)
        {acc, beacon} = Sim.beacon(acc, "w0", length(ids), witnesses: ["w0", "w1"])
        acc = Sim.sync_all(acc)
        log = Sim.log(acc, "clerk")
        assert_authority_honored!(log, genesis.id)
        assert_authority_honored!(log, beacon.id)
        {acc, ids ++ [genesis.id]}
      end)

    log = Sim.log(sim, "clerk")

    capability_scenario_with_canonical_ops(
      "township_beacon_witnessed_large_policy_integer",
      sim,
      log,
      %{
        "case" => "witnessed_large_policy_integer",
        "invalidPolicyOperationIds" => invalid_ids
      }
    )
  end

  defp township_beacon_witnessed_policy_metadata do
    {sim, initial} = beacon_sim("policy-metadata")
    {:genesis, delegation, policies} = initial.body
    wide = 9_007_199_254_740_992

    invalid = [
      Map.put(policies.__beacon__, :extra, wide),
      policies.__beacon__ |> Map.delete(:mode) |> Map.put(:version, wide),
      Map.put(policies.__beacon__, :extra, [%{nested: wide}]),
      wide
    ]

    clerk_policy = %{successor: Sim.identity(sim, "resident").pub, dormant_ticks: 0}

    {sim, ids} =
      Enum.reduce(invalid, {sim, []}, fn policy, {acc, ids} ->
        {acc, genesis} =
          Sim.append(
            acc,
            "clerk",
            :authority,
            {:genesis, delegation, %{__beacon__: policy, clerk: clerk_policy}}
          )

        acc = Sim.sync_all(acc)
        {acc, beacon} = Sim.beacon(acc, "w0", length(ids), witnesses: ["w0", "w1"])
        acc = Sim.sync_all(acc)
        assert_authority_honored!(Sim.log(acc, "clerk"), genesis.id)
        assert_authority_honored!(Sim.log(acc, "clerk"), beacon.id)
        {acc, ids ++ [genesis.id]}
      end)

    {sim, succeeded} = Sim.succeed(sim, "resident", :clerk, at_tick: 0, ops: [:set_title])
    sim = Sim.sync_all(sim)
    {sim, title} = Sim.command(sim, "resident", :set_title, ["Other policy survives"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    assert_authority_honored!(log, succeeded.id)
    assert_authority_honored!(log, title.id)

    capability_scenario_with_canonical_ops(
      "township_beacon_witnessed_policy_metadata",
      sim,
      log,
      %{
        "case" => "witnessed_policy_metadata",
        "invalidPolicyOperationIds" => ids,
        "honoredOperationId" => succeeded.id
      }
    )
  end

  defp township_beacon_witnessed_certificate_metadata do
    {sim, _} = beacon_sim("certificate-metadata")
    wide = 9_007_199_254_740_992
    witnesses = Enum.map(["w0", "w1"], &Sim.identity(sim, &1))

    mutations = [
      fn cert -> put_in(cert, [:claim, :version], wide) end,
      fn cert -> Map.put(cert, :extra, [%{nested: wide}]) end,
      fn _cert -> %{signatures: [wide]} end,
      fn _cert -> wide end
    ]

    {sim, ids} =
      Enum.reduce(mutations, {sim, []}, fn mutate, {acc, ids} ->
        claim =
          Lattice.Authority.BeaconCertificate.claim(
            acc.replica,
            0,
            Sim.identity(acc, "w0").pub,
            Log.frontier(Sim.log(acc, "w0"))
          )

        certificate = Lattice.Authority.BeaconCertificate.new(claim, witnesses)
        {acc, rejected} = Sim.beacon(acc, "w0", 0, certificate: mutate.(certificate))
        acc = Sim.sync_all(acc)
        assert_authority_reason!(Sim.log(acc, "clerk"), rejected.id, :unauthorized_beacon)
        {acc, ids ++ [rejected.id]}
      end)

    {sim, good} = Sim.beacon(sim, "w0", 0, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    assert_authority_honored!(log, good.id)

    capability_scenario_with_canonical_ops(
      "township_beacon_witnessed_certificate_metadata",
      sim,
      log,
      %{
        "case" => "witnessed_certificate_metadata",
        "invalidCertificateOperationIds" => ids,
        "beaconOperationId" => good.id
      }
    )
  end

  # Row 206: pin the portable-integer horizon at the metadata positions. A decimal string
  # up to 2^64-1 is admitted by the wire and is simply an invalid value to the consumers.
  defp township_beacon_witnessed_high_integer_metadata do
    {sim, initial} = beacon_sim("high-integer-metadata")
    {:genesis, delegation, policies} = initial.body
    high = [9_007_199_254_740_993, 18_446_744_073_709_551_615]
    witnesses = Enum.map(["w0", "w1"], &Sim.identity(sim, &1))

    {sim, policy_ids} =
      for v <- high,
          field <- [:version, :threshold, :max_epoch_step, :extra],
          reduce: {sim, []} do
        {acc, ids} ->
          {acc, genesis} =
            Sim.append(
              acc,
              "clerk",
              :authority,
              {:genesis, delegation, %{__beacon__: Map.put(policies.__beacon__, field, v)}}
            )

          acc = Sim.sync_all(acc)
          {acc, beacon} = Sim.beacon(acc, "w0", length(ids) + 1, witnesses: ["w0", "w1"])
          acc = Sim.sync_all(acc)
          log = Sim.log(acc, "clerk")
          assert_authority_honored!(log, genesis.id)
          assert_authority_honored!(log, beacon.id)
          {acc, ids ++ [genesis.id]}
      end

    mutations = [
      fn cert, v -> put_in(cert, [:claim, :version], v) end,
      fn cert, v -> Map.put(cert, :extra, v) end,
      fn cert, v -> put_in(cert, [:claim, :extra], v) end,
      fn cert, v ->
        update_in(cert, [:signatures], fn [first | rest] -> [Map.put(first, :extra, v) | rest] end)
      end
    ]

    {sim, cert_ids} =
      for v <- high, mutate <- mutations, reduce: {sim, []} do
        {acc, ids} ->
          claim =
            Lattice.Authority.BeaconCertificate.claim(
              acc.replica,
              0,
              Sim.identity(acc, "w0").pub,
              Log.frontier(Sim.log(acc, "w0"))
            )

          certificate = Lattice.Authority.BeaconCertificate.new(claim, witnesses)
          {acc, rejected} = Sim.beacon(acc, "w0", 0, certificate: mutate.(certificate, v))
          acc = Sim.sync_all(acc)
          assert_authority_reason!(Sim.log(acc, "clerk"), rejected.id, :unauthorized_beacon)
          {acc, ids ++ [rejected.id]}
      end

    # Epochs 1..8 were consumed by the policy rows; the control is the next epoch.
    {sim, good} = Sim.beacon(sim, "w0", 9, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    assert_authority_honored!(log, good.id)

    genesis_frame = carrier_frame_by_id(log, hd(policy_ids))
    beacon_frame = carrier_frame_by_id(log, hd(cert_ids))

    positions = [
      {"policy genesis __beacon__.version", genesis_frame,
       fn frame, v -> mutate_frame_body(frame, ["__beacon__", "version"], v) end},
      {"beacon certificate claim.version", beacon_frame,
       fn frame, v -> mutate_frame_body(frame, ["claim", "version"], v) end}
    ]

    wire_cases =
      for {position, frame, mutate} <- positions, {value, decode, label} <- int_wire_inputs() do
        wire_case("#{position} #{label}", position, decode, nil, [mutate.(frame, value)])
      end

    capability_scenario_with_canonical_ops(
      "township_beacon_witnessed_high_integer_metadata",
      sim,
      log,
      %{
        "case" => "witnessed_high_integer_metadata",
        "invalidPolicyOperationIds" => policy_ids,
        "rejectedCertificateOperationIds" => cert_ids,
        "honoredOperationId" => good.id,
        "wireCases" => wire_cases
      }
    )
  end

  defp int_wire_inputs do
    [
      {["int", 9_007_199_254_740_991], "admit", "control 2^53-1 number"},
      {["int", "18446744073709551615"], "admit", "string 2^64-1"},
      {["int", "18446744073709551616"], "malformed_op", "string 2^64"},
      {["int", 9_007_199_254_740_992], "malformed_op", "number 2^53"}
    ]
  end

  defp carrier_frame_by_id(%Log{} = log, id) do
    log |> carrier_ops() |> Enum.find(&(&1["id"] == id))
  end

  # Replace the integer under a nested map key path inside a tuple body's map term.
  defp mutate_frame_body(frame, path, value) do
    ["tuple", elems] = frame["body"]

    elems =
      Enum.map(elems, fn
        ["map", pairs] -> ["map", put_term_path(pairs, path, value)]
        other -> other
      end)

    Map.put(frame, "body", ["tuple", elems])
  end

  defp put_term_path(pairs, [key], value) do
    Enum.map(pairs, fn
      [["atom", ^key], _old] -> [["atom", key], value]
      other -> other
    end)
  end

  defp put_term_path(pairs, [key | rest], value) do
    Enum.map(pairs, fn
      [["atom", ^key], ["map", inner]] ->
        [["atom", key], ["map", put_term_path(inner, rest, value)]]

      other ->
        other
    end)
  end

  defp wire_case(name, position, decode, direct_ingest, frames) do
    case {decode, CarrierWire.decode_ops(frames)} do
      {"admit", {:ok, _}} -> :ok
      {"malformed_op", {:error, :malformed_op}} -> :ok
      other -> raise "wire case #{name} disagrees with BEAM: #{inspect(other)}"
    end

    base = %{"name" => name, "position" => position, "decode" => decode, "frames" => frames}
    if direct_ingest, do: Map.put(base, "directIngest", direct_ingest), else: base
  end

  # Row 209: a malformed atom term refuses the whole batch on the BEAM.
  defp township_wire_malformed_atom_refusal do
    sim =
      Sim.new(Matter, "replica:matter:wire-malformed-atom", ["clerk", "resident"],
        seed: "township:wire-malformed-atom"
      )

    {sim, _} = Sim.create_replica(sim, "clerk")
    {sim, grant} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    sim = Sim.sync_all(sim)
    {sim, post1} = Sim.command(sim, "resident", :post, ["first"], cap: grant.id)
    {sim, post2} = Sim.command(sim, "resident", :post, ["second"], cap: grant.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    good1 = CarrierWire.encode_op(post1)
    good2 = CarrierWire.encode_op(post2)
    cap_good = good2["cap"]

    bad = fn body, cap -> good1 |> Map.put("body", body) |> Map.put("cap", cap) end

    value_cases =
      for {label, v} <- [{"5", 5}, {"null", nil}, {"[x]", ["x"]}, {"{}", %{}}],
          {position, body, cap} <- [
            {"body command name", ["tuple", [["atom", v], ["list", []]]], cap_good},
            {"body argument", ["tuple", [["atom", "post"], ["list", [["atom", v]]]]], cap_good},
            {"cap", good1["body"], ["atom", v]}
          ] do
        wire_case("#{position} atom #{label}", position, "malformed_op", "refuse", [
          bad.(body, cap),
          good2
        ])
      end

    arity_cases =
      for {position, cap} <- [
            {"cap atom arity 1", ["atom"]},
            {"cap atom arity 3", ["atom", "post", "x"]}
          ] do
        wire_case(position, position, "malformed_op", "refuse", [
          bad.(good1["body"], cap),
          good2
        ])
      end

    ordering =
      wire_case("cap atom 5 after good op", "cap", "malformed_op", "refuse", [
        good2,
        bad.(good1["body"], ["atom", 5])
      ])

    control = wire_case("control good frames", "control", "admit", "admit", [good1, good2])

    capability_scenario_with_canonical_ops(
      "township_wire_malformed_atom_refusal",
      sim,
      log,
      %{
        "case" => "wire_malformed_atom_refusal",
        "honoredOperationId" => post2.id,
        "wireCases" => value_cases ++ arity_cases ++ [ordering, control]
      }
    )
  end

  # Row 214: a delegation crosses the wire only in the shape TypeScript admits, and every
  # base64 field of an op frame is canonical. Each defect refuses the whole batch.
  defp township_wire_delegation_shape_refusal do
    sim =
      Sim.new(Matter, "replica:matter:wire-delegation-shape", ["clerk", "resident"],
        seed: "township:wire-delegation-shape"
      )

    {sim, _} = Sim.create_replica(sim, "clerk")
    {sim, grant} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    {sim, post} = Sim.command(sim, "resident", :post, ["on"], cap: grant.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    assert_authority_honored!(log, post.id)

    grant_frame =
      log |> Log.topo_ops() |> Enum.find(&match?({:grant, _}, &1.body)) |> carrier_frame()

    good = carrier_frame(post)
    ["tuple", [grant_tag, ["delegation", d]]] = grant_frame["body"]
    with_d = fn d -> Map.put(grant_frame, "body", ["tuple", [grant_tag, ["delegation", d]]]) end
    ["tuple", [post_tag, ["list", [["bin", text]]]]] = good["body"]
    noncanonical_bin = ["tuple", [post_tag, ["list", [["bin", noncanonical_base64(text)]]]]]

    refusals =
      [
        {"delegation expires_epoch null", with_d.(Map.put(d, "expires_epoch", nil))},
        {"delegation expires_epoch -1", with_d.(Map.put(d, "expires_epoch", -1))},
        {"delegation expires_epoch text", with_d.(Map.put(d, "expires_epoch", "3"))},
        {"delegation expires_epoch 2^53",
         with_d.(Map.put(d, "expires_epoch", 9_007_199_254_740_992))},
        {"delegation parent_id omitted", with_d.(Map.delete(d, "parent_id"))},
        {"delegation parent_id integer", with_d.(Map.put(d, "parent_id", 5))}
      ] ++
        for key <- ["issuer", "audience", "sig"] do
          {"delegation #{key} non-canonical base64",
           with_d.(Map.update!(d, key, &noncanonical_base64/1))}
        end ++
        for key <- ["author", "sig"] do
          {"op #{key} non-canonical base64", Map.update!(good, key, &noncanonical_base64/1)}
        end ++
        [{"bin term non-canonical base64", Map.put(good, "body", noncanonical_bin)}]

    cases =
      for {position, frame} <- refusals do
        wire_case(position, position, "malformed_op", nil, [frame, good])
      end

    controls = [
      wire_case("grant as authored", "control", "admit", nil, [grant_frame, good]),
      wire_case("delegation without a lease", "control", "admit", nil, [
        with_d.(Map.delete(d, "expires_epoch"))
      ])
    ]

    capability_scenario_with_canonical_ops("township_wire_delegation_shape_refusal", sim, log, %{
      "case" => "wire_delegation_shape_refusal",
      "honoredOperationId" => post.id,
      "wireCases" => cases ++ controls
    })
  end

  # Row 213: a term outside the grammar refuses the whole batch on the BEAM, on the strict
  # reader and on direct ingest alike.
  defp township_wire_malformed_term_refusal do
    {sim, log, post, _, good} = wire_posted_sim("wire-malformed-term")

    ["tuple", [_, ["delegation", d]]] =
      log
      |> Log.topo_ops()
      |> Enum.find(&match?({:grant, _}, &1.body))
      |> carrier_frame()
      |> Map.fetch!("body")

    positions = [
      {"body argument", &Map.put(good, "body", ["tuple", [["atom", "post"], ["list", [&1]]]])},
      {"cap", &Map.put(good, "cap", &1)}
    ]

    text = ["bin", Base.encode64("x")]

    terms =
      [
        {"nil extra element", ["nil", 1]},
        {"bool extra element", ["bool", true, 1]},
        {"int extra element", ["int", 1, 1]},
        {"bin extra element", text ++ [1]},
        {"list extra element", ["list", [], 1]},
        {"tuple extra element", ["tuple", [], 1]},
        {"map extra element", ["map", [], 1]},
        {"mapset extra element", ["mapset", [], 1]},
        {"delegation extra element", ["delegation", d, 1]},
        {"delegation ops missing", ["delegation", Map.delete(d, "ops")]},
        {"delegation roles missing", ["delegation", Map.delete(d, "roles")]},
        {"delegation live missing", ["delegation", Map.delete(d, "live")]},
        {"delegation live text", ["delegation", Map.put(d, "live", "true")]},
        {"delegation parent_id missing", ["delegation", Map.delete(d, "parent_id")]},
        {"unknown tag", ["zzz", 1]},
        {"empty term", []},
        {"bin not base64", ["bin", "%%%"]},
        {"int negative", ["int", -1]},
        {"int leading zero", ["int", "09007199254740992"]}
      ]

    refusals =
      for {position, frame} <- positions, {label, term} <- terms do
        wire_case("#{position} #{label}", position, "malformed_op", "refuse", [
          frame.(term),
          good
        ])
      end

    ordering =
      wire_case("unknown tag after good op", "cap", "malformed_op", "refuse", [
        good,
        Map.put(good, "cap", ["zzz", 1])
      ])

    controls =
      for {name, frame} <- [
            {"good frame", good},
            {"cap bare atom", Map.put(good, "cap", ["atom", "post"])},
            {"argument bare atom",
             Map.put(good, "body", ["tuple", [["atom", "post"], ["list", [["atom", "post"]]]]])},
            {"delegation unknown key",
             Map.put(good, "cap", ["delegation", Map.put(d, "extra", 1)])}
          ] do
        wire_case(name, "control", "admit", "admit", [frame, good])
      end

    capability_scenario_with_canonical_ops("township_wire_malformed_term_refusal", sim, log, %{
      "case" => "wire_malformed_term_refusal",
      "honoredOperationId" => post.id,
      "wireCases" => refusals ++ [ordering] ++ controls
    })
  end

  # The same bytes under a non-canonical spelling: flip the lowest bit of the last data
  # character before the padding, which only touches unused bits. Every value here is padded.
  defp noncanonical_base64(b64) do
    trimmed = String.trim_trailing(b64, "=")
    padding = binary_part(b64, byte_size(trimmed), byte_size(b64) - byte_size(trimmed))
    {stem, <<last>>} = String.split_at(trimmed, -1)
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    {index, 1} = :binary.match(alphabet, <<last>>)
    result = stem <> binary_part(alphabet, Bitwise.bxor(index, 1), 1) <> padding
    true = padding != "" and Base.decode64!(result) == Base.decode64!(b64)
    result
  end

  defp wire_posted_sim(replica_suffix) do
    sim =
      Sim.new(Matter, "replica:matter:#{replica_suffix}", ["clerk", "resident"],
        seed: "township:#{replica_suffix}"
      )

    {sim, _} = Sim.create_replica(sim, "clerk")
    {sim, grant} = Sim.grant(sim, "clerk", "resident", ops: [:post])
    sim = Sim.sync_all(sim)
    {sim, post1} = Sim.command(sim, "resident", :post, ["first"], cap: grant.id)
    {sim, post2} = Sim.command(sim, "resident", :post, ["second"], cap: grant.id)
    sim = Sim.sync_all(sim)

    {sim, Sim.log(sim, "clerk"), post2, CarrierWire.encode_op(post1),
     CarrierWire.encode_op(post2)}
  end

  # Row 211: a non-canonical decimal integer string refuses the batch on the BEAM. Canonical
  # values above 2^53-1 are covered by `township_wire_high_integer_positions` (row 769).
  defp township_wire_noncanonical_integer_refusal do
    {sim, log, post2, good1, good2} = wire_posted_sim("wire-noncanonical-integer")
    arg = fn term -> ["tuple", [["atom", "post"], ["list", [term]]]] end
    bad = fn term -> Map.put(good1, "body", arg.(term)) end

    refused =
      for s <- ["007", "+1", "-0", "00", "-1", "01"],
          {order, frames} <- [
            {"bad first", [bad.(["int", s]), good2]},
            {"bad last", [good2, bad.(["int", s])]}
          ] do
        wire_case(
          "body argument int #{inspect(s)} #{order}",
          "body argument",
          "malformed_op",
          nil,
          frames
        )
      end

    controls =
      for {label, term} <- [
            {"string 0", ["int", "0"]},
            {"string 2^53-1", ["int", "9007199254740991"]},
            {"number 5", ["int", 5]}
          ] do
        wire_case("control #{label}", "control", "admit", nil, [bad.(term), good2])
      end

    capability_scenario_with_canonical_ops(
      "township_wire_noncanonical_integer_refusal",
      sim,
      log,
      %{
        "case" => "wire_noncanonical_integer_refusal",
        "honoredOperationId" => post2.id,
        "wireCases" => refused ++ controls
      }
    )
  end

  # Row 215: container nesting beyond 64 refuses the batch; body and cap are budgeted separately.
  defp township_wire_depth_refusal do
    {sim, log, post2, good1, good2} = wire_posted_sim("wire-depth")

    nest = fn
      0, leaf, _kind, _self -> leaf
      n, leaf, kind, self -> wrap_depth(kind, self.(n - 1, leaf, kind, self))
    end

    chain = fn n, kind -> nest.(n, ["nil"], kind, nest) end
    body = fn k, kind -> ["tuple", [["atom", "post"], ["list", [chain.(k, kind)]]]] end
    in_body = fn k, kind -> Map.put(good1, "body", body.(k, kind)) end
    in_cap = fn n, kind -> Map.put(good1, "cap", chain.(n, kind)) end

    refused =
      for kind <- [:list, :tuple, :map_value],
          {order, frames} <- [
            {"bad first", [in_body.(63, kind), good2]},
            {"bad last", [good2, in_body.(63, kind)]}
          ] do
        wire_case("body depth 65 #{kind} #{order}", "body argument", "malformed_op", nil, frames)
      end

    cap_refused =
      for kind <- [:list, :map_value] do
        wire_case("cap depth 65 #{kind}", "cap", "malformed_op", nil, [in_cap.(65, kind), good2])
      end

    controls =
      for kind <- [:list, :map_value] do
        [
          wire_case("control body depth 64 #{kind}", "control", "admit", nil, [
            in_body.(62, kind),
            good2
          ]),
          wire_case("control cap depth 64 #{kind}", "control", "admit", nil, [
            in_cap.(64, kind),
            good2
          ])
        ]
      end
      |> List.flatten()

    # The genesis body is split by hand on the TS side; pin its policy-value arithmetic here.
    genesis =
      log
      |> Lattice.Log.topo_ops()
      |> Enum.find(&(&1.kind == :authority and &1.deps == []))
      |> CarrierWire.encode_op()

    ["tuple", [genesis_head, genesis_deleg, _policies]] = genesis["body"]

    in_policy = fn k, kind ->
      ["tuple", [genesis_head, genesis_deleg, ["map", [[["atom", "post"], chain.(k, kind)]]]]]
    end

    genesis_with = fn k, kind -> Map.put(genesis, "body", in_policy.(k, kind)) end

    genesis_refused =
      for kind <- [:list, :tuple, :map_value] do
        wire_case(
          "genesis policy value depth 65 #{kind}",
          "genesis body",
          "malformed_op",
          nil,
          [genesis_with.(63, kind), good2]
        )
      end

    genesis_controls =
      for kind <- [:list, :tuple, :map_value] do
        wire_case("control genesis policy value depth 64 #{kind}", "control", "admit", nil, [
          genesis_with.(62, kind),
          good2
        ])
      end

    mapset_cases =
      for {label, term, decode} <- [
            {"mapset body depth 64", ["mapset", [chain.(61, :list)]], "admit"},
            {"mapset body depth 65", ["mapset", [chain.(62, :list)]], "malformed_op"},
            {"map key body depth 64", ["map", [[chain.(61, :list), ["nil"]]]], "admit"},
            {"map key body depth 65", ["map", [[chain.(62, :list), ["nil"]]]], "malformed_op"}
          ] do
        frame = Map.put(good1, "body", ["tuple", [["atom", "post"], ["list", [term]]]])
        wire_case(label, "body argument", decode, nil, [frame, good2])
      end

    capability_scenario_with_canonical_ops(
      "township_wire_depth_refusal",
      sim,
      log,
      %{
        "case" => "wire_depth_refusal",
        "honoredOperationId" => post2.id,
        "wireCases" =>
          refused ++
            cap_refused ++ controls ++ genesis_refused ++ genesis_controls ++ mapset_cases
      }
    )
  end

  # Row 769: ticks and `dormant_ticks` cover the whole uint64 range. Every sum here is off by
  # one from a value that a double cannot tell apart, so a rounded comparison gives another verdict.
  @high_dormant_ticks 9_007_199_254_740_993
  @high_heartbeat_tick 9_007_199_254_740_995

  defp township_wire_high_ticks do
    sim =
      Sim.new(Matter, "replica:matter:wire-high-ticks", ["clerk", "resident", "neighbor"],
        seed: "township:wire-high-ticks"
      )

    ops = [:close_matter, :reopen_matter]
    earliest = @high_heartbeat_tick + @high_dormant_ticks
    max = Canonical.max_integer()

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: @high_dormant_ticks}}
      )

    {sim, _} = Sim.heartbeat(sim, "clerk", :clerk, @high_heartbeat_tick)
    sim = Sim.sync_all(sim)
    {sim, early} = Sim.succeed(sim, "resident", :clerk, at_tick: earliest - 1, ops: ops)
    {sim, honored} = Sim.succeed(sim, "resident", :clerk, at_tick: earliest, ops: ops)
    sim = Sim.sync_all(sim)
    {sim, _back} = Sim.transfer(sim, "resident", "clerk", :clerk, at_tick: max, ops: ops)
    sim = Sim.sync_all(sim)
    # The next claim would need a tick past the uint64 range.
    {sim, unreachable} = Sim.succeed(sim, "resident", :clerk, at_tick: max, ops: ops)
    sim = Sim.sync_all(sim)
    {sim, closed} = Sim.command(sim, "clerk", :close_matter, [])
    sim = Sim.sync_all(sim)

    log = Sim.log(sim, "clerk")
    assert_authority_honored!(log, honored.id)
    assert_authority_reason!(log, early.id, :premature_succession)
    assert_authority_reason!(log, unreachable.id, :premature_succession)

    judged_scenario("township_wire_high_ticks", sim, log, %{
      "case" => "wire_high_ticks",
      "honoredOperationId" => closed.id
    })
  end

  defp township_wire_high_dormant_ticks do
    sim =
      Sim.new(Matter, "replica:matter:wire-high-dormant", ["clerk", "resident"],
        seed: "township:wire-high-dormant"
      )

    ops = [:close_matter, :reopen_matter]
    max = Canonical.max_integer()

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: max}}
      )

    sim = Sim.sync_all(sim)
    {sim, early} = Sim.succeed(sim, "resident", :clerk, at_tick: max - 1, ops: ops)
    {sim, honored} = Sim.succeed(sim, "resident", :clerk, at_tick: max, ops: ops)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    assert_authority_reason!(log, early.id, :premature_succession)
    assert_authority_honored!(log, honored.id)

    judged_scenario("township_wire_high_dormant_ticks", sim, log, %{
      "case" => "wire_high_dormant_ticks",
      "honoredOperationId" => honored.id
    })
  end

  # Rows 212, 609 and 769: a uint64 above 2^53-1 at any position a signed op can carry it is
  # judged on its own op. No position refuses the history. A built-in command that takes the
  # value as an argument is absent: admission refuses a new one (D-1004).
  defp township_wire_high_integer_positions do
    {sim, _log, _post2, _good1, _good2} = wire_posted_sim("wire-high-positions")
    clerk = Sim.identity(sim, "clerk")
    replica = Sim.replica(sim)

    {:genesis, root, _policies} =
      sim |> Sim.log("clerk") |> Log.topo_ops() |> hd() |> Map.fetch!(:body)

    lateral =
      Delegation.new(clerk, replica, clerk.pub,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: root.id
      )

    bodies =
      for high <- [@high_dormant_ticks, Canonical.max_integer()],
          {name, kind, body, cap} <- [
            {"command extra tuple element", :command, {:post, ["x"], high}, root.id},
            {"command integer argument", :command, {:post, high}, root.id},
            {"command tuple argument", :command, {:post, {high}}, root.id},
            {"command map argument", :command, {:post, %{"k" => high}}, root.id},
            {"command one-element tuple", :command, {high}, root.id},
            {"command list body", :command, [:post, [high]], root.id},
            {"command map body", :command, %{post: [high]}, root.id},
            {"command mapset body", :command, MapSet.new([high]), root.id},
            {"command integer body", :command, high, root.id},
            {"command integer name", :command, {high, ["x"]}, root.id},
            {"command nil name", :command, {nil, [high]}, root.id},
            {"command binary name", :command, {"post", [high]}, root.id},
            {"command unknown name", :command, {:genesis, [high]}, root.id},
            {"command arity", :command, {:post, [high, 1]}, root.id},
            {"command integer cap", :command, {:post, ["x"]}, high},
            {"command list cap", :command, {:post, ["x"]}, [high]},
            {"revoke integer id", :authority, {:revoke, high}, nil},
            {"heartbeat integer role", :authority, {:heartbeat, high, 1}, nil},
            {"heartbeat undeclared role", :authority, {:heartbeat, :moderator, high}, nil},
            {"heartbeat cap", :authority, {:heartbeat, :clerk, 1}, high},
            {"heartbeat extra element", :authority, {:heartbeat, :clerk, 1, high}, nil},
            {"transfer integer role", :authority, {:transfer, high, lateral, 1}, nil},
            {"succeed tuple proof", :authority, {:succeed, :clerk, lateral, {high}}, nil},
            {"grant integer", :authority, {:grant, high}, nil},
            {"transfer integer delegation", :authority, {:transfer, :clerk, high, 1}, nil},
            {"succeed integer delegation", :authority, {:succeed, :clerk, high, high}, nil},
            {"genesis integer delegation", :authority, {:genesis, high, %{}}, nil},
            {"genesis policy value", :authority, {:genesis, root, %{clerk: high}}, nil},
            {"genesis policy key", :authority, {:genesis, root, %{high => 1}}, nil},
            {"genesis policies integer", :authority, {:genesis, root, high}, nil},
            {"authority integer", :authority, high, nil},
            {"authority integer head", :authority, {high, 1}, nil},
            {"beacon body epoch", :authority, {:beacon, high, %{}}, nil},
            {"beacon claim epoch", :authority, {:beacon, 1, %{claim: %{epoch: high}}}, nil},
            {"beacon claim integer", :authority, {:beacon, 1, %{claim: high}}, nil},
            {"tombstone", :tombstone, {:tombstone, high}, nil},
            {"tombstone cap", :tombstone, {:tombstone, "x"}, high},
            {"inbox", :inbox, {:request, high}, nil}
          ] do
        {"#{name} #{high}", kind, body, cap}
      end

    {sim, named} =
      Enum.reduce(bodies, {sim, []}, fn {name, kind, body, cap}, {acc, named} ->
        {acc, op} = Sim.append(acc, "clerk", kind, body, cap: cap)
        {acc, [%{"name" => name, "operationId" => op.id} | named]}
      end)

    sim = Sim.sync_all(sim)
    {sim, last} = Sim.command(sim, "resident", :post, ["after every one of them"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    assert_authority_honored!(log, last.id)

    unless "after every one of them" in Lattice.state(Matter, log).posts do
      raise "expected the later post to be honored"
    end

    judged_scenario("township_wire_high_integer_positions", sim, log, %{
      "case" => "wire_high_integer_positions",
      "honoredOperationId" => last.id,
      "positions" => Enum.reverse(named)
    })
  end

  # Row 769: a recovery claim and a recovery policy keep their own reasons for a high integer.
  defp township_wire_high_recovery_claims do
    {sim, _root, _policies, claim, signers} = high_recovery_sim("claims")
    max = Canonical.max_integer()

    {sim, ids} =
      Enum.reduce(
        [
          {:unsupported_recovery_version,
           SuccessionCertificate.new(%{claim | version: max}, signers)},
          {:malformed_recovery_certificate,
           %{SuccessionCertificate.new(claim, signers) | signatures: [max]}},
          {:malformed_recovery_certificate, %{claim: max, signatures: []}}
        ],
        {sim, []},
        fn {reason, certificate}, {acc, ids} ->
          {acc, op} = Sim.succeed(acc, "resident", :clerk, certificate: certificate)
          {acc, [{op.id, reason} | ids]}
        end
      )

    {sim, honored} =
      Sim.succeed(sim, "resident", :clerk, certificate: SuccessionCertificate.new(claim, signers))

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")
    for {id, reason} <- ids, do: assert_authority_reason!(log, id, reason)
    assert_authority_honored!(log, honored.id)

    judged_scenario("township_wire_high_recovery_claims", sim, log, %{
      "case" => "wire_high_recovery_claims",
      "honoredOperationId" => honored.id
    })
  end

  defp township_wire_high_recovery_policies do
    {sim, root, policies, claim, signers} = high_recovery_sim("policies")
    max = Canonical.max_integer()

    # The last valid genesis decides the policy, so the claims are judged under the threshold.
    sim =
      Enum.reduce([:version, :threshold], sim, fn field, acc ->
        policy = put_in(policies, [:clerk, :recovery, field], max)
        {acc, _op} = Sim.append(acc, "clerk", :authority, {:genesis, root, policy})
        acc
      end)

    sim = Sim.sync_all(sim)
    certificate = SuccessionCertificate.new(claim, signers)
    {sim, witnessed} = Sim.succeed(sim, "resident", :clerk, certificate: certificate)
    {sim, dormant} = Sim.succeed(sim, "resident", :clerk, at_tick: max)
    sim = Sim.sync_all(sim)
    {sim, last} = Sim.command(sim, "clerk", :close_matter, [])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    for op <- [witnessed, dormant],
        do: assert_authority_reason!(log, op.id, :invalid_recovery_policy)

    assert_authority_honored!(log, last.id)

    judged_scenario("township_wire_high_recovery_policies", sim, log, %{
      "case" => "wire_high_recovery_policies",
      "honoredOperationId" => last.id
    })
  end

  defp high_recovery_sim(suffix) do
    sim =
      Sim.new(
        Matter,
        "replica:matter:wire-high-recovery-#{suffix}",
        ["clerk", "resident", "w0", "w1"],
        seed: "township:wire-high-recovery-#{suffix}"
      )

    witnesses = ["w0", "w1"]
    recovery = %{mode: :witnessed, version: 1, witnesses: witnesses, threshold: 2}

    {sim, genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", recovery: recovery}}
      )

    {:genesis, root, policies} = genesis.body

    {:ok, claim} =
      SuccessionCertificate.claim(
        Sim.replica(sim),
        :clerk,
        Sim.identity(sim, "clerk").pub,
        genesis.id,
        Sim.identity(sim, "resident").pub,
        policies.clerk.recovery
      )

    {Sim.sync_all(sim), root, policies, claim, Enum.map(witnesses, &Sim.identity(sim, &1))}
  end

  # Row 769: a chain is judged from its root down, whatever its length. The widened, the
  # orphaned and the self-rooted link each decide the reason of everything below them.
  @chain_links 48

  defp township_delegation_chain do
    sim =
      Sim.new(Matter, "replica:matter:delegation-chain", ["clerk", "resident"],
        seed: "township:delegation-chain"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    sim = Sim.sync_all(sim)

    {:genesis, root, _policies} =
      sim |> Sim.log("clerk") |> Log.topo_ops() |> hd() |> Map.fetch!(:body)

    {sim, links} = extend_chain(sim, root, @chain_links, [:post])
    tip = List.last(links)
    middle = Enum.at(links, div(@chain_links, 2) - 1)
    orphan = %{root | id: String.duplicate("A", 43)}

    {sim, [widened | _] = below_widened} = extend_chain(sim, middle, 3, [:post, :admit])
    {sim, [_missing | _] = below_missing} = extend_chain(sim, orphan, 3, [:post])
    clerk = Sim.identity(sim, "clerk")

    unrooted = Delegation.genesis(clerk, Sim.replica(sim), ops: [:post], roles: [])
    {sim, _op} = Sim.append(sim, "clerk", :authority, {:grant, unrooted})
    {sim, below_unrooted} = extend_chain(sim, unrooted, 2, [:post])

    foreign = Delegation.genesis(clerk, "replica:matter:elsewhere", ops: [:post], roles: [])
    {sim, _op} = Sim.append(sim, "clerk", :authority, {:grant, foreign})
    {sim, below_foreign} = extend_chain(sim, foreign, 2, [:post])
    sim = Sim.sync_all(sim)

    {sim, cited} =
      Enum.reduce(
        [tip, middle, widened] ++
          Enum.map([below_widened, below_missing, below_unrooted, below_foreign], &List.last/1),
        {sim, []},
        fn delegation, {acc, cited} ->
          realm = if delegation.audience == clerk.pub, do: "clerk", else: "resident"

          {acc, op} =
            Sim.append(acc, realm, :command, {:post, ["cites #{length(cited)}"]},
              cap: delegation.id
            )

          {Sim.sync_all(acc), [op.id | cited]}
        end
      )

    log = Sim.log(sim, "clerk")
    [tip_post | _] = Enum.reverse(cited)
    assert_authority_honored!(log, tip_post)

    unless "cites 0" in Lattice.state(Matter, log).posts do
      raise "expected a command citing the last link to be honored"
    end

    judged_scenario("township_delegation_chain", sim, log, %{
      "case" => "delegation_chain",
      "honoredOperationId" => tip_post
    })
  end

  # Each link is issued by the audience of the one above it, alternating between two realms.
  defp extend_chain(sim, parent, count, ops) do
    keys = Map.new(["clerk", "resident"], &{Sim.identity(sim, &1).pub, &1})

    Enum.reduce(1..count, {sim, parent, []}, fn _n, {acc, above, links} ->
      issuer = Map.fetch!(keys, above.audience)
      audience = if issuer == "clerk", do: "resident", else: "clerk"

      link =
        Delegation.new(
          Sim.identity(acc, issuer),
          Sim.replica(acc),
          Sim.identity(acc, audience).pub,
          ops: ops,
          parent_id: above.id
        )

      acc = Sim.sync_all(acc)
      {acc, _op} = Sim.append(acc, issuer, :authority, {:grant, link})
      {acc, link, [link | links]}
    end)
    |> then(fn {acc, _tip, links} -> {acc, Enum.reverse(links)} end)
  end

  # Row 214 residual: a JSON number written with a fraction or an exponent is a float to the
  # BEAM, so no integer position takes it. The cases are whole message texts: a parsed value no
  # longer shows how a number was written.
  defp township_wire_number_spelling_refusal do
    {sim, log, post2, good1, good2} = wire_posted_sim("wire-number-spelling")

    grant =
      log |> Log.topo_ops() |> Enum.find(&match?({:grant, _}, &1.body)) |> CarrierWire.encode_op()

    slot = 12_345_678
    ["tuple", [tag, ["delegation", d]]] = grant["body"]
    arg = fn term -> Map.put(good1, "body", ["tuple", [["atom", "post"], ["list", [term]]]]) end

    positions = [
      {"argument", arg.(["int", slot])},
      {"cap", Map.put(good1, "cap", ["int", slot])},
      {"tick", Map.put(good1, "body", ["tuple", [["atom", "heartbeat"], ["int", slot]]])},
      {"lease",
       Map.put(grant, "body", [
         "tuple",
         [tag, ["delegation", Map.put(d, "expires_epoch", slot)]]
       ])}
    ]

    spelled = fn frame, token ->
      text = Jason.encode!(%{"type" => "ops", "ops" => [frame, good2]})
      [before, rest] = String.split(text, Integer.to_string(slot))
      before <> token <> rest
    end

    floats = ["3.0", "3.000", "3e0", "3E0", "3e+0", "30e-1", "0.3e1", "-0.0", "0e5", "3.5"]

    rounded = [
      "2.99999999999999999999",
      "9007199254740993",
      "1e2",
      "1e22",
      "99999999999999999999"
    ]

    refused =
      for {position, frame} <- positions, token <- floats ++ rounded do
        wire_text_case("#{position} #{token}", "malformed_op", spelled.(frame, token))
      end ++
        [
          wire_text_case(
            "version 1.0",
            "malformed_op",
            String.replace(spelled.(arg.(["int", slot]), "3"), ~s("v":1), ~s("v":1.0))
          )
        ]

    digits = &String.duplicate("9", &1)

    # In a field no reader looks at, so only the message parser decides.
    extremes =
      ~w(1e400 -1e400 1E+400 1.5e400 1e308 1.8e308 1.7976931348623157e308 1.7976931348623158e308
         1.7976931348623159e308 1e-400 -1e-400 5e-324 2e-324 2.4703282292062328e-324 0e400 -0e400
         0e-400 1e00000000000000000001 1e+0000000000000000000400 1e-99999999999999999999
         1e99999999999999999999 0e99999999999999999999 1.0 -0 -0.0 01 1. .5 1e) ++
        for(n <- [308, 309, 400, 1023, 1024, 1025], sign <- ["", "-"], do: sign <> digits.(n)) ++
        for(n <- [308, 309, 400], tail <- [".0", ".5", "e0"], do: digits.(n) <> tail) ++
        [
          digits.(400) <> "e-390",
          digits.(2000) <> "e-1990",
          "0." <> String.duplicate("0", 400) <> "1",
          "0." <> String.duplicate("0", 400) <> "1e401",
          "1." <> String.duplicate("0", 2000) <> "1"
        ]

    extreme_number_cases =
      for token <- extremes, type <- ["ops", "other"] do
        text = ~s({"type":"#{type}","ops":[],"ignored":["1e400",#{token}]})

        %{
          "name" => "#{type} #{String.slice(token, 0, 30)} (#{byte_size(token)})",
          "textBase64" => Base.encode64(text),
          "decode" => if(match?({:ok, _}, Jason.decode(text)), do: "read", else: "refuse")
        }
      end

    quoted = arg.(["bin", Base.encode64("3.0")]) |> Map.put("note", ~s(a \\" 3.0 "1e2" \\\\))

    admitted = [
      wire_text_case("argument 3", "admit", spelled.(arg.(["int", slot]), "3")),
      wire_text_case("argument -0", "admit", spelled.(arg.(["int", slot]), "-0")),
      wire_text_case(
        "argument text 2^64-1",
        "admit",
        spelled.(arg.(["int", slot]), ~s("18446744073709551615"))
      ),
      wire_text_case(
        "quoted spellings",
        "admit",
        Jason.encode!(%{"type" => "ops", "ops" => [quoted, good2]})
      ),
      wire_text_case(
        "a member no reader uses",
        "admit",
        spelled.(Map.put(good1, "extra", slot), "3.0")
      )
    ]

    capability_scenario_with_canonical_ops("township_wire_number_spelling_refusal", sim, log, %{
      "case" => "wire_number_spelling_refusal",
      "honoredOperationId" => post2.id,
      "wireTextCases" => refused ++ admitted,
      "extremeNumberCases" => extreme_number_cases
    })
  end

  defp wire_text_case(name, decode, text) do
    with {:ok, %{"ops" => frames}} <- Jason.decode(text) do
      case {decode, CarrierWire.decode_ops(frames)} do
        {"admit", {:ok, _}} -> :ok
        {"malformed_op", {:error, :malformed_op}} -> :ok
        other -> raise "wire text case #{name} disagrees with BEAM: #{inspect(other)}"
      end
    else
      other -> raise "wire text case #{name} is not JSON: #{inspect(other)}"
    end

    %{"name" => name, "decode" => decode, "textBase64" => Base.encode64(text)}
  end

  # Row 807: what both frame readers do with repeated entries and text escapes. The case names
  # are positions; each decision is the BEAM's, checked here.
  defp township_wire_reader_agreement do
    {sim, log, post2, good1, good2} = wire_posted_sim("wire-reader-agreement")

    grant =
      log |> Log.topo_ops() |> Enum.find(&match?({:grant, _}, &1.body)) |> CarrierWire.encode_op()

    cases =
      numbered("entries", reader_entry_cases(good1, good2)) ++
        numbered("text", reader_text_cases(grant, good1, good2))

    capability_scenario_with_canonical_ops("township_wire_reader_agreement", sim, log, %{
      "case" => "wire_reader_agreement",
      "honoredOperationId" => post2.id,
      "readerTextCases" => cases
    })
  end

  defp reader_entry_cases(good1, good2) do
    post = ["atom", "post"]
    title = ["atom", "title"]
    one = ["int", 1]
    one_text = ["int", "1"]
    two = ["int", 2]

    delegation = fn ops, roles, extra ->
      [
        "delegation",
        Map.merge(
          %{
            "id" => "d",
            "replica" => good1["replica"],
            "issuer" => Base.encode64(<<1::256>>),
            "audience" => Base.encode64(<<2::256>>),
            "parent_id" => nil,
            "ops" => ops,
            "roles" => roles,
            "live" => false,
            "sig" => Base.encode64(<<3::512>>)
          },
          extra
        )
      ]
    end

    refused = [
      ["map", [[post, one], [post, one]]],
      ["map", [[post, one], [post, two]]],
      ["map", [[one, post], [one_text, title]]],
      ["list", [["map", [[post, one], [post, two]]]]],
      ["map", [[["map", [[one, one], [one, one]]], two]]],
      ["mapset", [one, one]],
      ["mapset", [one, one_text]],
      ["tuple", [["mapset", [post, post]]]],
      ["mapset", [["list", [one]], ["list", [one_text]]]],
      ["mapset", [["map", [[post, one], [title, two]]], ["map", [[title, two], [post, one]]]]],
      ["mapset", [["mapset", [one, two]], ["mapset", [two, one]]]],
      [
        "mapset",
        [delegation.(["post", "admit"], [], %{}), delegation.(["admit", "post", "post"], [], %{})]
      ],
      ["mapset", [delegation.(["post"], [], %{}), delegation.(["post"], [], %{"note" => 1})]]
    ]

    admitted = [
      ["map", [[post, one], [title, one]]],
      ["map", [[one, post], [two, post]]],
      ["mapset", [one, two]],
      ["mapset", [["list", [one, two]], ["list", [two, one]]]],
      ["mapset", [["list", [one]], ["tuple", [one]]]],
      ["mapset", [delegation.(["post"], [], %{}), delegation.(["admit"], [], %{})]],
      [
        "mapset",
        [
          delegation.(["post"], [], %{}),
          delegation.(["post"], [], %{"expires_epoch" => 3})
        ]
      ],
      delegation.(["post", "post"], ["moderator", "moderator"], %{})
    ]

    for {decode, terms} <- [{"malformed_op", refused}, {"admit", admitted}],
        term <- terms,
        frame <- [
          Map.put(good1, "body", ["tuple", [post, ["list", [term]]]]),
          Map.put(good1, "cap", term)
        ] do
      {decode, Jason.encode!(%{"type" => "ops", "ops" => [frame, good2]})}
    end
  end

  # Each escape is spliced into the JSON text where the placeholder stands.
  defp reader_text_cases(grant, good1, good2) do
    slot = "reader-slot"
    ["tuple", [tag, ["delegation", delegation]]] = grant["body"]

    parent =
      Map.put(grant, "body", [
        "tuple",
        [tag, ["delegation", Map.put(delegation, "parent_id", slot)]]
      ])

    ops = fn frame -> Jason.encode!(%{"type" => "ops", "ops" => [frame, good2]}) end
    splice = fn text, escape -> String.replace(text, slot, escape) end

    positions = [
      ops.(Map.put(good1, "replica", slot)),
      ops.(Map.put(good1, "id", slot)),
      ops.(Map.put(good1, "deps", [slot])),
      ops.(parent),
      ops.(Map.put(good1, "unused", slot)),
      ops.(Map.put(good1, slot, 1)),
      String.replace(ops.(good1), ~s("replica":), ~s("replica":"#{slot}","replica":),
        global: false
      ),
      ~s({"type":"error","reason":"#{slot}"}),
      ~s({"type":"error","#{slot}":1})
    ]

    refused = [
      ~S(\ud800),
      ~S(\uDC00),
      ~S(\ud800\ud800),
      ~S(\ud800a),
      ~S(\ud800\n),
      ~S(\udc00\ud800),
      ~S(\ud83d\ude00\ude00),
      ~S(\\\ud800)
    ]

    admitted = [~S(\ud83d\ude00), ~S(\uD83D\uDE00), ~S(\\ud800), ~S(\\\\udc00), "\u{1F600}"]

    for {decode, escapes} <- [{"refuse", refused}, {"admit", admitted}],
        escape <- escapes,
        text <- positions do
      {decode, splice.(text, escape)}
    end
  end

  defp numbered(group, cases) do
    for {{decode, text}, index} <- Enum.with_index(cases, 1) do
      reader_text_case("#{group} #{index}", decode, text)
    end
  end

  defp reader_text_case(name, decode, text) do
    decided =
      case Jason.decode(text) do
        {:error, _} ->
          "refuse"

        {:ok, %{"type" => "ops", "ops" => frames}} ->
          if match?({:ok, _}, CarrierWire.decode_ops(frames)), do: "admit", else: "malformed_op"

        {:ok, _} ->
          "admit"
      end

    if decided != decode,
      do: raise("reader case #{name} expected #{decode}, BEAM decides #{decided}")

    %{"name" => name, "decode" => decode, "textBase64" => Base.encode64(text)}
  end

  defp wrap_depth(:list, inner), do: ["list", [inner]]
  defp wrap_depth(:tuple, inner), do: ["tuple", [inner]]
  defp wrap_depth(:map_value, inner), do: ["map", [[["atom", "post"], inner]]]

  defp township_beacon_witnessed_advance do
    {sim, genesis} = beacon_sim("advance")
    {sim, lease} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)

    {sim, early} =
      Sim.command(sim, "resident", :post, ["before witnessed advance"], cap: lease.id)

    sim = Sim.sync_all(sim)
    {sim, beacon} = Sim.beacon(sim, "w0", 4, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)
    {sim, late} = Sim.command(sim, "resident", :post, ["after witnessed advance"], cap: lease.id)
    sim = Sim.sync_all(sim)
    {:genesis, root_delegation, policies} = genesis.body

    replacement = %{
      policies.__beacon__
      | witnesses: Enum.map(["w2", "w3"], &Sim.identity(sim, &1).pub)
    }

    {sim, _replacement} =
      Sim.append(
        sim,
        "clerk",
        :authority,
        {:genesis, root_delegation, %{__beacon__: replacement}}
      )

    # This author's frontier still forks before the replacement.
    {sim, fork} = Sim.beacon(sim, "w0", 5, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)
    {sim, superseded} = Sim.beacon(sim, "w0", 6, witnesses: ["w0", "w1"])
    {sim, current} = Sim.beacon(sim, "w2", 6, witnesses: ["w2", "w3"])
    sim = Sim.sync_all(sim)

    {sim, invalid_replacement} =
      Sim.append(
        sim,
        "clerk",
        :authority,
        {:genesis, root_delegation, %{__beacon__: %{replacement | max_epoch_step: 65_536}}}
      )

    sim = Sim.sync_all(sim)
    {sim, after_invalid} = Sim.beacon(sim, "w2", 7, witnesses: ["w2", "w3"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")

    for op <- [fork, current, invalid_replacement, after_invalid],
        do: assert_authority_honored!(log, op.id)

    assert_authority_reason!(log, superseded.id, :unauthorized_beacon)
    assert_authority_honored!(log, early.id)
    assert_authority_honored!(log, beacon.id)
    assert_authority_reason!(log, late.id, :lease_expired)
    true = Authority.expired?(log, lease.id)
    {:beacon, _, certificate} = beacon.body

    capability_scenario_with_canonical_ops("township_beacon_witnessed_advance", sim, log, %{
      "case" => "witnessed_advance",
      "honoredOperationId" => early.id,
      "beaconOperationId" => beacon.id,
      "expiredOperationId" => late.id,
      "genesisOperationId" => genesis.id,
      "founderSeed" => "township:beacon:clerk",
      "claimPreimageHex" =>
        certificate.claim
        |> BeaconCertificate.signing_payload()
        |> Base.encode16(case: :lower),
      "genesisCanonicalHex" => genesis |> Op.canonical_encoding() |> Base.encode16(case: :lower)
    })
  end

  defp township_beacon_witnessed_subthreshold do
    {sim, _} = beacon_sim("subthreshold")
    {sim, lease} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    {sim, beacon} = Sim.beacon(sim, "w0", 4, witnesses: ["w0"])
    {sim, negative_ops} = append_negative_beacons(sim)
    sim = Sim.sync_all(sim)
    {sim, post} = Sim.command(sim, "resident", :post, ["lease remains live"], cap: lease.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    assert_authority_reason!(log, beacon.id, :unauthorized_beacon)
    for op <- negative_ops, do: assert_authority_reason!(log, op.id, :unauthorized_beacon)
    assert_authority_honored!(log, post.id)
    false = Authority.expired?(log, lease.id)

    capability_scenario_with_canonical_ops("township_beacon_witnessed_subthreshold", sim, log, %{
      "case" => "witnessed_subthreshold",
      "legacyMigration" => legacy_beacon_migration(),
      "beaconOperationId" => beacon.id,
      "honoredOperationId" => post.id
    })
  end

  defp legacy_beacon_migration do
    sim =
      Sim.new(Matter, "replica:r03:legacy-migration", ["founder", "member", "w1"],
        seed: "r03-migration"
      )

    {sim, _} = Sim.create_replica(sim, "founder")

    {sim, grants} =
      Enum.reduce(0..9, {sim, []}, fn epoch, {acc, grants} ->
        {acc, grant} = Sim.grant(acc, "founder", "member", ops: [:post], expires_epoch: epoch)
        {acc, grants ++ [grant]}
      end)

    sim = Sim.sync_all(sim)
    export_sim = sim

    sim = %{
      sim
      | realms: Map.delete(sim.realms, "founder"),
        logs: Map.delete(sim.logs, "founder"),
        caps: Map.delete(sim.caps, "founder")
    }

    {sim, simple} = Sim.beacon(sim, "w1", 7)
    {sim, future} = Sim.append(sim, "w1", :authority, {:beacon, 7, %{}})
    sim = Sim.sync_all(sim)

    {sim, post} =
      Sim.command(sim, "member", :post, ["clock has not advanced"], cap: Enum.at(grants, 6).id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "member")
    encoded = for op <- Log.topo_ops(log), do: {Op.canonical_encoding(op), op.sig}

    fingerprint =
      :crypto.hash(:sha256, :erlang.term_to_binary(encoded, [:deterministic]))
      |> Base.encode16(case: :lower)

    "3c2172ced9d5088a6d2deff134be9b70863f2eee221a94d81424c0294bed430f" = fingerprint
    assert_authority_reason!(log, simple.id, :unauthorized_beacon)
    assert_authority_reason!(log, future.id, :unauthorized_beacon)
    assert_authority_honored!(log, post.id)
    false = Enum.any?(grants, &Authority.expired?(log, &1.id))
    realms = realm_index(export_sim)

    %{
      "baselineCommit" => "afe5ea250072267927b89b353e7bde1e793176b5",
      "signedBytesFingerprint" => fingerprint,
      "oracleCarrierOps" => carrier_ops(log),
      "realmByPubkey" => carrier_realm_by_pubkey(realms),
      "state" => state_json(Matter, log, realms),
      "legacyReasonPairs" => [[simple.id, "unauthorized_beacon"]],
      "auditDeltaOperationId" => future.id,
      "authorityQuarantine" => authority_quarantine(log)
    }
  end

  defp append_negative_beacons(sim) do
    author = Sim.identity(sim, "w0")
    witnesses = Enum.map(["w0", "w1"], &Sim.identity(sim, &1))
    deps = Log.frontier(Sim.log(sim, "w0"))
    claim = BeaconCertificate.claim(sim.replica, 4, author.pub, deps)
    good = BeaconCertificate.new(claim, witnesses)
    [first, second] = good.signatures

    wrong_domain = %{
      good
      | signatures:
          Enum.map(witnesses, fn witness ->
            %{
              witness: witness.pub,
              signature:
                Identity.sign(witness, Canonical.term(["lattice-succession-witness-v1", claim]))
            }
          end)
          |> Enum.sort_by(& &1.witness)
    }

    certificates = [
      %{good | signatures: [first, first]},
      %{good | signatures: [second, first]},
      %{good | signatures: [%{first | signature: <<0::512>>}, second]},
      %{good | signatures: [Map.put(first, :extra, 0), second]},
      Map.put(good, :extra, 0),
      BeaconCertificate.new(claim, [author, Sim.identity(sim, "resident")]),
      BeaconCertificate.new(%{claim | replica: "replica:foreign"}, witnesses),
      BeaconCertificate.new(%{claim | author: Sim.identity(sim, "w1").pub}, witnesses),
      BeaconCertificate.new(%{claim | deps: []}, witnesses),
      BeaconCertificate.new(%{claim | epoch: 5}, witnesses),
      BeaconCertificate.new(%{claim | version: 2}, witnesses),
      wrong_domain
    ]

    ops = Enum.map(certificates, &Op.new(author, sim.replica, deps, :authority, {:beacon, 4, &1}))
    outsider = Sim.identity(sim, "resident")

    outsider_cert =
      BeaconCertificate.new(
        BeaconCertificate.claim(sim.replica, 4, outsider.pub, deps),
        witnesses
      )

    step_cert =
      BeaconCertificate.new(BeaconCertificate.claim(sim.replica, 10, author.pub, deps), witnesses)

    ops =
      ops ++
        [
          Op.new(outsider, sim.replica, deps, :authority, {:beacon, 4, outsider_cert}),
          Op.new(author, sim.replica, deps, :authority, {:beacon, 10, step_cert})
        ]

    log = Enum.reduce(ops, Sim.log(sim, "w0"), &Log.append!(&2, &1))
    {%{sim | logs: Map.put(sim.logs, "w0", log)}, ops}
  end

  defp township_beacon_witnessed_founder_loss do
    {sim, _} = beacon_sim("founder-loss")
    export_realms = sim.realms
    {sim, admission} = Sim.grant(sim, "clerk", "resident", ops: [:admit, :post], live: true)
    {sim, lease} = Sim.grant(sim, "clerk", "w3", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    {sim, child} = Sim.grant(sim, "resident", "w2", ops: [:post])
    sim = Sim.sync_all(sim)

    sim = %{
      sim
      | realms: Map.delete(sim.realms, "clerk"),
        logs: Map.delete(sim.logs, "clerk"),
        caps: Map.delete(sim.caps, "clerk")
    }

    {sim, succession} =
      Sim.succeed(sim, "resident", :clerk,
        witnesses: ["w0", "w1"],
        ops: [:close_matter, :reopen_matter]
      )

    {sim, admit} = Sim.command(sim, "resident", :admit, ["new participant"], cap: admission.id)
    {sim, revoke} = Sim.revoke(sim, "resident", child.id)
    {sim, forbidden} = Sim.revoke(sim, "resident", admission.id)
    sim = Sim.sync_all(sim)
    {sim, revoked} = Sim.command(sim, "w2", :post, ["issuer revoked"], cap: child.id)
    {sim, beacon} = Sim.beacon(sim, "w0", 4, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)
    {sim, expired} = Sim.command(sim, "w3", :post, ["witnessed lapse"], cap: lease.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    for op <- [succession, admit, revoke, beacon], do: assert_authority_honored!(log, op.id)
    assert_authority_reason!(log, forbidden.id, :unauthorized_revoke)
    assert_authority_reason!(log, revoked.id, :revoked_capability)
    assert_authority_reason!(log, expired.id, :lease_expired)
    true = Authority.expired?(log, lease.id)
    true = Authority.delegation_active?(log, admission.id)
    # Restore names for JSON labels only; all operations above ran without the founder identity.
    capability_scenario_with_canonical_ops(
      "township_beacon_witnessed_founder_loss",
      %{sim | realms: export_realms},
      log,
      %{
        "case" => "witnessed_founder_loss",
        "founderIdentityRemoved" => true,
        "successionOperationId" => succession.id,
        "admissionOperationId" => admit.id,
        "issuerRevokeOperationId" => revoke.id,
        "unauthorizedFounderRevokeOperationId" => forbidden.id,
        "beaconOperationId" => beacon.id,
        "expiredOperationId" => expired.id
      }
    )
  end

  defp township_beacon_witnessed_concurrent do
    {sim, _} = beacon_sim("concurrent")
    left = ["clerk", "resident", "w0", "w1"]
    right = ["w2", "w3"]
    pairs = for a <- left, b <- right, do: {a, b}
    sim = Enum.reduce(pairs, sim, fn {a, b}, acc -> Sim.partition(acc, a, b) end)
    {sim, first} = Sim.beacon(sim, "w0", 4, witnesses: ["w0", "w1"])
    {sim, second} = Sim.beacon(sim, "w2", 4, witnesses: ["w2", "w3"])
    sim = Sim.sync_all(sim)
    sim = Enum.reduce(pairs, sim, fn {a, b}, acc -> Sim.heal(acc, a, b) end) |> Sim.sync_all()
    {sim, next} = Sim.beacon(sim, "w1", 5, witnesses: ["w1", "w3"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    for op <- [first, second, next], do: assert_authority_honored!(log, op.id)

    capability_scenario_with_canonical_ops("township_beacon_witnessed_concurrent", sim, log, %{
      "case" => "witnessed_concurrent",
      "beaconOperationIds" => [first.id, second.id, next.id]
    })
  end

  defp township_beacon_witnessed_high_legacy do
    {sim, _} = beacon_sim("high-legacy")
    {sim, lease} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    {sim, first} = Sim.beacon(sim, "clerk", 9_007_199_254_740_992)
    {sim, second} = Sim.beacon(sim, "clerk", 9_007_199_254_740_993)
    {sim, descending} = Sim.beacon(sim, "clerk", 9_007_199_254_740_992)
    sim = Sim.sync_all(sim)
    {sim, witnessed} = Sim.beacon(sim, "w0", 0, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)
    {sim, post} = Sim.command(sim, "resident", :post, ["exact legacy high lapses"], cap: lease.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    assert_authority_honored!(log, first.id)
    assert_authority_honored!(log, second.id)
    assert_authority_reason!(log, descending.id, :stale_beacon)
    assert_authority_reason!(log, witnessed.id, :stale_beacon)
    assert_authority_reason!(log, post.id, :lease_expired)
    true = Authority.expired?(log, lease.id)

    capability_scenario_with_canonical_ops("township_beacon_witnessed_high_legacy", sim, log, %{
      "case" => "witnessed_high_legacy",
      "highLegacyEpochs" => [
        %{"opId" => first.id, "epoch" => "9007199254740992"},
        %{"opId" => second.id, "epoch" => "9007199254740993"}
      ]
    })
  end

  defp township_beacon_witnessed_high_nonroot do
    {sim, _} = beacon_sim("high-nonroot")
    {sim, lease} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    {sim, unauthorized} = Sim.beacon(sim, "w0", 18_446_744_073_709_551_615)
    sim = Sim.sync_all(sim)
    false = Authority.expired?(Sim.log(sim, "resident"), lease.id)

    {sim, before} =
      Sim.command(sim, "resident", :post, ["nonroot high cannot lapse"], cap: lease.id)

    sim = Sim.sync_all(sim)
    {sim, witnessed} = Sim.beacon(sim, "w0", 4, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    assert_authority_reason!(log, unauthorized.id, :unauthorized_beacon)
    assert_authority_honored!(log, before.id)
    assert_authority_honored!(log, witnessed.id)

    capability_scenario_with_canonical_ops("township_beacon_witnessed_high_nonroot", sim, log, %{
      "case" => "witnessed_high_nonroot",
      "highLegacyEpochs" => [],
      "beaconOperationId" => witnessed.id
    })
  end

  defp township_beacon_witnessed_raw_duplicate_deps do
    {sim, _} = beacon_sim("raw-duplicate-deps")
    {sim, lease} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    base = Sim.log(sim, "resident")
    author = Sim.identity(sim, "w0")
    signers = Enum.map(["w0", "w1"], &Sim.identity(sim, &1))
    claim = BeaconCertificate.claim(sim.replica, 4, author.pub, Log.frontier(base))
    cert = BeaconCertificate.new(claim, signers)
    original = Op.new(author, sim.replica, claim.deps, :authority, {:beacon, 4, cert})
    raw_deps = original.deps ++ original.deps
    frame = original |> carrier_frame() |> Map.put("deps", raw_deps)
    {:ok, beacon} = CarrierWire.decode_op(frame)
    true = Op.valid?(beacon)
    true = beacon.id == original.id and beacon.sig == original.sig
    invalid_cert = BeaconCertificate.new(%{claim | deps: raw_deps}, signers)
    invalid = Op.new(author, sim.replica, claim.deps, :authority, {:beacon, 4, invalid_cert})
    log = base |> Log.append!(beacon) |> Log.append!(invalid)
    sim = %{sim | logs: Map.put(sim.logs, "resident", log)} |> Sim.sync_all()

    {sim, post} =
      Sim.command(sim, "resident", :post, ["raw duplicate beacon lapses"], cap: lease.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    true = log.ops[beacon.id].deps == raw_deps
    assert_authority_honored!(log, beacon.id)
    assert_authority_reason!(log, invalid.id, :unauthorized_beacon)
    assert_authority_reason!(log, post.id, :lease_expired)
    true = Authority.expired?(log, lease.id)

    capability_scenario_with_canonical_ops(
      "township_beacon_witnessed_raw_duplicate_deps",
      sim,
      log,
      %{
        "case" => "witnessed_raw_duplicate_deps",
        "beaconOperationId" => beacon.id,
        "rawBeaconDeps" => raw_deps,
        "invalidReceivedClaimId" => invalid.id
      }
    )
  end

  defp township_beacon_witnessed_horizon do
    {sim, _} = beacon_sim("horizon")
    horizon = 9_007_199_254_740_991
    {sim, lease} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: horizon)
    {sim, _} = Sim.beacon(sim, "clerk", horizon - 1)
    sim = Sim.sync_all(sim)
    {sim, beacon} = Sim.beacon(sim, "w0", horizon + 1, witnesses: ["w0", "w1"])
    sim = Sim.sync_all(sim)

    {sim, post} =
      Sim.command(sim, "resident", :post, ["beyond horizon confers no lapse"], cap: lease.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "resident")
    assert_authority_reason!(log, beacon.id, :malformed_term)
    assert_authority_honored!(log, post.id)
    false = Authority.expired?(log, lease.id)

    capability_scenario_with_canonical_ops("township_beacon_witnessed_horizon", sim, log, %{
      "case" => "witnessed_horizon",
      "beaconOperationId" => beacon.id,
      "honoredOperationId" => post.id
    })
  end

  defp township_lease_valid_causal do
    sim =
      Sim.new(Matter, "replica:matter:lease-valid-causal", ["clerk", "resident"],
        seed: "township:lease-valid-causal"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)

    {sim, early} = Sim.command(sim, "resident", :post, ["within the lease"], cap: delegation.id)
    sim = Sim.sync_all(sim)

    {sim, _beacon} = Sim.beacon(sim, "clerk", 4)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_honored!(log, early.id)

    capability_scenario_with_canonical_ops("township_lease_valid_causal", sim, log, %{
      "case" => "lease_valid_causal",
      "honoredOperationId" => early.id
    })
  end

  defp township_lease_expired do
    sim =
      Sim.new(Matter, "replica:matter:lease-expired", ["clerk", "resident"],
        seed: "township:lease-expired"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    sim = Sim.partition(sim, "clerk", "resident")

    {sim, concurrent} =
      Sim.command(sim, "resident", :post, ["concurrent with the beacon"], cap: delegation.id)

    {sim, _beacon} = Sim.beacon(sim, "clerk", 4)
    sim = sim |> Sim.heal("clerk", "resident") |> Sim.sync_all()

    {sim, later} =
      Sim.command(sim, "resident", :post, ["causally after the beacon"], cap: delegation.id)

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, concurrent.id, :lease_expired)
    assert_authority_reason!(log, later.id, :lease_expired)
    assert_post_absent!(log, "concurrent with the beacon")

    capability_scenario_with_canonical_ops("township_lease_expired", sim, log, %{
      "case" => "lease_expired",
      "concurrentOperationId" => concurrent.id,
      "afterOperationId" => later.id
    })
  end

  defp township_lease_expired_chain do
    sim =
      Sim.new(
        Matter,
        "replica:matter:lease-expired-chain",
        ["clerk", "resident", "neighbor"],
        seed: "township:lease-expired-chain"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, _parent} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    {sim, child} = Sim.grant(sim, "resident", "neighbor", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)

    {sim, _beacon} = Sim.beacon(sim, "clerk", 4)
    sim = Sim.sync_all(sim)

    {sim, late} = Sim.command(sim, "neighbor", :post, ["late via the chain"], cap: child.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, late.id, :lease_expired)

    capability_scenario_with_canonical_ops("township_lease_expired_chain", sim, log, %{
      "case" => "lease_expired_chain",
      "expiredOperationId" => late.id
    })
  end

  defp township_lease_renewed do
    sim =
      Sim.new(Matter, "replica:matter:lease-renewed", ["clerk", "resident"],
        seed: "township:lease-renewed"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, old} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    {sim, _beacon} = Sim.beacon(sim, "clerk", 4)
    sim = Sim.sync_all(sim)

    {sim, dead} = Sim.command(sim, "resident", :post, ["via the lapsed cap"], cap: old.id)
    sim = Sim.sync_all(sim)

    {sim, renewed} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 9)
    sim = Sim.sync_all(sim)

    {sim, alive} = Sim.command(sim, "resident", :post, ["via the renewed cap"], cap: renewed.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, dead.id, :lease_expired)
    assert_authority_honored!(log, alive.id)

    capability_scenario_with_canonical_ops("township_lease_renewed", sim, log, %{
      "case" => "lease_renewed",
      "expiredOperationId" => dead.id,
      "renewedOperationId" => alive.id
    })
  end

  defp township_beacon_unauthorized do
    sim =
      Sim.new(Matter, "replica:matter:beacon-unauthorized", ["clerk", "resident"],
        seed: "township:beacon-unauthorized"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, delegation} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)

    # A non-root beacon and a non-monotonic root beacon: both quarantine, and
    # neither confers a lapse — the leased post afterwards stays honored.
    {sim, forged} = Sim.beacon(sim, "resident", 9)
    sim = Sim.sync_all(sim)
    {sim, _first} = Sim.beacon(sim, "clerk", 2)
    sim = Sim.sync_all(sim)
    {sim, stale} = Sim.beacon(sim, "clerk", 2)
    sim = Sim.sync_all(sim)

    {sim, post} = Sim.command(sim, "resident", :post, ["still leased"], cap: delegation.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "clerk")

    assert_authority_reason!(log, forged.id, :unauthorized_beacon)
    assert_authority_reason!(log, stale.id, :stale_beacon)
    assert_authority_honored!(log, post.id)

    capability_scenario_with_canonical_ops("township_beacon_unauthorized", sim, log, %{
      "case" => "beacon_unauthorized",
      "unauthorizedBeaconOperationId" => forged.id,
      "staleBeaconOperationId" => stale.id,
      "honoredOperationId" => post.id
    })
  end

  # --- Plan 158 Wave A2: causal application-policy context vectors --------
  #
  # These exercise `PolicyFixture` (defined at the top of this file), the
  # export-corpus mirror of `Lattice2.ApplicationPolicyContextTest.PolicyReplica`.
  # Each scenario proves one clause of the Plan 158 EXIT wording against the
  # real `Lattice.Sim` oracle: a policy sees only its causal past with each
  # prior op's deterministic verdict, distinguishes an honored target from
  # every precedence tier that can quarantine one, excludes denied effects
  # from materialized state, and the full-frontier conflict phase agrees on
  # one winner regardless of delivery order -- including reclassification
  # across a partial-frontier boundary, surviving Log dump/restore.

  defp township_policy_honored_target do
    sim =
      Sim.new(
        PolicyFixture,
        "replica:policy:honored-target",
        ["root"],
        seed: "township:policy-honored-target"
      )

    {sim, _genesis} = Sim.create_replica(sim, "root")
    sim = Sim.sync_all(sim)

    {sim, source} = Sim.command(sim, "root", :source, ["founding record"])
    {sim, reference} = Sim.command(sim, "root", :reference, [source.id])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "root")

    unless source.id in reference.deps do
      raise "expected the reference to directly cite its honored causal-past target"
    end

    analysis = Authority.analyze(PolicyFixture, log)

    unless is_nil(analysis.reasons[source.id]) do
      raise "expected the source target to stay honored"
    end

    unless is_nil(analysis.reasons[reference.id]) do
      raise "expected a reference to an honored causal-past target to stay honored"
    end

    policy_scenario("township_policy_honored_target", sim, log, %{
      "targetOperationId" => source.id,
      "referenceOperationId" => reference.id,
      "expectedReason" => nil
    })
  end

  defp township_policy_target_reason_taxonomy do
    sim =
      Sim.new(
        PolicyFixture,
        "replica:policy:target-reason-taxonomy",
        ["root"],
        seed: "township:policy-target-reason-taxonomy"
      )

    {sim, _genesis} = Sim.create_replica(sim, "root")
    sim = Sim.sync_all(sim)

    {sim, honored_target} = Sim.command(sim, "root", :source, ["honored record"])
    {sim, structural_target} = Sim.append(sim, "root", :command, :malformed)

    {sim, authority_target} =
      Sim.command(sim, "root", :source, ["uncapacitated record"], cap: :none)

    {sim, application_target} = Sim.command(sim, "root", :deny, ["blocked record"])

    # A single op that fails BOTH the capability gate (no attached capability)
    # AND, were it ever reached, the application-policy gate (`deny` is
    # unconditionally denied) -- the only way to pin that the tier order is
    # capability -> application policy rather than merely coincidental.
    # `authority_target` alone cannot prove this: it is a plain `source`, so
    # it never carries an application-policy opinion to be pre-empted.
    {sim, capability_and_application_target} =
      Sim.command(sim, "root", :deny, ["blocked and uncapacitated record"], cap: :none)

    # An honored, causally-visible target of the WRONG kind (a `claim`, not a
    # `source`) -- the negative proof that `reference`'s content inspection is
    # live, not a no-op that would also pass if any honored target sufficed.
    {sim, wrong_kind_target} =
      Sim.command(sim, "root", :claim, ["taxonomy", "wrong-kind record"])

    sim = Sim.sync_all(sim)

    {sim, honored_reference} = Sim.command(sim, "root", :reference, [honored_target.id])
    {sim, structural_reference} = Sim.command(sim, "root", :reference, [structural_target.id])
    {sim, authority_reference} = Sim.command(sim, "root", :reference, [authority_target.id])

    {sim, application_reference} =
      Sim.command(sim, "root", :reference, [application_target.id])

    {sim, capability_and_application_reference} =
      Sim.command(sim, "root", :reference, [capability_and_application_target.id])

    {sim, wrong_kind_reference} =
      Sim.command(sim, "root", :reference, [wrong_kind_target.id])

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "root")
    analysis = Authority.analyze(PolicyFixture, log)

    # Each precedence tier that can quarantine a target pins its OWN distinct
    # reason on the target -- proof the causal context threads the specific
    # verdict (not just an honored/quarantined flag) to the referencing op.
    unless is_nil(analysis.reasons[honored_target.id]) do
      raise "expected the honored target to remain honored"
    end

    unless analysis.reasons[structural_target.id] == :malformed_command do
      raise "expected the malformed target to quarantine structurally as :malformed_command"
    end

    unless analysis.reasons[authority_target.id] == :no_capability do
      raise "expected the uncapacitated target to quarantine at the authority gate as :no_capability"
    end

    unless analysis.reasons[application_target.id] == :application_denied do
      raise "expected the deny target to quarantine at the application-policy gate as :application_denied"
    end

    unless analysis.reasons[capability_and_application_target.id] == :no_capability do
      raise "expected the deny-without-capability target to quarantine as :no_capability " <>
              "(not :application_denied) -- capability must precede application policy"
    end

    unless is_nil(analysis.reasons[wrong_kind_target.id]) do
      raise "expected the claim target to remain honored (it carries no individual policy check)"
    end

    # Downstream, the referencing policy uniformly denies any non-honored
    # target with the same reason, regardless of which tier produced the
    # underlying quarantine -- it never needs to special-case why.
    unless is_nil(analysis.reasons[honored_reference.id]) do
      raise "expected the reference to an honored target to stay honored"
    end

    for reference <- [
          structural_reference,
          authority_reference,
          application_reference,
          capability_and_application_reference
        ] do
      unless analysis.reasons[reference.id] == :application_target_quarantined do
        raise "expected reference #{reference.id} to a quarantined target to deny as " <>
                ":application_target_quarantined"
      end
    end

    # An honored-but-wrong-kind target is a DIFFERENT reason than a
    # quarantined one -- proof the content inspection (not just the
    # honored/quarantined check above it) actually runs.
    unless analysis.reasons[wrong_kind_reference.id] == :application_wrong_target do
      raise "expected a reference to an honored non-source target to deny as " <>
              ":application_wrong_target"
    end

    policy_scenario("township_policy_target_reason_taxonomy", sim, log, %{
      "honored" => %{
        "targetOperationId" => honored_target.id,
        "referenceOperationId" => honored_reference.id,
        "targetReason" => nil,
        "referenceReason" => nil
      },
      "structural" => %{
        "targetOperationId" => structural_target.id,
        "referenceOperationId" => structural_reference.id,
        "targetReason" => "malformed_command",
        "referenceReason" => "application_target_quarantined"
      },
      "authority" => %{
        "targetOperationId" => authority_target.id,
        "referenceOperationId" => authority_reference.id,
        "targetReason" => "no_capability",
        "referenceReason" => "application_target_quarantined"
      },
      "application" => %{
        "targetOperationId" => application_target.id,
        "referenceOperationId" => application_reference.id,
        "targetReason" => "application_denied",
        "referenceReason" => "application_target_quarantined"
      },
      "capabilityBeforeApplication" => %{
        "targetOperationId" => capability_and_application_target.id,
        "referenceOperationId" => capability_and_application_reference.id,
        "targetReason" => "no_capability",
        "referenceReason" => "application_target_quarantined"
      },
      "wrongKind" => %{
        "targetOperationId" => wrong_kind_target.id,
        "referenceOperationId" => wrong_kind_reference.id,
        "targetReason" => nil,
        "referenceReason" => "application_wrong_target"
      }
    })
  end

  defp township_policy_concurrent_target_not_visible do
    sim =
      Sim.new(
        PolicyFixture,
        "replica:policy:concurrent-target-not-visible",
        ["root", "peer"],
        seed: "township:policy-concurrent-target-not-visible"
      )

    {sim, _genesis} = Sim.create_replica(sim, "root")
    {sim, _grant} = Sim.grant(sim, "root", "peer", ops: [:source])
    sim = sim |> Sim.sync_all() |> Sim.partition("root", "peer")

    {sim, concurrent_source} = Sim.command(sim, "peer", :source, ["concurrent record"])
    {sim, reference} = Sim.command(sim, "root", :reference, [concurrent_source.id])
    sim = sim |> Sim.heal("root", "peer") |> Sim.sync_all()
    log = Sim.log(sim, "root")

    if concurrent_source.id in reference.deps do
      raise "expected the reference not to causally depend on the concurrent source"
    end

    # The whole point: the concurrent op is genuinely IN the merged log --
    # this is not a missing-dependency case, it is a visibility one.
    unless MapSet.member?(Log.op_ids(log), concurrent_source.id) do
      raise "expected the concurrent source to exist in the merged log"
    end

    analysis = Authority.analyze(PolicyFixture, log)

    unless is_nil(analysis.reasons[concurrent_source.id]) do
      raise "expected the concurrent source to be individually honored on its own branch"
    end

    unless analysis.reasons[reference.id] == :application_target_not_visible do
      raise "expected the reference to a concurrent target to deny as " <>
              ":application_target_not_visible"
    end

    reference_effect = %{"kind" => "reference", "target" => concurrent_source.id}

    if reference_effect in Lattice.state(PolicyFixture, log).events do
      raise "expected the not-visible reference not to materialize its effect"
    end

    policy_scenario("township_policy_concurrent_target_not_visible", sim, log, %{
      "targetOperationId" => concurrent_source.id,
      "referenceOperationId" => reference.id,
      "expectedReason" => "application_target_not_visible"
    })
  end

  defp township_policy_application_denied_excluded_from_state do
    sim =
      Sim.new(
        PolicyFixture,
        "replica:policy:application-denied-excluded-from-state",
        ["root"],
        seed: "township:policy-application-denied-excluded-from-state"
      )

    {sim, _genesis} = Sim.create_replica(sim, "root")
    sim = Sim.sync_all(sim)

    {sim, honored} = Sim.command(sim, "root", :source, ["kept record"])
    {sim, denied} = Sim.command(sim, "root", :deny, ["blocked record"])
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "root")
    analysis = Authority.analyze(PolicyFixture, log)

    unless is_nil(analysis.reasons[honored.id]) do
      raise "expected the honored source to stay honored"
    end

    unless analysis.reasons[denied.id] == :application_denied do
      raise "expected the deny command to quarantine as :application_denied"
    end

    honored_event = %{"kind" => "source", "label" => "kept record"}
    denied_event = %{"kind" => "denied", "label" => "blocked record"}
    events = Lattice.state(PolicyFixture, log).events

    unless honored_event in events do
      raise "expected the honored source event to materialize"
    end

    if denied_event in events do
      raise "expected the application-denied event to be excluded from materialized state"
    end

    policy_scenario("township_policy_application_denied_excluded_from_state", sim, log, %{
      "targetOperationId" => denied.id,
      "expectedReason" => "application_denied",
      "honoredOperationId" => honored.id,
      "deniedEvent" => denied_event,
      "honoredEvent" => honored_event
    })
  end

  defp township_policy_full_frontier_conflict_delivery_order do
    sim =
      Sim.new(
        PolicyFixture,
        "replica:policy:full-frontier-conflict-delivery-order",
        ["root", "east", "west"],
        seed: "township:policy-full-frontier-conflict-delivery-order"
      )

    {sim, genesis} = Sim.create_replica(sim, "root")
    {sim, east_delegation} = Sim.grant(sim, "root", "east", ops: [:claim])
    {sim, west_delegation} = Sim.grant(sim, "root", "west", ops: [:claim])
    sim = Sim.sync_all(sim)

    replica = Sim.replica(sim)
    synced_ops = sim |> Sim.log("root") |> Log.topo_ops()
    grant_east_op = find_grant_op!(synced_ops, east_delegation.id)
    grant_west_op = find_grant_op!(synced_ops, west_delegation.id)

    sim =
      sim
      |> Sim.partition("root", "east")
      |> Sim.partition("root", "west")
      |> Sim.partition("east", "west")

    {sim, root_claim} = Sim.command(sim, "root", :claim, ["seat", "root"])
    {sim, east_claim} = Sim.command(sim, "east", :claim, ["seat", "east"])
    {sim, west_claim} = Sim.command(sim, "west", :claim, ["seat", "west"])
    claims = [root_claim, east_claim, west_claim]

    unless Enum.all?(claims, &(&1.deps == [grant_west_op.id])) do
      raise "expected all three claims to share one parent dep (mutually concurrent)"
    end

    sim =
      sim
      |> Sim.heal("root", "east")
      |> Sim.heal("root", "west")
      |> Sim.heal("east", "west")
      |> Sim.sync_all()

    log = Sim.log(sim, "root")
    [winner_id, loser_a_id, loser_b_id] = Enum.sort(Enum.map(claims, & &1.id))
    analysis = Authority.analyze(PolicyFixture, log)

    unless is_nil(analysis.reasons[winner_id]) do
      raise "expected the canonically-smallest concurrent claim to win"
    end

    for loser_id <- [loser_a_id, loser_b_id] do
      unless analysis.reasons[loser_id] == :application_conflict do
        raise "expected concurrent claim #{loser_id} to lose as :application_conflict"
      end
    end

    surviving_claims =
      for %{"kind" => "claim", "key" => "seat"} <- Lattice.state(PolicyFixture, log).events,
          do: :claim

    unless length(surviving_claims) == 1 do
      raise "expected exactly one surviving claim on the contested key"
    end

    base =
      Log.new(replica)
      |> Log.append!(genesis)
      |> Log.append!(grant_east_op)
      |> Log.append!(grant_west_op)

    orderings = permutations(claims)

    unless length(orderings) == 6 do
      raise "expected all six delivery-order permutations of three mutually-concurrent claims"
    end

    # The whole proof: build the identical merged log via every possible
    # insertion order of the three concurrent claims and confirm the winner
    # and loser reasons never move -- delivery order is not part of the
    # canonical result.
    order_invariant_reasons =
      Enum.map(orderings, fn ordering ->
        ordering
        |> Enum.reduce(base, &Log.append!(&2, &1))
        |> then(&Authority.analyze(PolicyFixture, &1))
        |> Map.fetch!(:reasons)
      end)

    unless Enum.all?(order_invariant_reasons, &(&1 == analysis.reasons)) do
      raise "expected every delivery order to converge to the identical winner and loser reasons"
    end

    policy_scenario("township_policy_full_frontier_conflict_delivery_order", sim, log, %{
      "conflictKey" => "seat",
      "candidateOperationIds" => Enum.sort(Enum.map(claims, & &1.id)),
      "winnerOperationId" => winner_id,
      "loserOperationIds" => Enum.sort([loser_a_id, loser_b_id]),
      "expectedLoserReason" => "application_conflict",
      "deliveryOrderPermutationsChecked" => length(orderings)
    })
  end

  defp township_policy_partial_frontier_reclassification do
    sim =
      Sim.new(
        PolicyFixture,
        "replica:policy:partial-frontier-reclassification",
        ["root", "peer"],
        seed: "township:policy-partial-frontier-reclassification"
      )

    {sim, _genesis} = Sim.create_replica(sim, "root")
    {sim, _grant} = Sim.grant(sim, "root", "peer", ops: [:claim])
    sim = sim |> Sim.sync_all() |> Sim.partition("root", "peer")

    {sim, root_claim} = Sim.command(sim, "root", :claim, ["seat", "root"])
    {sim, peer_claim} = Sim.command(sim, "peer", :claim, ["seat", "peer"])

    root_partial_log = Sim.log(sim, "root")
    peer_partial_log = Sim.log(sim, "peer")
    root_partial_reasons = Authority.analyze(PolicyFixture, root_partial_log).reasons
    peer_partial_reasons = Authority.analyze(PolicyFixture, peer_partial_log).reasons

    # On its own partial frontier, each realm sees only its own claim -- no
    # concurrent-conflict evidence exists yet, so the individual-verdict phase
    # provisionally honors it.
    unless is_nil(root_partial_reasons[root_claim.id]) do
      raise "expected root's partial-frontier view to provisionally honor its own claim"
    end

    unless is_nil(peer_partial_reasons[peer_claim.id]) do
      raise "expected peer's partial-frontier view to provisionally honor its own claim"
    end

    [winner_id, loser_id] = Enum.sort([root_claim.id, peer_claim.id])

    {loser_realm, loser_partial_view_honored?} =
      if loser_id == root_claim.id,
        do: {"root", is_nil(root_partial_reasons[loser_id])},
        else: {"peer", is_nil(peer_partial_reasons[loser_id])}

    unless loser_partial_view_honored? do
      raise "expected #{loser_realm}'s partial-frontier view to have provisionally honored " <>
              "the claim that full-frontier sync later reclassifies"
    end

    sim = sim |> Sim.heal("root", "peer") |> Sim.sync_all()
    log = Sim.log(sim, "root")
    full_analysis = Authority.analyze(PolicyFixture, log)

    unless is_nil(full_analysis.reasons[winner_id]) do
      raise "expected the canonically-earlier concurrent claim to win at full frontier"
    end

    unless full_analysis.reasons[loser_id] == :application_conflict do
      raise "expected the provisionally-honored claim to be reclassified as " <>
              ":application_conflict once the concurrent winner is visible"
    end

    dump_path =
      Path.join(
        System.tmp_dir!(),
        "lattice_policy_partial_frontier_#{System.unique_integer([:positive])}.dump"
      )

    :ok = Log.dump(log, dump_path)
    {:ok, restored_log} = Log.restore(dump_path)
    File.rm(dump_path)
    restored_reasons = Authority.analyze(PolicyFixture, restored_log).reasons

    unless restored_reasons == full_analysis.reasons do
      raise "expected the full-frontier reclassification to survive Log dump/restore"
    end

    policy_scenario("township_policy_partial_frontier_reclassification", sim, log, %{
      "conflictKey" => "seat",
      "provisionallyHonoredOperationId" => loser_id,
      "provisionallyHonoredRealm" => loser_realm,
      "reclassifiedReason" => "application_conflict",
      "canonicalWinnerOperationId" => winner_id,
      "rootPartialFrontierOperationIds" =>
        root_partial_log |> Log.op_ids() |> MapSet.to_list() |> Enum.sort(),
      "peerPartialFrontierOperationIds" =>
        peer_partial_log |> Log.op_ids() |> MapSet.to_list() |> Enum.sort()
    })
  end

  defp policy_scenario(name, sim, log, evidence) do
    realms = realm_index(sim)

    %{
      name: name,
      kind: "adversarial",
      module: PolicyFixture,
      log: log,
      realms: realms,
      perspectives: [],
      replica: log.replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(PolicyFixture, log),
      applicationPolicyCase: evidence
    }
  end

  defp find_grant_op!(ops, delegation_id) do
    Enum.find(ops, fn
      %Op{kind: :authority, body: {:grant, %Delegation{id: id}}} -> id == delegation_id
      _ -> false
    end) || raise "missing grant introduction for delegation #{delegation_id}"
  end

  defp find_transfer_op!(ops, delegation_id) do
    Enum.find(ops, fn
      %Op{kind: :authority, body: {:transfer, _role, %Delegation{id: id}, _tick}} ->
        id == delegation_id

      _ ->
        false
    end) || raise "missing transfer introduction for delegation #{delegation_id}"
  end

  defp permutations([]), do: [[]]

  defp permutations(list) do
    for elem <- list, rest <- permutations(list -- [elem]), do: [elem | rest]
  end

  defp capability_scenario(name, sim, log, evidence) do
    realms = realm_index(sim)

    %{
      name: name,
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: log.replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(log),
      capabilityCase: evidence
    }
  end

  defp capability_scenario_with_canonical_ops(name, sim, log, evidence) do
    name
    |> capability_scenario(sim, log, evidence)
    |> Map.put(:canonicalOps, canonical_ops(log))
  end

  # The same scenario with BEAM's reason for every refused operation, commands included.
  defp judged_scenario(name, sim, log, evidence) do
    reasons =
      Matter
      |> Authority.analyze(log)
      |> Map.fetch!(:reasons)
      |> Enum.map(fn {id, reason} -> [id, Atom.to_string(reason)] end)
      |> Enum.sort()

    capability_scenario_with_canonical_ops(
      name,
      sim,
      log,
      Map.put(evidence, "quarantineReasons", reasons)
    )
  end

  defp assert_authority_reason!(log, op_id, expected_reason) do
    actual_reason = Authority.analyze(Matter, log).reasons[op_id]

    unless actual_reason == expected_reason do
      raise "expected #{op_id} to quarantine as #{expected_reason}, got #{inspect(actual_reason)}"
    end
  end

  defp assert_authority_honored!(log, op_id) do
    if Map.has_key?(Authority.analyze(Matter, log).reasons, op_id) do
      raise "expected #{op_id} to remain authority-honored"
    end
  end

  defp assert_post_absent!(log, post) do
    if post in Lattice.state(Matter, log).posts do
      raise "expected quarantined post #{inspect(post)} not to materialize"
    end
  end

  defp township_causal_list_partition do
    sim =
      Sim.new(
        Matter,
        "replica:matter:causal-order-7",
        ["clerk", "resident"],
        seed: "township:causal-order-7"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, _grant} = Sim.grant(sim, "clerk", "resident", ops: [:admit, :post])
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "clerk", :admit, ["clerk"])
    {sim, _} = Sim.command(sim, "clerk", :admit, ["resident"])
    sim = Sim.sync_all(sim)

    sim = Sim.partition(sim, "clerk", "resident")
    {sim, post_m} = Sim.command(sim, "resident", :post, ["resident: first branch post"])
    {sim, post_a} = Sim.command(sim, "resident", :post, ["resident: second branch post"])
    {sim, post_z} = Sim.command(sim, "clerk", :post, ["clerk: concurrent post"])
    sim = sim |> Sim.heal("clerk", "resident") |> Sim.sync_all()

    log = Sim.log(sim, "clerk")

    # The single concurrent post sits one causal height BELOW the second branch
    # post, but both branch-post ids sort below it. A topological order that
    # tiebreaks ready ops by ascending id therefore emits the deeper branch post
    # first, while `{height, op_id}` puts the concurrent post between the two —
    # exactly the finding-2 drift class this vector exists to pin.
    unless post_m.id < post_z.id and post_a.id < post_z.id do
      raise "expected both branch post ids to sort below the concurrent post id"
    end

    expected_posts = [
      "resident: first branch post",
      "clerk: concurrent post",
      "resident: second branch post"
    ]

    unless Lattice.state(Matter, log).posts == expected_posts do
      raise "expected {height, op_id} to order the concurrent post between the branch posts"
    end

    unless Lattice.Authority.analyze(Matter, log) |> Map.fetch!(:quarantine) |> Enum.empty?() do
      raise "expected the concurrent-append partition to quarantine nothing"
    end

    realms = realm_index(sim)

    %{
      name: "township_causal_list_partition",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: Sim.replica(sim),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(log)
    }
  end

  defp township_partial_log_lww do
    sim =
      Sim.new(
        Matter,
        "replica:matter:partial-log-2",
        ["clerk"],
        seed: "township:partial-log-2"
      )

    {sim, genesis} = Sim.create_replica(sim, "clerk")
    {:genesis, genesis_deleg, _policies} = genesis.body
    {sim, pruned_parent} = Sim.command(sim, "clerk", :set_title, ["working title"])

    clerk = Sim.identity(sim, "clerk")
    replica = Sim.replica(sim)

    # The bridge is an inbox request — the one op kind that needs no capability
    # justification — so pruning its parent leaves nothing to quarantine and the
    # vector isolates the dangling-dependency height base alone.
    bridge =
      Op.new(
        clerk,
        replica,
        [pruned_parent.id],
        :inbox,
        {:request, "prune-bridge", {:post, ["bridge"]}}
      )

    {:ok, pruned_branch_body} =
      Matter.command_body(:set_summary, ["summary reached through the pruned branch"])

    {:ok, root_branch_body} =
      Matter.command_body(:set_summary, ["summary from the surviving root"])

    pruned_branch_summary =
      Op.new(clerk, replica, [bridge.id, genesis.id], :command, pruned_branch_body,
        cap: genesis_deleg.id
      )

    root_branch_summary =
      Op.new(clerk, replica, [genesis.id], :command, root_branch_body, cap: genesis_deleg.id)

    unless root_branch_summary.id > pruned_branch_summary.id do
      raise "expected the surviving-root summary id to break the height tie in its favor"
    end

    full_log =
      Sim.log(sim, "clerk")
      |> Log.append!(bridge)
      |> Log.append!(pruned_branch_summary)
      |> Log.append!(root_branch_summary)

    unless Lattice.state(Matter, full_log).summary ==
             "summary reached through the pruned branch" do
      raise "expected the complete log to prefer the causally deeper summary"
    end

    log = %{full_log | ops: Map.delete(full_log.ops, pruned_parent.id)}

    unless Authority.analyze(Matter, log) |> Map.fetch!(:reasons) |> Enum.empty?() do
      raise "expected the pruned log to quarantine nothing"
    end

    state = Lattice.state(Matter, log)

    unless state.summary == "summary from the surviving root" and state.title == "" do
      raise "expected the -1 dangling-dependency base to flip the summary winner"
    end

    realms = realm_index(sim)

    %{
      name: "township_partial_log_lww",
      kind: "adversarial",
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica
    }
  end

  # ADR 0007 (V-06) — the custody-consent reference vector. One Toolshed log
  # carrying all five conjunct cases: missing consent, invalid signer, wrong
  # request id, a valid dual-signed transfer, and a replayed consent. The
  # (former) owner stays the :custody ROLE holder throughout (honored transfers
  # write the holder FIELD, not the acquire timeline), so every case reaches the
  # consent conjunct instead of dying earlier at authority_ok.
  defp toolshed_custody_consent do
    sim = Sim.new(Tool, "replica:tool:ladder-6ft", ["owner", "borrower"], seed: "toolshed")
    {sim, _genesis} = Sim.create_replica(sim, "owner")
    {sim, _grant} = Sim.grant(sim, "owner", "borrower", ops: [:note_condition])
    sim = Sim.sync_all(sim)

    {sim, _} = Sim.command(sim, "owner", :describe, ["6ft aluminum ladder"])
    {sim, _} = Sim.command(sim, "borrower", :note_condition, ["left foot pad worn"])
    {sim, request1} = Sim.request(sim, "borrower", "custody", {:custody_transfer, []})
    sim = Sim.sync_all(sim)

    owner = Sim.identity(sim, "owner")
    borrower = Sim.identity(sim, "borrower")
    replica = Sim.replica(sim)

    # 1. missing consent → :missing_consent
    {sim, _} = Sim.command(sim, "owner", :custody_transfer, [borrower.pub, request1.id, nil])

    # 2. wrong signer (owner self-consent) → :invalid_consent
    self_signed = Consent.sign_custody(owner, replica, request1.id, owner.pub)

    {sim, _} =
      Sim.command(sim, "owner", :custody_transfer, [borrower.pub, request1.id, self_signed])

    # 3. request id outside the causal past → :invalid_consent
    phantom = "phantom-request-op"
    phantom_consent = Consent.sign_custody(borrower, replica, phantom, owner.pub)

    {sim, _} =
      Sim.command(sim, "owner", :custody_transfer, [borrower.pub, phantom, phantom_consent])

    # 4. the dual-signed handoff → honored; the holder field converges
    consent1 = Consent.sign_custody(borrower, replica, request1.id, owner.pub)

    {sim, _} =
      Sim.command(sim, "owner", :custody_transfer, [borrower.pub, request1.id, consent1])

    # 5. consent replayed against a second request → :invalid_consent (V-09)
    {sim, request2} = Sim.request(sim, "borrower", "custody", {:custody_transfer, []})
    sim = Sim.sync_all(sim)

    {sim, _} =
      Sim.command(sim, "owner", :custody_transfer, [borrower.pub, request2.id, consent1])

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "owner")
    realms = realm_index(sim)

    %{
      name: "toolshed_custody_consent",
      module: Tool,
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: authority_quarantine(Tool, log),
      commandNames:
        Enum.map(Tool.__lattice_commands__(), fn {name, _arity, _args} ->
          Atom.to_string(name)
        end),
      commandTable:
        Enum.map(Tool.__lattice_commands__(), fn {name, arity, _args} ->
          [Atom.to_string(name), arity]
        end)
    }
  end

  # Row 768: the cited request id is compared as the exact bytes on the op. An id that differs
  # from the request op's id, or is not text, names no op in the causal past.
  defp toolshed_consent_request_id_bytes do
    sim =
      Sim.new(Tool, "replica:tool:consent-request-id-bytes", ["owner", "borrower"],
        seed: "toolshed:consent-request-id-bytes"
      )

    {sim, _genesis} = Sim.create_replica(sim, "owner")
    sim = Sim.sync_all(sim)
    {sim, request} = Sim.request(sim, "borrower", "custody", {:custody_transfer, []})
    sim = Sim.sync_all(sim)
    owner = Sim.identity(sim, "owner")
    borrower = Sim.identity(sim, "borrower")
    replica = Sim.replica(sim)
    consent = Consent.sign_custody(borrower, replica, request.id, owner.pub)

    {refused, sim} =
      Enum.map_reduce(
        [<<0xEF, 0xBB, 0xBF>> <> request.id, <<0xFF>> <> request.id],
        sim,
        fn cited, acc ->
          {acc, op} =
            Sim.command(acc, "owner", :custody_transfer, [borrower.pub, cited, consent])

          {op, acc}
        end
      )

    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "owner")
    realms = realm_index(sim)
    reasons = authority_quarantine(Tool, log)

    unless reasons == Enum.sort(Enum.map(refused, &[&1.id, "invalid_consent"])) do
      raise "expected each inexact request id to be refused, got #{inspect(reasons)}"
    end

    %{
      name: "toolshed_consent_request_id_bytes",
      module: Tool,
      log: log,
      realms: realms,
      perspectives: [],
      replica: replica,
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleCarrierOps: carrier_ops(log),
      authorityQuarantine: reasons
    }
  end

  defp township_carrier_w1 do
    base = carrier_base_sim()

    diverged =
      base
      |> Sim.partition("clerk", "resident")
      |> carrier_diverge("clerk")
      |> carrier_diverge("resident")

    oracle =
      diverged
      |> Sim.heal("clerk", "resident")
      |> Sim.sync_all()

    oracle_log = Sim.log(oracle, "resident")
    realms = realm_index(oracle)
    authority_unsound_grant = carrier_authority_unsound_grant(oracle, oracle_log)
    authority_revocation = carrier_authority_revocation(oracle, oracle_log)
    authority_bad_revocation = carrier_authority_bad_revocation(oracle, oracle_log)

    %{
      name: "township_carrier_w1",
      carrier?: true,
      kind: "carrier",
      schema: schema_json(),
      replica: Sim.replica(base),
      client: carrier_endpoint("resident"),
      peer: carrier_endpoint("clerk"),
      realmByPubkey: carrier_realm_by_pubkey(realms),
      oracleLog: oracle_log,
      realms: realms,
      clientBaseCarrierOps: carrier_ops(Sim.log(base, "resident")),
      clientDivergedCarrierOps: carrier_ops(Sim.log(diverged, "resident")),
      peerDivergedCarrierOps: carrier_ops(Sim.log(diverged, "clerk")),
      oracleCarrierOps: carrier_ops(oracle_log),
      canonicalOps: canonical_ops(oracle_log),
      authorityUnsoundGrant: authority_unsound_grant,
      authorityRevocation: authority_revocation,
      authorityBadRevocation: authority_bad_revocation,
      expectAfterSync: %{
        "state" => state_json(oracle_log, realms),
        "stateB64" => state_bytes_b64(oracle_log),
        "opIds" => oracle_log |> Log.op_ids() |> MapSet.to_list() |> Enum.sort(),
        "frontier" => Log.frontier(oracle_log),
        "authorityQuarantine" => authority_quarantine(oracle_log)
      }
    }
  end

  defp carrier_authority_bad_revocation(%Sim{} = sim, %Log{} = oracle_log) do
    resident = Sim.identity(sim, "resident")
    parent = resident_parent_delegation!(oracle_log, resident.pub)

    {bad_revoke, bad_revoke_op} = Sim.revoke(sim, "resident", parent.id)

    {bad_revoke, post_revoke_command_op} =
      bad_revoke
      |> Sim.sync_all()
      |> Sim.command("resident", :post, ["resident: post after unauthorized revoke"],
        cap: parent.id
      )

    final_log =
      bad_revoke
      |> Sim.sync_all()
      |> Sim.log("resident")

    authority_quarantine = authority_quarantine(final_log)

    unless [bad_revoke_op.id, "unauthorized_revoke"] in authority_quarantine do
      raise "expected bad revoke #{bad_revoke_op.id} to quarantine as unauthorized_revoke"
    end

    if Enum.any?(authority_quarantine, fn [id, _reason] -> id == post_revoke_command_op.id end) do
      raise "expected post after bad revoke #{post_revoke_command_op.id} to remain authority-honored"
    end

    unless "resident: post after unauthorized revoke" in Lattice.state(Matter, final_log).posts do
      raise "expected unauthorized revoke to leave delegation usable for a later post"
    end

    if state_bytes_b64(final_log) == state_bytes_b64(oracle_log) do
      raise "expected post after unauthorized revoke to change materialized state"
    end

    %{
      "delegationId" => parent.id,
      "revokeOp" => carrier_frame(bad_revoke_op),
      "postRevokeCommandOp" => carrier_frame(post_revoke_command_op),
      "authorityQuarantine" => authority_quarantine,
      "stateB64" => state_bytes_b64(final_log),
      "opIds" => final_log |> Log.op_ids() |> MapSet.to_list() |> Enum.sort()
    }
  end

  defp carrier_authority_unsound_grant(%Sim{} = sim, %Log{} = oracle_log) do
    resident = Sim.identity(sim, "resident")
    clerk = Sim.identity(sim, "clerk")
    parent = resident_parent_delegation!(oracle_log, resident.pub)

    delegation =
      Delegation.new(resident, Sim.replica(sim), clerk.pub,
        ops: [:close_matter],
        roles: [:clerk],
        parent_id: parent.id
      )

    op =
      Op.new(
        resident,
        Sim.replica(sim),
        Log.frontier(oracle_log),
        :authority,
        {:grant, delegation}
      )

    unsound_log = Log.append!(oracle_log, op)
    authority_quarantine = authority_quarantine(unsound_log)

    unless [op.id, "not_attenuated"] in authority_quarantine do
      raise "expected authority-unsound grant #{op.id} to quarantine as not_attenuated"
    end

    %{
      "carrierOp" => carrier_frame(op),
      "parentDelegationId" => parent.id,
      "authorityQuarantine" => authority_quarantine
    }
  end

  defp carrier_authority_revocation(%Sim{} = sim, %Log{} = oracle_log) do
    resident = Sim.identity(sim, "resident")
    parent = resident_parent_delegation!(oracle_log, resident.pub)
    pre_revoke_command = resident_pre_revoke_command!(oracle_log, parent.id)

    baseline_quarantine = authority_quarantine(oracle_log)

    if Enum.any?(baseline_quarantine, fn [id, _reason] -> id == pre_revoke_command.id end) do
      raise "expected pre-revoke command #{pre_revoke_command.id} to be authority-honored"
    end

    {revoked, revoke_op} = Sim.revoke(sim, "clerk", parent.id)

    {revoked, revoked_command_op} =
      revoked
      |> Sim.sync_all()
      |> Sim.command("resident", :post, ["resident: attempted after revocation"], cap: parent.id)

    final_log =
      revoked
      |> Sim.sync_all()
      |> Sim.log("resident")

    authority_quarantine = authority_quarantine(final_log)

    unless [revoked_command_op.id, "revoked_capability"] in authority_quarantine do
      raise "expected revoked-cap command #{revoked_command_op.id} to quarantine as revoked_capability"
    end

    if Enum.any?(authority_quarantine, fn [id, _reason] -> id == revoke_op.id end) do
      raise "expected clerk-authored revoke #{revoke_op.id} to remain authority-honored"
    end

    unless state_bytes_b64(final_log) == state_bytes_b64(oracle_log) do
      raise "expected revocation fixture to leave materialized state unchanged"
    end

    %{
      "delegationId" => parent.id,
      "preRevokeCommandId" => pre_revoke_command.id,
      "revokeOp" => carrier_frame(revoke_op),
      "revokedCommandOp" => carrier_frame(revoked_command_op),
      "authorityQuarantine" => authority_quarantine,
      "stateB64" => state_bytes_b64(final_log),
      "opIds" => final_log |> Log.op_ids() |> MapSet.to_list() |> Enum.sort()
    }
  end

  defp resident_parent_delegation!(%Log{} = log, resident_pub) do
    log
    |> Log.topo_ops()
    |> Enum.find_value(fn
      %Op{kind: :authority, body: {:grant, %Delegation{} = delegation}} ->
        if delegation.audience == resident_pub and MapSet.member?(delegation.ops, :post) and
             not MapSet.member?(delegation.ops, :close_matter) do
          delegation
        end

      _op ->
        nil
    end)
    |> case do
      %Delegation{} = delegation -> delegation
      nil -> raise "missing resident parent delegation for authority-unsound grant vector"
    end
  end

  defp resident_pre_revoke_command!(%Log{} = log, delegation_id) do
    log
    |> Log.topo_ops()
    |> Enum.find(fn
      %Op{kind: :command, cap: ^delegation_id, body: {:post, ["resident: posted while offline"]}} ->
        true

      _op ->
        false
    end)
    |> case do
      %Op{} = op -> op
      nil -> raise "missing pre-revoke resident command for revocation vector"
    end
  end

  defp carrier_base_sim do
    sim = Sim.new(Matter, @carrier_replica, @carrier_realms, seed: @carrier_seed)

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {sim, _grant} =
      Sim.grant(sim, "clerk", "resident", ops: [:admit, :post, :set_summary, :set_title])

    sim = Sim.sync_all(sim)
    {sim, _} = Sim.command(sim, "clerk", :admit, ["clerk"])
    {sim, _} = Sim.command(sim, "clerk", :admit, ["resident"])
    Sim.sync_all(sim)
  end

  defp carrier_diverge(%Sim{} = sim, "clerk") do
    {sim, _} = Sim.command(sim, "clerk", :set_summary, ["Leaning approve (clerk edit)"])
    {sim, _} = Sim.command(sim, "clerk", :post, ["clerk: hearing Tuesday 6pm"])
    {sim, _} = Sim.command(sim, "clerk", :close_matter, [])

    {sim, _} =
      Sim.transfer(sim, "clerk", "resident", :clerk,
        at_tick: 1,
        ops: [:close_matter, :reopen_matter]
      )

    {sim, _} = Sim.command(sim, "clerk", :reopen_matter, [])
    sim
  end

  defp carrier_diverge(%Sim{} = sim, "resident") do
    {sim, _} = Sim.command(sim, "resident", :set_summary, ["Needs traffic study"])
    {sim, _} = Sim.command(sim, "resident", :post, ["resident: posted while offline"])
    sim
  end

  defp carrier_endpoint(realm) do
    identity = Lattice.Identity.from_seed(realm, @carrier_seed)

    %{
      "realm" => realm,
      "sessionPubkey" => Base.encode64(identity.pub),
      "sessionSeed" => @carrier_seed
    }
  end

  defp carrier_realm_by_pubkey(realms) do
    Map.new(realms, fn {pub, realm} -> {Base.encode64(pub), realm} end)
  end

  # Every emitted carrier frame goes through here: an atom or delegation name outside the
  # closed wire vocabulary would be refused by every peer, so the export fails instead.
  defp carrier_frame(%Op{} = op) do
    case CarrierWire.encode_op_checked(op) do
      {:ok, frame} ->
        frame

      {:error, :unportable_integer} ->
        raise ArgumentError, "carrier frame #{op.id} carries a lease above 2^53-1"

      {:error, _reason} ->
        frame = CarrierWire.encode_op(op)

        name =
          [frame["body"], frame["cap"]]
          |> frame_names()
          |> Enum.find(&(not WireVocabulary.known?(&1)))

        raise ArgumentError,
              "carrier frame #{op.id} names #{inspect(name)}, which is not in " <>
                "Lattice.Carrier.WireVocabulary.names/0"
    end
  end

  defp frame_names(["atom", name]) when is_binary(name), do: [name]

  defp frame_names(["delegation", %{"ops" => ops, "roles" => roles}]), do: ops ++ roles

  defp frame_names(terms) when is_list(terms), do: Enum.flat_map(terms, &frame_names/1)

  defp frame_names(%{} = map), do: map |> Map.values() |> frame_names()

  defp frame_names(_other), do: []

  defp carrier_ops(%Log{} = log) do
    log
    |> Log.topo_ops()
    |> Enum.map(&carrier_frame/1)
  end

  defp canonical_ops(%Log{} = log) do
    log
    |> Log.topo_ops()
    |> Enum.map(fn %Op{} = op ->
      %{
        "id" => op.id,
        "suite" => Canonical.suite(),
        "bytesHex" => op |> Op.canonical_encoding() |> Base.encode16(case: :lower),
        "hash" => Op.recompute_id(op)
      }
    end)
  end

  defp township_random(seed) do
    sim =
      Sim.new(Matter, "replica:matter:random-#{seed}", @random_realms,
        seed: "township:random:#{seed}"
      )

    {sim, _genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: 3}}
      )

    {sim, _resident_grant} =
      Sim.grant(sim, "clerk", "resident",
        ops: [:admit, :remove_member, :post, :set_summary, :set_title]
      )

    {sim, _neighbor_grant} =
      Sim.grant(sim, "clerk", "neighbor",
        ops: [:admit, :remove_member, :post, :set_summary, :set_title]
      )

    sim = Sim.sync_all(sim)

    sim =
      Enum.reduce(@random_realms, sim, fn realm, acc ->
        acc |> Sim.command(realm, :admit, [realm]) |> elem(0)
      end)

    sim =
      seed
      |> random_actions(10)
      |> Enum.reduce(sim, &apply_random_action/2)
      |> heal_all()
      |> Sim.sync_all()

    %{
      name: "township_random_#{seed}",
      kind: "randomized",
      seed: seed,
      log: Sim.log(sim, "clerk"),
      realms: realm_index(sim),
      perspectives: []
    }
  end

  defp random_actions(seed, count) do
    rand_state = :rand.seed_s(:exsss, {seed, seed * 2 + 1, seed * 3 + 2})

    1..count
    |> Enum.map_reduce(rand_state, fn step, state ->
      {kind, state} =
        choose([:post, :summary, :title, :admit, :remove, :partition, :heal, :sync], state)

      case kind do
        :post ->
          {realm, state} = choose(@random_realms, state)
          {{:post, realm, "p#{seed}-#{step}"}, state}

        :summary ->
          {realm, state} = choose(@random_realms, state)
          {{:summary, realm, "summary #{seed}.#{step}"}, state}

        :title ->
          {realm, state} = choose(@random_realms, state)
          {{:title, realm, "Matter #{seed}.#{step}"}, state}

        :admit ->
          {realm, state} = choose(@random_realms, state)
          {{:admit, realm, "guest-#{seed}-#{step}"}, state}

        :remove ->
          {realm, state} = choose(@random_realms, state)
          {{:remove, realm, "guest-#{seed}-#{rem(step + seed, count) + 1}"}, state}

        kind when kind in [:partition, :heal, :sync] ->
          {a, b, state} = random_pair(state)
          {{kind, a, b}, state}
      end
    end)
    |> elem(0)
  end

  defp choose(list, state) do
    {idx, state} = :rand.uniform_s(length(list), state)
    {Enum.at(list, idx - 1), state}
  end

  defp random_pair(state) do
    {a, state} = choose(@random_realms, state)
    {b, state} = choose(@random_realms -- [a], state)
    {a, b, state}
  end

  defp apply_random_action({:post, realm, text}, sim),
    do: sim |> Sim.command(realm, :post, [text]) |> elem(0)

  defp apply_random_action({:summary, realm, text}, sim),
    do: sim |> Sim.command(realm, :set_summary, [text]) |> elem(0)

  defp apply_random_action({:title, realm, text}, sim),
    do: sim |> Sim.command(realm, :set_title, [text]) |> elem(0)

  defp apply_random_action({:admit, realm, member}, sim),
    do: sim |> Sim.command(realm, :admit, [member]) |> elem(0)

  defp apply_random_action({:remove, realm, member}, sim),
    do: sim |> Sim.command(realm, :remove_member, [member]) |> elem(0)

  defp apply_random_action({:partition, a, b}, sim), do: Sim.partition(sim, a, b)
  defp apply_random_action({:heal, a, b}, sim), do: Sim.heal(sim, a, b)
  defp apply_random_action({:sync, a, b}, sim), do: Sim.sync(sim, a, b)

  defp heal_all(sim) do
    Enum.reduce(@random_realms, sim, fn a, acc ->
      Enum.reduce(@random_realms, acc, fn b, acc2 ->
        if a < b, do: Sim.heal(acc2, a, b), else: acc2
      end)
    end)
  end

  defp to_vector(%{name: name, log: log, realms: realms, perspectives: perspectives} = scenario) do
    module = Map.get(scenario, :module, Matter)
    ops = Enum.map(Log.topo_ops(log), &op_json(module, &1, realms))

    quarantine =
      module
      |> Authority.analyze(log)
      |> Map.fetch!(:quarantine)
      |> MapSet.to_list()
      |> Enum.sort()

    winners = winners(module, ops, MapSet.new(quarantine))

    expected =
      %{
        "state" => state_json(module, log, realms),
        "quarantine" => quarantine,
        "winners" => winners
      }
      |> maybe_put("authorityQuarantine", Map.get(scenario, :authorityQuarantine))

    %{
      "generatedBy" => "Lattice.Sim",
      "scenario" => name,
      "schema" => schema_json(module),
      "ops" => ops,
      "expectAtFullFrontier" => expected,
      "expectAtFrontier" =>
        Enum.map(perspectives, fn perspective ->
          %{
            "include" => perspective.log |> Log.op_ids() |> MapSet.to_list() |> Enum.sort(),
            "state" => state_json(module, perspective.log, realms),
            "note" => perspective.name
          }
        end),
      "perspectives" =>
        Enum.map(perspectives, fn perspective ->
          %{
            "name" => perspective.name,
            "include" => perspective.log |> Log.op_ids() |> MapSet.to_list() |> Enum.sort()
          }
        end)
    }
    |> maybe_put("scenarioKind", Map.get(scenario, :kind))
    |> maybe_put("seed", Map.get(scenario, :seed))
    |> maybe_put("replica", Map.get(scenario, :replica))
    |> maybe_put("realmByPubkey", Map.get(scenario, :realmByPubkey))
    |> maybe_put("oracleCarrierOps", Map.get(scenario, :oracleCarrierOps))
    |> maybe_put("canonicalOps", Map.get(scenario, :canonicalOps))
    |> maybe_put("treehouseObservation", Map.get(scenario, :treehouseObservation))
    |> maybe_put("successionOperationId", Map.get(scenario, :successionOperationId))
    |> maybe_put("tickProvenance", Map.get(scenario, :tickProvenance))
    |> maybe_put("witnessedRecovery", Map.get(scenario, :witnessedRecovery))
    |> maybe_put("genesisProjection", Map.get(scenario, :genesisProjection))
    |> maybe_put("capabilityCase", Map.get(scenario, :capabilityCase))
    |> maybe_put("applicationPolicyCase", Map.get(scenario, :applicationPolicyCase))
    |> maybe_put("commandNames", Map.get(scenario, :commandNames))
    |> maybe_put("commandTable", Map.get(scenario, :commandTable))
    |> then(Map.get(scenario, :transform, &Function.identity/1))
  end

  defp to_vector(%{carrier?: true} = scenario) do
    ops = Enum.map(Log.topo_ops(scenario.oracleLog), &op_json(Matter, &1, scenario.realms))

    quarantine =
      Matter
      |> Authority.analyze(scenario.oracleLog)
      |> Map.fetch!(:quarantine)
      |> MapSet.to_list()
      |> Enum.sort()

    %{
      "generatedBy" => "Lattice.Sim",
      "scenario" => scenario.name,
      "scenarioKind" => scenario.kind,
      "schema" => scenario.schema,
      "ops" => ops,
      "expectAtFullFrontier" => %{
        "state" => state_json(scenario.oracleLog, scenario.realms),
        "quarantine" => quarantine,
        "winners" => winners(Matter, ops, MapSet.new(quarantine))
      },
      "expectAtFrontier" => [],
      "perspectives" => [],
      "replica" => scenario.replica,
      "client" => scenario.client,
      "peer" => scenario.peer,
      "realmByPubkey" => scenario.realmByPubkey,
      "clientBaseCarrierOps" => scenario.clientBaseCarrierOps,
      "clientDivergedCarrierOps" => scenario.clientDivergedCarrierOps,
      "peerDivergedCarrierOps" => scenario.peerDivergedCarrierOps,
      "oracleCarrierOps" => scenario.oracleCarrierOps,
      "canonicalOps" => scenario.canonicalOps,
      "authorityUnsoundGrant" => scenario.authorityUnsoundGrant,
      "authorityRevocation" => scenario.authorityRevocation,
      "authorityBadRevocation" => scenario.authorityBadRevocation,
      "expectAfterSync" => scenario.expectAfterSync
    }
  end

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, key, value), do: Map.put(map, key, value)

  defp witnessed_claim_json(claim) do
    %{
      "version" => claim.version,
      "replica" => claim.replica,
      "role" => Atom.to_string(claim.role),
      "holderPubkey" => Base.encode64(claim.holder),
      "holderEpoch" => claim.holder_epoch,
      "successorPubkey" => Base.encode64(claim.successor),
      "policyId" => claim.policy_id
    }
  end

  defp witnessed_policy_json(policy) do
    %{
      "mode" => Atom.to_string(policy.mode),
      "version" => policy.version,
      "witnessPubkeys" => Enum.map(policy.witnesses, &Base.encode64/1),
      "threshold" => policy.threshold
    }
  end

  defp schema_json, do: schema_json(Matter)

  defp schema_json(Matter) do
    %{
      "name" => "Township.Matter",
      "fields" => %{
        "title" => %{"merge" => "lww", "default" => ""},
        "summary" => %{"merge" => "lww", "default" => ""},
        "posts" => %{"merge" => "causal_list"},
        "members" => %{"merge" => "or_set"},
        "clerk" => %{"authority" => "clerk"},
        "clerk_locked" => %{"merge" => "lww", "gatedBy" => "clerk", "default" => false}
      }
    }
  end

  defp schema_json(Tool) do
    %{
      "name" => "Toolshed.Tool",
      "fields" => %{
        "description" => %{"merge" => "lww", "default" => ""},
        "condition_notes" => %{"merge" => "causal_list"},
        "custody" => %{"authority" => "custody"},
        "holder" => %{"merge" => "lww", "gatedBy" => "custody", "default" => nil}
      },
      # ADR 0007: commands whose validity carries the co-signed consent conjunct.
      "consentCommands" => ["custody_transfer"]
    }
  end

  defp schema_json(DualAuthorityFixture) do
    %{
      "name" => "DualAuthorityFixture",
      "fields" => %{
        "clerk" => %{"authority" => "clerk"},
        "clerk_locked" => %{"merge" => "lww", "gatedBy" => "clerk", "default" => false},
        "mayor" => %{"authority" => "mayor"},
        "mayor_locked" => %{"merge" => "lww", "gatedBy" => "mayor", "default" => false}
      }
    }
  end

  defp schema_json(PolicyFixture) do
    %{
      "name" => "PolicyFixture",
      "fields" => %{
        "events" => %{"merge" => "causal_list"}
      }
    }
  end

  defp schema_json(module) when module in [Treehouse.Space, Treehouse.Thread] do
    fields =
      Map.new(module.__lattice_fields__(), fn
        {field, %{kind: :authority, role: role, default: default}} ->
          {Atom.to_string(field),
           %{"merge" => "lww", "gatedBy" => Atom.to_string(role), "default" => default}}

        {field, %{crdt: crdt, default: default}} ->
          spec = %{"merge" => Atom.to_string(crdt)}

          {Atom.to_string(field),
           if(crdt == :lww, do: Map.put(spec, "default", default), else: spec)}
      end)

    roles =
      Map.new(authority_roles(module), fn role ->
        {Atom.to_string(role), %{"authority" => Atom.to_string(role)}}
      end)

    %{"name" => module |> Module.split() |> Enum.join("."), "fields" => Map.merge(fields, roles)}
  end

  defp op_json(module, %Op{} = op, realms) when module in [Treehouse.Space, Treehouse.Thread] do
    {command, args} =
      case op.body do
        {cmd, args} when op.kind == :command and is_list(args) -> {Atom.to_string(cmd), args}
        _ -> {payload_json(module, op, realms).command, nil}
      end

    effects = treehouse_effects(module, op, realms)

    first =
      List.first(effects) || %{"field" => "__authority", "mutation" => "write", "value" => nil}

    Map.merge(first, %{
      "id" => op.id,
      "replica" => op.replica,
      "deps" => op.deps,
      "kind" => Atom.to_string(op.kind),
      "author" => realm_for_pub(realms, op.author),
      "authorPubkey" => Base.encode64(op.author),
      "hash" => op.id,
      "cap" => op.cap,
      "command" => command,
      "commandArgs" => args,
      "effects" => effects
    })
  end

  defp op_json(module, %Lattice.Op{} = op, realms) do
    payload = payload_json(module, op, realms)

    %{
      "id" => op.id,
      "deps" => op.deps,
      "kind" => Atom.to_string(op.kind),
      "author" => realm_for_pub(realms, op.author),
      "field" => payload.field,
      "mutation" => payload.mutation,
      "value" => payload.value,
      "hash" => op.id,
      "command" => payload.command
    }
  end

  defp treehouse_effects(module, %Op{kind: :command, body: {command, args}}, _realms) do
    case Lattice.Replica.command_effects(module, command, args) do
      {:ok, effects} ->
        Enum.map(effects, fn
          {field, {:edit, target, value}} ->
            %{
              "field" => Atom.to_string(field),
              "mutation" => "edit",
              "value" => %{"target" => target, "value" => value}
            }

          {field, {mutation, value}} ->
            %{
              "field" => Atom.to_string(field),
              "mutation" => Atom.to_string(mutation),
              "value" => value
            }
        end)

      {:error, _} ->
        []
    end
  end

  defp treehouse_effects(module, %Op{kind: :authority, body: {:genesis, delegation, _}}, realms) do
    for role <- Enum.sort(authority_roles(module)),
        MapSet.member?(delegation.roles, role),
        do: %{
          "field" => Atom.to_string(role),
          "mutation" => "write",
          "value" => realm_for_pub(realms, delegation.audience)
        }
  end

  defp treehouse_effects(module, op, realms) do
    payload = payload_json(module, op, realms)
    [%{"field" => payload.field, "mutation" => payload.mutation, "value" => payload.value}]
  end

  # ADR 0007: the transfer's holder write projects the recipient's realm name;
  # the request id and consent signature are validity evidence, not state.
  defp payload_json(
         _module,
         %Lattice.Op{kind: :command, body: {:custody_transfer, [to_pub, _request, _consent]}},
         realms
       ) do
    %{
      field: "holder",
      mutation: "write",
      value: realm_for_pub(realms, to_pub),
      command: "custody_transfer"
    }
  end

  defp payload_json(module, %Lattice.Op{kind: :command, body: {cmd, args}}, _realms) do
    case module.__apply_command__(cmd, args) do
      [{field, mutation} | _] ->
        %{
          field: field_name(field),
          mutation: mutation_name(mutation),
          value: mutation_value(mutation),
          command: Atom.to_string(cmd)
        }

      [] ->
        neutral_payload(Atom.to_string(cmd))
    end
  rescue
    ArgumentError -> neutral_payload("malformed_command")
  end

  defp payload_json(
         module,
         %Lattice.Op{kind: :authority, body: {:genesis, %Delegation{} = deleg, _policies}},
         realms
       ) do
    case Enum.find(authority_roles(module), &MapSet.member?(deleg.roles, &1)) do
      nil ->
        neutral_payload("genesis")

      role ->
        %{
          field: Atom.to_string(role),
          mutation: "write",
          value: realm_for_pub(realms, deleg.issuer),
          command: "genesis #{role}"
        }
    end
  end

  defp payload_json(
         _module,
         %Lattice.Op{kind: :authority, body: {:transfer, role, %Delegation{} = deleg, _tick}},
         realms
       )
       when is_atom(role) do
    %{
      field: Atom.to_string(role),
      mutation: "write",
      value: realm_for_pub(realms, deleg.audience),
      command: "transfer #{role}"
    }
  end

  defp payload_json(
         _module,
         %Lattice.Op{kind: :authority, body: {:succeed, role, %Delegation{} = deleg, _tick}},
         realms
       )
       when is_atom(role) do
    %{
      field: Atom.to_string(role),
      mutation: "write",
      value: realm_for_pub(realms, deleg.audience),
      command: "succeed #{role}"
    }
  end

  defp payload_json(
         _module,
         %Lattice.Op{kind: :authority, body: {:grant, %Delegation{} = deleg}},
         realms
       ) do
    neutral_payload("grant #{realm_for_pub(realms, deleg.audience)}")
  end

  defp payload_json(_module, %Lattice.Op{kind: :authority, body: {:revoke, id}}, _realms) do
    neutral_payload(if(printable_id?(id), do: "revoke #{id}", else: "revoke"))
  end

  defp payload_json(_module, %Lattice.Op{kind: kind}, _realms),
    do: neutral_payload(Atom.to_string(kind))

  defp printable_id?(id), do: is_binary(id) and String.valid?(id)

  defp authority_roles(module) do
    for {_field, %{kind: :authority, role: role}} <- module.__lattice_fields__(), do: role
  end

  defp neutral_payload(command) do
    %{field: "__authority", mutation: "write", value: nil, command: command}
  end

  defp mutation_name({name, _value}), do: Atom.to_string(name)
  defp mutation_value({_name, value}), do: value

  defp field_name(:clerk_locked?), do: "clerk_locked"
  defp field_name(field), do: Atom.to_string(field)

  defp state_json(log, realms), do: state_json(Matter, log, realms)

  @doc false
  def state_json(Matter, log, realms) do
    state = Lattice.state(Matter, log)

    %{
      "title" => state.title,
      "summary" => state.summary,
      "posts" => state.posts,
      "members" => state.members,
      "clerk" => Matter |> Authority.holder(log, :clerk) |> then(&realm_for_pub(realms, &1)),
      "clerk_locked" => state.clerk_locked?
    }
  end

  def state_json(Tool, log, realms) do
    state = Lattice.state(Tool, log)

    %{
      "description" => state.description,
      "condition_notes" => state.condition_notes,
      "custody" => Tool |> Authority.holder(log, :custody) |> then(&realm_for_pub(realms, &1)),
      "holder" => realm_for_pub(realms, state.holder)
    }
  end

  def state_json(DualAuthorityFixture, log, realms) do
    state = Lattice.state(DualAuthorityFixture, log)

    %{
      "clerk" =>
        DualAuthorityFixture
        |> Authority.holder(log, :clerk)
        |> then(&realm_for_pub(realms, &1)),
      "clerk_locked" => state.clerk_locked?,
      "mayor" =>
        DualAuthorityFixture
        |> Authority.holder(log, :mayor)
        |> then(&realm_for_pub(realms, &1)),
      "mayor_locked" => state.mayor_locked?
    }
  end

  def state_json(PolicyFixture, log, _realms) do
    state = Lattice.state(PolicyFixture, log)
    %{"events" => state.events}
  end

  def state_json(module, log, realms) when module in [Treehouse.Space, Treehouse.Thread] do
    state =
      Map.new(Lattice.state(module, log), fn {field, value} -> {Atom.to_string(field), value} end)

    Enum.reduce(authority_roles(module), state, fn role, acc ->
      Map.put(
        acc,
        Atom.to_string(role),
        realm_for_pub(realms, Authority.holder(module, log, role))
      )
    end)
  end

  defp state_bytes_b64(%Log{} = log) do
    Matter
    |> Lattice.state(log)
    |> :erlang.term_to_binary([:deterministic, {:minor_version, 2}])
    |> Base.encode64()
  end

  defp authority_quarantine(%Log{} = log), do: authority_quarantine(Matter, log)

  defp authority_quarantine(module, %Log{} = log) do
    module
    |> Authority.analyze(log)
    |> Map.fetch!(:reasons)
    |> Enum.map(fn {id, reason} -> [id, Atom.to_string(reason)] end)
    |> Enum.sort()
  end

  defp winner_fields(Matter), do: ["title", "summary", "clerk", "clerk_locked"]
  defp winner_fields(Tool), do: ["description", "custody", "holder"]

  defp winner_fields(DualAuthorityFixture),
    do: ["clerk", "clerk_locked", "mayor", "mayor_locked"]

  # `events` is causal_list-only (no lww/authority field), so there is no
  # single "winning" write to report -- matches how `posts`/`condition_notes`
  # are excluded from `winner_fields(Matter)`/`winner_fields(Tool)`.
  defp winner_fields(PolicyFixture), do: []

  defp winner_fields(module) when module in [Treehouse.Space, Treehouse.Thread] do
    schema_json(module)["fields"]
    |> Enum.filter(fn {_field, spec} ->
      spec["merge"] == "lww" or Map.has_key?(spec, "authority")
    end)
    |> Enum.map(&elem(&1, 0))
  end

  defp winners(module, ops, quarantine) do
    by_id = Map.new(ops, &{&1["id"], &1})

    effect_ops =
      Enum.flat_map(ops, fn op ->
        case Map.fetch(op, "effects") do
          {:ok, effects} -> Enum.map(effects, &Map.merge(op, &1))
          :error -> [op]
        end
      end)

    fields = schema_json(module)["fields"]

    for field <- winner_fields(module), into: %{} do
      winner =
        effect_ops
        # As in `Lattice.Reduce`, an authority op moves a role holder and writes no other field.
        |> Enum.reject(
          &(MapSet.member?(quarantine, &1["id"]) or
              (&1["kind"] == "authority" and not is_map_key(fields[field], "authority")))
        )
        |> Enum.filter(&(&1["field"] == field and &1["mutation"] == "write"))
        |> Enum.max_by(&{depth(&1["id"], by_id, %{}), &1["id"]}, fn -> nil end)

      {field, winner && winner["id"]}
    end
  end

  defp depth(id, by_id, cache) do
    case Map.fetch(cache, id) do
      {:ok, depth} ->
        depth

      :error ->
        deps = by_id |> Map.fetch!(id) |> Map.fetch!("deps")

        if deps == [] do
          0
        else
          deps
          |> Enum.filter(&Map.has_key?(by_id, &1))
          |> Enum.map(&depth(&1, by_id, cache))
          |> Enum.max(fn -> -1 end)
          |> Kernel.+(1)
        end
    end
  end

  defp realm_index(%Sim{realms: realms}) do
    Map.new(realms, fn {realm, identity} -> {identity.pub, realm} end)
  end

  defp realm_for_pub(_realms, nil), do: nil

  defp realm_for_pub(realms, pub) do
    Map.get_lazy(realms, pub, fn -> Lattice.Identity.fingerprint(pub) end)
  end
end
