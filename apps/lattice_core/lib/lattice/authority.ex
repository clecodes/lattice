defmodule Lattice.Authority do
  @moduledoc """
  In-log delegation and serialized-authority analysis.

  This is the deterministic judge that every realm runs over its log to decide,
  identically, which ops are *honored* and which are *quarantined*. It depends only
  on the op set and its causal DAG, so all realms agree (property d).

  ## Authority ops (`kind: :authority`)

    * `{:genesis, delegation, policies}` — root self-grant + succession policies
    * `{:grant, delegation}`             — capability delegation to another realm
    * `{:transfer, role, delegation, at_tick}` — current holder hands a role on
    * `{:succeed, role, delegation, at_tick}`   — designated successor claims a
      role after the holder has been dormant past the threshold
    * `{:revoke, delegation_id}`         — revoke a delegation (and citations of it)
    * `{:heartbeat, role, at_tick}`      — holder liveness signal (resets dormancy)
    * `{:beacon, epoch}`                 — root-signed logical tick (plan 149)
    * `{:beacon, epoch, certificate}`    — bounded witness-authorized logical tick (plan 179);
      leases lapse when a valid beacon passes their `expires_epoch`

  ## Rules enforced

    * **Cap-gated append** (behavior 5): a `:command` op must cite (`op.cap`) a
      delegation that is valid, causally visible, conferring the command, addressed
      to the author, and not revoked-as-of the op.
    * **Serialized authority** (behaviors 6–9): an op mutating an `authority:` field
      is honored only if its author is the role holder *at the op's causal position*
      and no valid holder-change moved the role away concurrently. Concurrent
      transfers by one holder resolve by canonical order — the first wins, the rest
      are quarantined as a `:double_transfer` anomaly.
    * **Stale holder** (behaviors 8, 15): a command by a holder who has been
      superseded by a holder-change it never saw is `:stale_holder`-quarantined.
    * **Revocation** (behavior 10): ops citing a revoked delegation that are not
      causally before the revoke are quarantined.
    * **Revocation authority**: a revoke op is honored only from the delegation
      issuer or replica root; other revoke ops are quarantined as
      `:unauthorized_revoke` and do not revoke the delegation.
    * **Delegation leases** (plan 149): a delegation may carry `expires_epoch`; an
      op citing a chain with a lapsed lease — a valid beacon with a greater epoch
      exists that the op is not causally before — is quarantined `:lease_expired`.
      Root beacons and opt-in threshold-certified witness beacons are strictly
      monotonic in their causal ancestry; witness claims bind the op's actual author
      and dependencies under its ancestral root-pinned policy. Violators quarantine as
      `:unauthorized_beacon` / `:stale_beacon` and confer no lapse; witnessed epochs
      beyond the fixed portable horizon are structurally `:malformed_term`.
      Renewal is a fresh delegation with a
      later lease, never an in-place mutation.
    * **Application-policy causal context** (plan 158): after `cap_ok` and
      `authority_ok`, a command op is judged by the replica's
      `command_op_status/3`, given `visible_ids` plus a `context` of
      `visible_ops`/`verdicts` and the already-validated `valid_beacons`, all
      restricted to exactly the op's causal past and built in causal/canonical
      order — so the callback can require honored evidence without ever seeing
      a concurrent/future op or its own not-yet-decided verdict.
      `command_op_status/2` remains a legacy compatibility target: the default
      `/3` calls it with `visible_ids`.
      `analyze_with_beacon_evidence/2` exposes the same globally accepted beacon
      source set. `analyze_with_records/2` adds the honored role-acquisition
      records from that same pass. Consumers must establish causal visibility
      before applying either to an operation; the evidence lists grant no
      authority.
    * **Full-frontier command conflicts** (plan 158): once every op's
      individual verdict is final, `command_conflicts/3` runs one pass over
      the complete structurally accepted DAG and may declare deterministic
      losers among ops this analysis individually honored (e.g. two
      concurrent claims on the same key). Loser reasons apply last and can
      never resurrect an individually denied op; because analysis is
      recomputed from the current log on every call, a loser provisionally
      honored under a partial frontier is naturally reclassified once a
      canonically earlier concurrent winner syncs in.

  Quarantined ops stay in the log and are reported in `audit` (design invariant 4).
  """

  alias Lattice.Authority.{
    BeaconCertificate,
    Continuation,
    ContinuationCertificate,
    Delegation,
    SuccessionCertificate
  }

  alias Lattice.{Dag, Identity, Log, Op}

  # Separates a replica *name* from the root-key commitment bound into its id.
  @root_marker "#root:"
  @witnessed_beacon_horizon 9_007_199_254_740_991
  # Every key of a `%Delegation{}` (including `:__struct__`); the signature-check memo key.
  @delegation_keys Map.keys(Delegation.__struct__())

  @type analysis :: %{
          quarantine: MapSet.t(Op.id()),
          reasons: %{Op.id() => atom()},
          holders: %{atom() => Identity.pubkey() | nil},
          holder_epochs: %{atom() => %{holder: Identity.pubkey(), op_id: Op.id()}},
          policies: %{atom() => map()},
          audit: [map()],
          requests: [map()]
        }

  @typedoc "One beacon accepted by this analysis pass's existing beacon judge."
  @type valid_beacon_evidence :: %{
          required(:op_id) => Op.id(),
          required(:epoch) => non_neg_integer()
        }

  @typedoc "Accepted beacon records sorted by raw op-id bytes in ascending order."
  @type beacon_evidence :: [valid_beacon_evidence()]

  @typedoc """
  One honored role acquisition from this analysis pass's existing timeline.

  `at_tick` is omitted: it is author-asserted and untrusted. These records are
  judgment evidence, not a capability.
  """
  @type acquisition :: %{
          required(:op_id) => Op.id(),
          required(:holder) => Identity.pubkey(),
          required(:delegation_id) => String.t()
        }

  @typedoc "Honored acquisitions per role, oldest first. Empty list if none."
  @type acquisition_records :: %{atom() => [acquisition()]}

  @doc "Set of op ids excluded from reduction by authority rules."
  @spec quarantine(module(), Log.t()) :: MapSet.t(Op.id())
  def quarantine(module, %Log{} = log), do: analyze(module, log).quarantine

  @doc "Current holder pubkey of `role` in `log` (nil if none / never granted)."
  @spec holder(module(), Log.t(), atom()) :: Identity.pubkey() | nil
  def holder(module, %Log{} = log, role), do: Map.get(analyze(module, log).holders, role)

  @doc "Current holder and acquisition op id for `role` (nil if none)."
  @spec holder_epoch(module(), Log.t(), atom()) ::
          %{holder: Identity.pubkey(), op_id: Op.id()} | nil
  def holder_epoch(module, %Log{} = log, role),
    do: Map.get(analyze(module, log).holder_epochs, role)

  @doc "Honored acquisition records for `role`, oldest first (empty if none)."
  @spec acquisitions(module(), Log.t(), atom()) :: [acquisition()]
  def acquisitions(module, %Log{} = log, role) when is_atom(role) do
    {_analysis, _beacons, records} = do_analyze(module, log)
    Map.get(records, role, [])
  end

  @doc "Derive one continuation claim from complete, verified history and its exact current frontier."
  @spec continuation_review(
          module(),
          Log.t(),
          atom(),
          Identity.pubkey(),
          [Op.id()],
          Delegation.t()
        ) ::
          {:ok, map()} | {:error, atom()}
  def continuation_review(module, %Log{} = log, role, author, deps, %Delegation{} = delegation) do
    cond do
      Continuation.family(log.replica) == :unsupported ->
        {:error, :unsupported_authority_profile}

      Continuation.family(log.replica) == :legacy ->
        {:error, :unauthorized_continuation}

      deps != Log.frontier(log) ->
        {:error, :stale_verified_state}

      not verified_complete_log?(log) ->
        {:error, :invalid_verified_history}

      true ->
        continuation_review_from_log(module, log, role, author, deps, delegation)
    end
  rescue
    _ -> {:error, :invalid_verified_history}
  end

  @doc "Observe the selected root-authenticated continuation pin in complete retained history."
  @spec continuation_profile(Log.t()) :: {:ok, map()} | {:error, atom()}
  def continuation_profile(%Log{} = log) do
    with :ok <- bounded_verified(log) do
      continuation_profile_from_log(log)
    end
  rescue
    _ -> {:error, :invalid_verified_history}
  end

  @doc """
  Every root-authenticated continuation pin in complete retained history, in canonical
  order. A read-only projection of the judge's existing pin recognition: the same family
  gate, history verification and delegation validation as `continuation_profile/1`, with no
  pin selection. An unpinned log yields `{:ok, []}`.
  """
  @spec continuation_pins(Log.t()) ::
          {:ok, [%{op_id: String.t(), profile: map()}]} | {:error, atom()}
  def continuation_pins(%Log{} = log) do
    with :ok <- bounded_verified(log) do
      {_root, context} = continuation_context(log)
      {:ok, context.pins}
    end
  rescue
    _ -> {:error, :invalid_verified_history}
  end

  defp bounded_verified(log) do
    case Continuation.family(log.replica) do
      :legacy ->
        {:error, :unauthorized_continuation}

      :unsupported ->
        {:error, :unsupported_authority_profile}

      {:bounded, _} ->
        if verified_complete_log?(log), do: :ok, else: {:error, :invalid_verified_history}
    end
  end

  defp continuation_context(log) do
    ordered = Log.topo_ops(log)
    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)

    valid =
      validate_delegations(delegations, commitment, genesis_ids, succession_ids, log.replica)

    root = resolve_root(ordered, delegations, valid, commitment)
    {root, Continuation.context(log.replica, ordered, delegations, valid, root, [])}
  end

  defp continuation_profile_from_log(log) do
    {root, context} = continuation_context(log)

    case Continuation.select_pin(context, Log.op_ids(log)) do
      nil ->
        {:error, :continuation_not_configured}

      pin ->
        {:ok, profile_id} = ContinuationCertificate.profile_id(pin.profile)

        {:ok,
         %{
           replica: log.replica,
           root: root,
           profile_genesis: pin.op_id,
           profile_id: profile_id,
           profile: pin.profile,
           verified_frontier: Log.frontier(log)
         }}
    end
  end

  defp verified_complete_log?(log) do
    ops = Log.ops(log)
    reconstructed = Log.from_ops(log.replica, ops)

    log.referenced == reconstructed.referenced and
      match?({:ok, _}, Log.verified_quarantine(log)) and
      Enum.all?(ops, fn {id, op} ->
        id == op.id and op.replica == log.replica and Op.valid?(op) and
          Enum.all?(op.deps, &Map.has_key?(ops, &1))
      end) and length(Dag.topo_sort(ops)) == map_size(ops)
  end

  defp continuation_review_from_log(module, log, role, author, deps, delegation) do
    ordered = Log.topo_ops(log)
    ancestors = Dag.all_ancestors(Log.ops(log))
    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)

    valid =
      validate_delegations(delegations, commitment, genesis_ids, succession_ids, log.replica)

    root = resolve_root(ordered, delegations, valid, commitment)
    sources = collect_beacon_policy_sources(ordered, delegations, valid, root)
    {beacons, _} = collect_beacons(ordered, ancestors, root, sources)
    context = Continuation.context(log.replica, ordered, delegations, valid, root, beacons)

    timeline =
      build_role_timeline(
        role,
        ordered,
        ancestors,
        delegations,
        valid,
        collect_revokes(ordered, delegations, root),
        collect_policies(ordered, delegations, valid),
        context
      )

    proposed = struct(Op, replica: log.replica, author: author, deps: deps)
    anc = Log.op_ids(log)

    if role in MapSet.to_list(all_roles(module)) do
      with {:ok, claim} <-
             Continuation.review(context, proposed, role, delegation, timeline.acquires, anc),
           :ok <-
             Continuation.check_lease(
               delegation,
               claim.epoch,
               Continuation.select_pin(context, anc).profile.max_lease_epochs
             ) do
        {:ok,
         %{
           claim: claim,
           profile: Continuation.select_pin(context, anc).profile,
           verified_frontier: deps
         }}
      end
    else
      {:error, :unauthorized_continuation}
    end
  end

  @doc """
  Bind a replica *name* to its root public key, returning the replica id.

  Every op commits to its replica id (it is part of the signed/hashed encoding), so
  a bound id cryptographically pins *which* self-issued genesis is the legitimate
  root: a genesis forged by any other key cannot match the commitment, and `analyze`
  refuses to honor it. Names must not already contain the reserved `#root:` marker.
  """
  @spec bind_replica(String.t(), Identity.pubkey()) :: String.t()
  def bind_replica(name, root_pub) when is_binary(name) and is_binary(root_pub) do
    if String.contains?(name, @root_marker),
      do: raise(ArgumentError, "replica name already contains reserved #root: marker")

    name <> @root_marker <> root_tag(root_pub)
  end

  @doc "The valid root-key commitment carried by a bound replica id, or nil."
  @spec replica_commitment(String.t()) :: String.t() | nil
  def replica_commitment(replica) when is_binary(replica) do
    case root_commitment(replica) do
      tag when is_binary(tag) -> tag
      _unbound_or_malformed -> nil
    end
  end

  # A malformed claim must never share the permissive legacy-unbound sentinel.
  # All authority entry points use this discriminator through deleg_context/2.
  defp root_commitment(replica) do
    case String.split(replica, @root_marker) do
      [_unbound_name] ->
        nil

      [_name, tag] ->
        if Regex.match?(~r/\A[A-Za-z0-9_-]{43}\z/, tag), do: tag, else: :malformed_root_claim

      _repeated_marker ->
        :malformed_root_claim
    end
  end

  @doc "The replica's bound root public key (nil until a valid root genesis is present)."
  @spec root(Log.t()) :: Identity.pubkey() | nil
  def root(%Log{} = log) do
    ordered = Log.topo_ops(log)
    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)

    deleg_valid =
      validate_delegations(delegations, commitment, genesis_ids, succession_ids, log.replica)

    resolve_root(ordered, delegations, deleg_valid, commitment)
  end

  @doc """
  True if `log` carries a tombstone op authored by the replica's bound root.

  A tombstone is a privileged, irreversible kill switch, so — like every other
  authoritative op — it is honored only from the legitimate root. A tombstone
  forged by any other realm and synced in is ignored here and quarantined by
  `analyze` (`:unauthorized_tombstone`), not obeyed.
  """
  @spec tombstoned?(Log.t()) :: boolean()
  def tombstoned?(%Log{} = log) do
    case root(log) do
      nil ->
        false

      root_pub ->
        log
        |> Log.ops()
        |> Map.values()
        |> Enum.any?(&(&1.kind == :tombstone and &1.author == root_pub))
    end
  end

  # Collision-resistant commitment to a public key (full SHA-256, url-safe).
  defp root_tag(pub) when is_binary(pub) do
    :crypto.hash(:sha256, pub) |> Base.url_encode64(padding: false)
  end

  # A genesis is root-eligible when the replica is unbound (legacy) or its audience
  # matches the replica's root commitment.
  defp root_matches?(nil, _audience), do: true
  defp root_matches?(:malformed_root_claim, _audience), do: false
  # A non-binary audience (a malformed or forged genesis, row 289) matches no root
  # rather than raising in root_tag/1.
  defp root_matches?(commitment, audience) when is_binary(audience),
    do: root_tag(audience) == commitment

  defp root_matches?(_commitment, _audience), do: false

  # Replica root commitment plus delegation ids introduced by the two operations
  # that deliberately carry root-less self-issues.
  defp deleg_context(%Log{} = log, ordered) do
    {root_commitment(log.replica), genesis_deleg_ids(ordered), succession_deleg_ids(ordered)}
  end

  defp genesis_deleg_ids(ordered) do
    for %Op{kind: :authority} = op <- ordered,
        match?({:genesis, %Delegation{}, _}, op.body),
        into: MapSet.new() do
      {:genesis, %Delegation{id: id}, _} = op.body
      id
    end
  end

  defp succession_deleg_ids(ordered) do
    for %Op{kind: :authority} = op <- ordered,
        match?({:succeed, _, %Delegation{}, _}, op.body),
        into: MapSet.new() do
      {:succeed, _role, %Delegation{id: id}, _proof} = op.body
      id
    end
  end

  @doc """
  Verify a delegation chain in isolation (no log): each link's signature, the
  genesis self-issue, and attenuation along the chain. This is the proof the live
  path checks — the same delegations whose ids are cited by log ops.
  """
  @spec verify_chain([Delegation.t()], String.t()) :: :ok | {:error, atom()}
  def verify_chain([], _replica), do: {:error, :empty_chain}

  def verify_chain([genesis | _] = chain, replica) do
    cond do
      Continuation.family(replica) == :unsupported ->
        {:error, :unsupported_authority_profile}

      Enum.any?(chain, &(&1.replica != replica)) ->
        {:error, :wrong_replica}

      not (is_nil(genesis.parent_id) and genesis.issuer == genesis.audience) ->
        {:error, :bad_genesis}

      not root_matches?(root_commitment(replica), genesis.audience) ->
        {:error, :impostor_genesis}

      not Enum.all?(chain, &Delegation.valid_sig?/1) ->
        {:error, :bad_signature}

      not links_attenuate?(chain) ->
        {:error, :not_attenuated}

      true ->
        :ok
    end
  end

  defp links_attenuate?([_only]), do: true

  defp links_attenuate?([parent, child | rest]),
    do: Delegation.attenuates?(child, parent) and links_attenuate?([child | rest])

  @doc """
  True if `delegation_id` is admitted in `log` and valid (present, signatures + chain
  attenuation hold). The live path requires this so it cannot accept a chain the
  append path would never admit — keeping the two uses of one delegation in step.
  """
  @spec delegation_active?(Log.t(), String.t()) :: boolean()
  def delegation_active?(%Log{} = log, delegation_id) do
    ordered = Log.topo_ops(log)
    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)

    case Map.fetch(delegations, delegation_id) do
      {:ok, %{deleg: %Delegation{} = d}} ->
        Continuation.family(log.replica) != :unsupported and
          validate_delegation(
            d,
            delegations,
            commitment,
            genesis_ids,
            succession_ids,
            log.replica
          ) ==
            :ok and
          not expired?(log, delegation_id)

      _ ->
        false
    end
  end

  @doc """
  True if a valid beacon past a lease on `delegation_id`'s chain exists in
  `log` (plan 149, live-path check beside `revoked?/2`). Everything already on
  the log is "now" for the live path, so this ignores causal position — it asks
  whether the lease has lapsed at the current frontier.
  """
  @spec expired?(Log.t(), String.t()) :: boolean()
  def expired?(%Log{} = log, delegation_id) do
    ordered = Log.topo_ops(log)
    ancestors = Dag.all_ancestors(Log.ops(log))
    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)

    deleg_valid =
      validate_delegations(delegations, commitment, genesis_ids, succession_ids, log.replica)

    root = resolve_root(ordered, delegations, deleg_valid, commitment)
    beacon_policies = collect_beacon_policy_sources(ordered, delegations, deleg_valid, root)
    {beacons, _beacon_q} = collect_beacons(ordered, ancestors, root, beacon_policies)

    case Map.fetch(delegations, delegation_id) do
      {:ok, %{deleg: %Delegation{} = d}} ->
        d
        |> delegation_chain_links(delegations)
        |> Enum.any?(fn %Delegation{expires_epoch: expires} ->
          expires != nil and Enum.any?(beacons, fn %{epoch: epoch} -> epoch > expires end)
        end)

      _ ->
        false
    end
  end

  @doc """
  True if a valid revoke of `delegation_id`, or of an ancestor in its delegation chain,
  currently exists (live-path check). A valid revoke of a link is one authored by that
  link's issuer or by the replica root. An id the log carries no validly signed
  delegation for is not revoked.

  Same predicate as `analyze/2`: only an `:authority`-kind op revokes, so the live path and
  the carrier staging path agree with the judge about a command-shaped `{:revoke, id}` body.
  """
  @spec revoked?(Log.t(), String.t()) :: boolean()
  def revoked?(%Log{} = log, delegation_id) do
    ordered = Log.topo_ops(log)
    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)

    deleg_valid =
      validate_delegations(delegations, commitment, genesis_ids, succession_ids, log.replica)

    root = resolve_root(ordered, delegations, deleg_valid, commitment)

    case Map.fetch(delegations, delegation_id) do
      {:ok, %{deleg: %Delegation{} = d}} ->
        chain = MapSet.new(delegation_chain_ids(d, delegations))

        Enum.any?(ordered, fn op ->
          op.kind == :authority and
            match?({:revoke, _}, op.body) and
            MapSet.member?(chain, elem(op.body, 1)) and
            revoke_authorized?(op, elem(op.body, 1), delegations, root)
        end)

      _ ->
        false
    end
  end

  @doc "Full authority analysis for `log` interpreted by Replica `module`."
  @spec analyze(module(), Log.t()) :: analysis()
  def analyze(module, %Log{} = log) do
    {analysis, _beacons, _acquisitions} = do_analyze(module, log)
    analysis
  end

  @doc """
  Runs the ordinary authority analysis once and returns its unchanged result with
  the complete beacon records accepted by that same pass's existing beacon judge.

  The evidence is sorted by raw `op_id` bytes. It is global to `log`; it has not
  been filtered to an arbitrary operation's causal past. It is immutable judgment
  evidence, not a capability, authority grant, trust receipt, persistence claim,
  or proof that a particular operation observed a beacon.
  """
  @spec analyze_with_beacon_evidence(module(), Log.t()) :: {analysis(), beacon_evidence()}
  def analyze_with_beacon_evidence(module, %Log{} = log) do
    {analysis, beacons, _acquisitions} = do_analyze(module, log)
    {analysis, beacons}
  end

  @doc """
  Runs the ordinary authority analysis once and returns its unchanged result with
  the beacon records and the honored acquisition records from that same pass.

  Acquisition records are `{op_id, holder, delegation_id}` per role, oldest first.
  They are the judge's role-timeline acquires without author-asserted ticks. They
  are global to `log`, grant no capability, and are not proof that a later
  command observed the acquire. The analysis map is the same seven-key result
  as `analyze/2`.
  """
  @spec analyze_with_records(module(), Log.t()) ::
          {analysis(), beacon_evidence(), acquisition_records()}
  def analyze_with_records(module, %Log{} = log), do: do_analyze(module, log)

  @typedoc "One leased delegation as of the whole log (live-path view, like `expired?/2`)."
  @type lease :: %{
          delegation_id: String.t(),
          issuer: Identity.pubkey(),
          audience: Identity.pubkey(),
          expires_epoch: non_neg_integer(),
          expired?: boolean()
        }

  @typedoc "Read-only observation of a log's role chronology, beacons and leases (row 157)."
  @type observation :: %{
          chronology: acquisition_records(),
          beacons: %{valid: beacon_evidence(), max_epoch: non_neg_integer() | nil},
          leases: [lease()]
        }

  @doc """
  Read-only observation of the authority timeline in `log` (row 157).

  Returns, from one ordinary analysis pass of the judge:

    * `chronology` - the honored role acquisitions per role, oldest first, the
      same records `analyze_with_records/2` returns. Author-asserted ticks are
      omitted: they are untrusted and are not shown.
    * `beacons` - the beacons that pass accepted (`valid`, sorted by op id) and
      `max_epoch`, the highest accepted epoch anywhere on the log. It is global
      to the log, not per causal branch, and is not the epoch any one operation
      observed.
    * `leases` - every signature-valid delegation whose chain carries a lease,
      sorted by delegation id, with the tightest `expires_epoch` on its chain and
      `expired?`, exactly `expired?/2` (the live-path check).

  The view is global to the log and live-path. It changes no verdict, confers no
  capability or authority, and is not proof that a later operation saw any of it.
  """
  @spec observe(module(), Log.t()) :: observation()
  def observe(module, %Log{} = log) do
    {_analysis, beacons, records} = do_analyze(module, log)
    max_epoch = beacons |> Enum.map(& &1.epoch) |> Enum.max(fn -> nil end)

    %{
      chronology: records,
      beacons: %{valid: beacons, max_epoch: max_epoch},
      leases: observe_leases(log, beacons)
    }
  end

  @doc """
  `delegation_active?/2` for each of `delegation_ids`, from one pass over `log`
  (row 157).

  A read-only derived helper: each value equals `delegation_active?(log, id)`, but
  the delegation context and the accepted beacons are computed once for the whole
  batch instead of once per id. It changes no verdict and confers nothing.
  """
  @spec delegations_active(Log.t(), [String.t()]) :: %{String.t() => boolean()}
  def delegations_active(%Log{} = log, delegation_ids) when is_list(delegation_ids) do
    ordered = Log.topo_ops(log)
    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)
    supported? = Continuation.family(log.replica) != :unsupported

    {beacons, deleg_valid} =
      live_beacons(log, ordered, delegations, commitment, genesis_ids, succession_ids)

    # `deleg_valid` holds each collected delegation's validation verdict from
    # the same pass, so a requested id costs a lookup, not a second validation.
    Map.new(delegation_ids, fn id ->
      active? =
        case Map.fetch(delegations, id) do
          {:ok, %{deleg: %Delegation{} = d}} ->
            supported? and Map.fetch!(deleg_valid, id) == :ok and
              not chain_lapsed?(d, delegations, beacons)

          _ ->
            false
        end

      {id, active?}
    end)
  end

  # The beacons `expired?/2` accepts, computed once, with the delegation
  # verdicts they were judged against.
  defp live_beacons(log, ordered, delegations, commitment, genesis_ids, succession_ids) do
    ancestors = Dag.all_ancestors(Log.ops(log))

    deleg_valid =
      validate_delegations(delegations, commitment, genesis_ids, succession_ids, log.replica)

    root = resolve_root(ordered, delegations, deleg_valid, commitment)
    beacon_policies = collect_beacon_policy_sources(ordered, delegations, deleg_valid, root)
    {beacons, _beacon_q} = collect_beacons(ordered, ancestors, root, beacon_policies)
    {beacons, deleg_valid}
  end

  # `expired?/2`'s predicate against an already-computed beacon set.
  defp chain_lapsed?(%Delegation{} = d, delegations, beacons) do
    d
    |> delegation_chain_links(delegations)
    |> Enum.any?(fn %Delegation{expires_epoch: expires} ->
      expires != nil and Enum.any?(beacons, fn %{epoch: epoch} -> epoch > expires end)
    end)
  end

  # `beacons` are the judge pass's accepted beacons: the same `collect_beacons/4`
  # call over the same log as `expired?/2`, so `expired?` here equals it.
  defp observe_leases(log, beacons) do
    delegations = collect_delegations(Log.topo_ops(log))

    delegations
    |> Enum.flat_map(fn
      {id, %{deleg: %Delegation{} = d}} ->
        expires =
          d
          |> delegation_chain_links(delegations)
          |> Enum.map(& &1.expires_epoch)
          |> Enum.filter(&is_integer/1)
          |> Enum.min(fn -> nil end)

        if expires == nil,
          do: [],
          else: [
            %{
              delegation_id: id,
              issuer: d.issuer,
              audience: d.audience,
              expires_epoch: expires,
              expired?: chain_lapsed?(d, delegations, beacons)
            }
          ]

      _invalid_only ->
        []
    end)
    |> Enum.sort_by(& &1.delegation_id)
  end

  defp do_analyze(module, log) do
    ops = Log.ops(log)
    ordered = Dag.topo_sort(ops)
    ancestors = Dag.all_ancestors(ops)

    {commitment, genesis_ids, succession_ids} = deleg_context(log, ordered)
    delegations = collect_delegations(ordered)

    deleg_valid =
      validate_delegations(delegations, commitment, genesis_ids, succession_ids, log.replica)

    policies = collect_policies(ordered, delegations, deleg_valid)
    root = resolve_root(ordered, delegations, deleg_valid, commitment)
    revokes = collect_revokes(ordered, delegations, root)
    beacon_policies = collect_beacon_policy_sources(ordered, delegations, deleg_valid, root)
    {beacons, beacon_q} = collect_beacons(ordered, ancestors, root, beacon_policies)

    continuation =
      Continuation.context(log.replica, ordered, delegations, deleg_valid, root, beacons)

    invalid_deleg = invalid_delegation_ops(ordered, delegations, deleg_valid, commitment)
    tombstone_q = unauthorized_tombstones(ordered, root)
    revoke_q = unauthorized_revokes(ordered, delegations, root)
    tick_q = malformed_tick_ops(ordered)
    roles = all_roles(module)

    timelines =
      Map.new(roles, fn role ->
        {role,
         build_role_timeline(
           role,
           ordered,
           ancestors,
           delegations,
           deleg_valid,
           revokes,
           policies,
           continuation
         )}
      end)

    holders = Map.new(timelines, fn {role, tl} -> {role, tl.holder} end)

    acquisitions =
      Map.new(timelines, fn {role, tl} ->
        {role,
         Enum.map(tl.acquires, fn acquire ->
           %{
             op_id: acquire.op_id,
             holder: acquire.holder,
             delegation_id: acquire.delegation_id
           }
         end)}
      end)

    holder_epochs =
      Map.new(acquisitions, fn {role, records} ->
        epoch =
          case List.last(records) do
            nil -> nil
            %{holder: holder, op_id: op_id} -> %{holder: holder, op_id: op_id}
          end

        {role, epoch}
      end)

    role_q = Enum.reduce(timelines, %{}, fn {_r, tl}, acc -> Map.merge(acc, tl.quarantine) end)
    role_audit = Enum.flat_map(timelines, fn {_r, tl} -> tl.audit end)
    continuation_q = Continuation.unhandled_reasons(ordered, roles, continuation, ancestors)

    # Plan 158 Wave A2: every reason above is decided independently of any
    # application-policy verdict (none of them consult command_op_status), so
    # folding them first gives the per-command causal-context walk below a
    # complete, order-independent base for every prior op's verdict.
    base_reasons =
      invalid_deleg
      |> Map.merge(role_q)
      |> Map.merge(continuation_q)
      |> Map.merge(tombstone_q)
      |> Map.merge(revoke_q)
      |> Map.merge(beacon_q)
      |> Map.merge(tick_q)
      |> Map.merge(unsupported_profile_ops(continuation, ordered))

    cap_evidence = %{
      delegations: delegations,
      deleg_valid: deleg_valid,
      revokes: revokes,
      beacons: beacons,
      timelines: timelines
    }

    {cmd_q, cmd_audit, requests} =
      validate_commands(module, ops, ordered, ancestors, cap_evidence, base_reasons)

    individual_reasons =
      Map.merge(base_reasons, cmd_q) |> Map.merge(unsupported_profile_ops(continuation, ordered))

    requests = if continuation.family == :unsupported, do: [], else: requests

    # Full-frontier command-conflict phase (Plan 158 Wave A2): one
    # deterministic pass over the complete structurally accepted DAG, run
    # only after every op's individual causal verdict is final. It is the
    # one phase allowed to compare concurrent ops. A loser reason is applied
    # only to an op this analysis individually honored — filtering here
    # (rather than trusting the callback) means an individually denied op
    # can never be "resurrected" into a conflict loser instead, even by a
    # misbehaving `command_conflicts/3` implementation.
    full_verdicts =
      Map.new(ops, fn {id, _op} -> {id, Map.get(individual_reasons, id, :honored)} end)

    conflict_losers =
      module.command_conflicts(ops, full_verdicts, ancestors)
      |> Enum.filter(fn {id, _reason} -> Map.get(full_verdicts, id) == :honored end)
      |> Map.new()

    reasons = Map.merge(individual_reasons, conflict_losers)

    conflict_audit =
      for {id, reason} <- conflict_losers,
          do: %{event: :command_conflict, op: id, reason: reason}

    analysis = %{
      quarantine: reasons |> Map.keys() |> MapSet.new(),
      reasons: reasons,
      holders: holders,
      holder_epochs: holder_epochs,
      policies: policies,
      audit: role_audit ++ cmd_audit ++ conflict_audit,
      requests: requests
    }

    {analysis, Enum.sort_by(beacons, & &1.op_id), acquisitions}
  end

  defp unsupported_profile_ops(%{family: :unsupported}, ordered),
    do: Map.new(ordered, &{&1.id, :unsupported_authority_profile})

  defp unsupported_profile_ops(_continuation, _ordered), do: %{}

  # --- Delegation collection / validation ---------------------------------

  # A delegation (content-addressed) may be introduced by more than one op (e.g. the
  # same grant appended by two realms). Track valid introducing op ids separately from
  # invalid same-id forgeries so an early bad signature cannot poison the genuine
  # delegation, while the forged op is still quarantined for audit.
  #
  # `checked` memoizes `valid_sig?/1` per delegation's struct fields (never per id:
  # a same-id forgery differs in some field), so re-introducing identical bytes in
  # many ops costs one signature check, not one per op. Extra map keys, which
  # `valid_sig?/1` never reads, are dropped from the key.
  defp collect_delegations(ordered) do
    {acc, _checked} =
      Enum.reduce(ordered, {%{}, %{}}, fn op, {acc, checked} ->
        case delegation_in(op) do
          nil ->
            {acc, checked}

          %Delegation{} = d ->
            {valid?, checked} = checked_sig(checked, d)
            {collect_delegation_intro(acc, d, op.id, valid?), checked}
        end
      end)

    acc
  end

  defp checked_sig(checked, %Delegation{} = d) do
    key = Map.take(d, @delegation_keys)

    case checked do
      %{^key => valid?} ->
        {valid?, checked}

      _ ->
        valid? = Delegation.valid_sig?(d)
        {valid?, Map.put(checked, key, valid?)}
    end
  end

  defp collect_delegation_intro(acc, %Delegation{} = d, op_id, valid?) do
    if valid? do
      collect_valid_delegation_intro(acc, d, op_id)
    else
      collect_invalid_delegation_intro(acc, d, op_id)
    end
  end

  defp collect_valid_delegation_intro(acc, %Delegation{} = d, op_id) do
    Map.update(acc, d.id, %{deleg: d, op_ids: [op_id], invalid_ops: %{}}, fn entry ->
      %{entry | deleg: entry.deleg || d, op_ids: [op_id | entry.op_ids]}
    end)
  end

  defp collect_invalid_delegation_intro(acc, %Delegation{} = d, op_id) do
    Map.update(
      acc,
      d.id,
      %{deleg: nil, op_ids: [], invalid_ops: %{op_id => :bad_delegation_sig}},
      fn entry ->
        %{entry | invalid_ops: Map.put(entry.invalid_ops, op_id, :bad_delegation_sig)}
      end
    )
  end

  defp delegation_in(%Op{kind: :authority, body: body}) do
    case body do
      {:genesis, %Delegation{} = d, _policies} -> d
      {:grant, %Delegation{} = d} -> d
      {:transfer, _role, %Delegation{} = d, tick} -> if valid_tick?(tick), do: d
      {:succeed, _role, %Delegation{} = d, _tick} -> d
      _ -> nil
    end
  end

  defp delegation_in(_), do: nil

  @doc """
  True when `tick` is a canonically encodable logical tick.

  A transfer carrying a malformed tick is quarantined as :malformed_term and
  must not introduce its delegation — a later command citing it then reports
  :no_capability, mirroring the TypeScript carrier's structural decode failure
  that drops the delegation evidence. A succession proof may instead be a
  non-integer witness term; malformed non-integer proofs stay on the existing
  :invalid_succession path, while integer proofs must satisfy this predicate.
  """
  @spec valid_tick?(term()) :: boolean()
  def valid_tick?(tick) do
    is_integer(tick) and tick >= 0 and tick <= Lattice.Canonical.max_integer()
  end

  # Tick shape is a structural property, not a role-timeline property: the
  # TypeScript decoder rejects a non-canonical tick before it ever consults
  # the schema, so a transfer/heartbeat naming an undeclared role must still
  # quarantine :malformed_term here or the two runtimes diverge.
  defp malformed_tick_ops(ordered) do
    for %Op{kind: :authority, body: body} = op <- ordered,
        malformed_tick_body?(body),
        into: %{},
        do: {op.id, :malformed_term}
  end

  defp malformed_tick_body?({:transfer, _role, %Delegation{}, tick}), do: not valid_tick?(tick)

  defp malformed_tick_body?({:succeed, _role, %Delegation{}, proof}) when is_integer(proof),
    do: not valid_tick?(proof)

  defp malformed_tick_body?({:heartbeat, _role, tick}), do: not valid_tick?(tick)

  defp malformed_tick_body?({:beacon, epoch, certificate}) do
    claim_epoch =
      if is_map(certificate) and is_map(Map.get(certificate, :claim)),
        do: Map.get(Map.get(certificate, :claim), :epoch)

    outside_beacon_horizon?(epoch) or outside_beacon_horizon?(claim_epoch)
  end

  defp malformed_tick_body?(_), do: false

  defp outside_beacon_horizon?(epoch),
    do: is_integer(epoch) and (epoch < 0 or epoch > @witnessed_beacon_horizon)

  # Succession policies are conferred only by a *valid* genesis — an impostor genesis
  # (one whose audience does not match the replica's root commitment) is quarantined
  # and cannot inject a successor.
  defp collect_policies(ordered, delegations, deleg_valid) do
    Enum.reduce(ordered, %{}, fn op, acc ->
      case op.body do
        {:genesis, %Delegation{id: id, audience: audience} = d, policies}
        when is_map(policies) and not is_struct(policies) ->
          if Map.get(deleg_valid, id) == :ok and
               is_nil(d.parent_id) and valid_delegation_intro?(delegations, d, op.id) and
               op.author == audience,
             do: Map.merge(acc, policies),
             else: acc

        _ ->
          acc
      end
    end)
  end

  defp validate_delegations(delegations, commitment, genesis_ids, succession_ids, log_replica) do
    {results, _memo} =
      Enum.reduce(delegations, {%{}, %{}}, fn
        {id, %{deleg: %Delegation{} = d}}, {results, memo} ->
          {result, memo} =
            validate_delegation_memo(
              d,
              delegations,
              commitment,
              genesis_ids,
              succession_ids,
              log_replica,
              memo
            )

          {Map.put(results, id, result), memo}

        {id, %{deleg: nil}}, {results, memo} ->
          {Map.put(results, id, {:error, :bad_delegation_sig}), memo}
      end)

    results
  end

  # One delegation's verdict without a shared memo (single-id entry points).
  defp validate_delegation(d, delegations, commitment, genesis_ids, succession_ids, log_replica) do
    {result, _memo} =
      validate_delegation_memo(
        d,
        delegations,
        commitment,
        genesis_ids,
        succession_ids,
        log_replica,
        %{}
      )

    result
  end

  # A delegation's verdict depends only on itself and its ancestors (its id is a
  # content hash covering `parent_id`, so chains are acyclic), never on which child
  # asked. `memo` maps id => verdict so each signature is checked once per analysis.
  defp validate_delegation_memo(
         %Delegation{id: id} = d,
         delegations,
         commitment,
         genesis_ids,
         succession_ids,
         log_replica,
         memo
       ) do
    case memo do
      %{^id => result} ->
        {result, memo}

      _ ->
        {result, memo} =
          compute_delegation(
            d,
            delegations,
            commitment,
            genesis_ids,
            succession_ids,
            log_replica,
            memo
          )

        {result, Map.put(memo, id, result)}
    end
  end

  defp compute_delegation(
         %Delegation{} = d,
         delegations,
         commitment,
         genesis_ids,
         succession_ids,
         log_replica,
         memo
       ) do
    cond do
      not Delegation.valid_sig?(d) ->
        {{:error, :bad_delegation_sig}, memo}

      # A capability scoped to one replica is honored only on that replica's log.
      # Matches `cap_ok/9` and `verify_chain/2`: replica mismatch always rejects,
      # including on legacy unbound log names.
      d.replica != log_replica ->
        {{:error, :wrong_replica}, memo}

      is_nil(d.parent_id) ->
        {validate_rootless_delegation(d, commitment, genesis_ids, succession_ids), memo}

      true ->
        validate_child_delegation(
          d,
          delegations,
          commitment,
          genesis_ids,
          succession_ids,
          log_replica,
          memo
        )
    end
  end

  defp validate_rootless_delegation(d, commitment, genesis_ids, succession_ids) do
    cond do
      d.issuer != d.audience ->
        {:error, :nongenesis_root}

      # A self-issued delegation offered *as a genesis* (in a `:genesis` op) is the
      # replica's root claim: on a bound replica it is honored only if its audience
      # matches the committed root key, so a forged genesis confers nothing.
      MapSet.member?(genesis_ids, d.id) and root_matches?(commitment, d.audience) ->
        :ok

      # Successor self-issues are deliberately root-less. Their introducing
      # :succeed op must be honored before the delegation can confer a capability.
      MapSet.member?(succession_ids, d.id) ->
        {:candidate, d.id}

      MapSet.member?(genesis_ids, d.id) ->
        {:error, :impostor_genesis}

      true ->
        {:error, :unrooted_delegation}
    end
  end

  defp validate_child_delegation(
         d,
         delegations,
         commitment,
         genesis_ids,
         succession_ids,
         log_replica,
         memo
       ) do
    case Map.fetch(delegations, d.parent_id) do
      {:ok, %{deleg: %Delegation{} = parent}} ->
        {parent_validation, memo} =
          validate_delegation_memo(
            parent,
            delegations,
            commitment,
            genesis_ids,
            succession_ids,
            log_replica,
            memo
          )

        {validate_attenuation(d, parent, parent_validation), memo}

      {:ok, %{deleg: nil}} ->
        {{:error, :invalid_parent}, memo}

      :error ->
        {{:error, :missing_parent}, memo}
    end
  end

  defp validate_attenuation(d, parent, parent_validation) do
    cond do
      not Delegation.attenuates?(d, parent) -> {:error, :not_attenuated}
      parent_validation == :ok -> :ok
      match?({:candidate, _root_id}, parent_validation) -> parent_validation
      true -> {:error, :invalid_parent}
    end
  end

  defp invalid_delegation_ops(ordered, delegations, deleg_valid, commitment) do
    invalid_intros =
      for {_id, %{invalid_ops: invalid_ops}} <- delegations,
          {op_id, reason} <- invalid_ops,
          into: %{} do
        {op_id, reason}
      end

    invalid_canonical =
      for {id, %{op_ids: op_ids}} <- delegations,
          {:error, reason} <- [deleg_valid[id]],
          op_id <- op_ids,
          into: %{} do
        {op_id, reason}
      end

    # A valid introduction already implies a verified signature: collection
    # records an op id in `op_ids` only after `valid_sig?/1` held for that op's
    # delegation, so no per-op recheck is needed here. Only `:authority` ops are
    # collected, so other kinds are skipped before any field of `d` is read.
    invalid_genesis =
      for %Op{id: op_id, kind: :authority, body: {:genesis, %Delegation{} = d, _policies}} <-
            ordered,
          valid_delegation_intro?(delegations, d, op_id),
          reason = invalid_genesis_reason(d, deleg_valid[d.id], commitment),
          not is_nil(reason),
          into: %{} do
        {op_id, reason}
      end

    invalid_canonical
    |> Map.merge(invalid_intros)
    |> Map.merge(invalid_genesis)
  end

  defp invalid_genesis_reason(%Delegation{parent_id: parent_id}, _validation, _commitment)
       when not is_nil(parent_id),
       do: :invalid_genesis

  defp invalid_genesis_reason(
         %Delegation{audience: audience},
         {:candidate, _succession_root_id},
         commitment
       ) do
    if root_matches?(commitment, audience), do: nil, else: :impostor_genesis
  end

  defp invalid_genesis_reason(_delegation, _validation, _commitment), do: nil

  # The single legitimate root: the audience of the *valid* genesis. On a bound
  # replica exactly one genesis can be valid (the one matching the commitment); on a
  # legacy unbound replica this is the first genesis in canonical order.
  defp resolve_root(ordered, delegations, deleg_valid, commitment) do
    Enum.find_value(ordered, fn op ->
      case op.body do
        {:genesis, %Delegation{id: id, audience: aud} = d, _policies} ->
          if Map.get(deleg_valid, id) == :ok and root_matches?(commitment, aud) and
               valid_delegation_intro?(delegations, d, op.id),
             do: aud

        _ ->
          nil
      end
    end)
  end

  # A tombstone is honored only from the bound root; any other author's tombstone is
  # quarantined (and therefore ignored by the lifecycle) rather than obeyed.
  defp unauthorized_tombstones(ordered, root) do
    for %Op{kind: :tombstone, id: id, author: author} <- ordered,
        author != root,
        into: %{},
        do: {id, :unauthorized_tombstone}
  end

  defp unauthorized_revokes(ordered, delegations, root) do
    for %Op{kind: :authority, id: id, body: {:revoke, deleg_id}} = op <- ordered,
        not revoke_authorized?(op, deleg_id, delegations, root),
        into: %{},
        do: {id, :unauthorized_revoke}
  end

  defp collect_revokes(ordered, delegations, root) do
    for op <- ordered,
        op.kind == :authority,
        match?({:revoke, _}, op.body),
        {:revoke, deleg_id} = op.body,
        revoke_authorized?(op, deleg_id, delegations, root) do
      %{op_id: op.id, deleg_id: deleg_id}
    end
  end

  defp revoke_authorized?(%Op{author: author}, deleg_id, delegations, root) do
    case Map.fetch(delegations, deleg_id) do
      {:ok, %{deleg: %Delegation{} = d}} -> author == d.issuer or author == root
      {:ok, %{deleg: nil}} -> false
      :error -> false
    end
  end

  # --- Epoch beacons (plan 149) -------------------------------------------

  # A beacon `{:beacon, epoch}` is a root-signed logical tick ON the log. Valid
  # iff root-authored with a non-negative integer epoch strictly greater than
  # every valid beacon epoch in the op's causal ancestry (processed in topo
  # order, so validity is itself a pure causal judgment). Violators quarantine
  # (:unauthorized_beacon / :stale_beacon) for audit and confer no lapse —
  # mirroring unauthorized_revokes and the Round-3 forged-authority handling.
  defp collect_beacon_policy_sources(ordered, delegations, deleg_valid, root) do
    for %Op{body: {:genesis, %Delegation{id: id, audience: audience} = d, policies}} = op <-
          ordered,
        is_map(policies) and not is_struct(policies),
        Map.get(deleg_valid, id) == :ok,
        is_nil(d.parent_id),
        valid_delegation_intro?(delegations, d, op.id),
        op.author == audience and audience == root,
        Map.has_key?(policies, :__beacon__),
        do: {op.id, policies.__beacon__}
  end

  defp beacon_policy(sources, ancestors) do
    Enum.reduce(sources, nil, fn {id, value}, policy ->
      case {MapSet.member?(ancestors, id), BeaconCertificate.normalize_policy(value)} do
        {true, {:ok, normalized}} -> normalized
        _ -> policy
      end
    end)
  end

  defp collect_beacons(ordered, ancestors, root, policy_sources) do
    {valid, quarantine} =
      Enum.reduce(ordered, {%{}, %{}}, fn op, {valid, q} ->
        case op do
          %Op{kind: :authority, body: {:beacon, epoch}} ->
            classify_beacon(op, epoch, valid, q, ancestors, root)

          %Op{kind: :authority, body: {:beacon, epoch, certificate}} ->
            classify_witnessed_beacon(
              op,
              epoch,
              certificate,
              valid,
              q,
              ancestors,
              root,
              policy_sources
            )

          _ ->
            {valid, q}
        end
      end)

    {Enum.map(valid, fn {op_id, epoch} -> %{op_id: op_id, epoch: epoch} end), quarantine}
  end

  defp classify_beacon(op, epoch, valid, q, ancestors, root) do
    anc = Map.get(ancestors, op.id, MapSet.new())

    prior_max =
      valid
      |> Enum.filter(fn {op_id, _epoch} -> MapSet.member?(anc, op_id) end)
      |> Enum.map(&elem(&1, 1))
      |> Enum.max(fn -> -1 end)

    cond do
      op.author != root -> {valid, Map.put(q, op.id, :unauthorized_beacon)}
      not valid_epoch?(epoch, prior_max) -> {valid, Map.put(q, op.id, :stale_beacon)}
      true -> {Map.put(valid, op.id, epoch), q}
    end
  end

  defp valid_epoch?(epoch, prior_max),
    do: is_integer(epoch) and epoch >= 0 and epoch > prior_max

  defp classify_witnessed_beacon(op, epoch, certificate, valid, q, ancestors, root, sources) do
    anc = Map.get(ancestors, op.id, MapSet.new())
    policy = beacon_policy(sources, anc)

    prior_max =
      valid
      |> Enum.filter(fn {id, _} -> MapSet.member?(anc, id) end)
      |> Enum.map(&elem(&1, 1))
      |> Enum.max(fn -> -1 end)

    expected = BeaconCertificate.claim(op.replica, epoch, op.author, op.deps)

    cond do
      malformed_tick_body?(op.body) ->
        {valid, Map.put(q, op.id, :malformed_term)}

      is_nil(policy) ->
        {valid, Map.put(q, op.id, :unauthorized_beacon)}

      op.author != root and op.author not in policy.witnesses ->
        {valid, Map.put(q, op.id, :unauthorized_beacon)}

      BeaconCertificate.verify(certificate, expected, policy) != :ok ->
        {valid, Map.put(q, op.id, :unauthorized_beacon)}

      not valid_epoch?(epoch, prior_max) ->
        {valid, Map.put(q, op.id, :stale_beacon)}

      epoch > prior_max + policy.max_epoch_step ->
        {valid, Map.put(q, op.id, :unauthorized_beacon)}

      true ->
        {Map.put(valid, op.id, epoch), q}
    end
  end

  defp valid_delegation_intro?(delegations, %Delegation{id: id}, op_id) do
    case Map.fetch(delegations, id) do
      {:ok, %{op_ids: op_ids}} -> op_id in op_ids
      :error -> false
    end
  end

  # --- Role holder timelines ----------------------------------------------

  defp build_role_timeline(
         role,
         ordered,
         ancestors,
         delegations,
         deleg_valid,
         revokes,
         policies,
         continuation
       ) do
    init = %{
      holder: nil,
      acquires: [],
      heartbeats: [],
      decided: %{},
      quarantine: %{},
      audit: []
    }

    Enum.reduce(ordered, init, fn op, st ->
      case if(continuation.family == :unsupported,
             do: nil,
             else: role_event(op, role, delegations)
           ) do
        nil ->
          st

        {:malformed_tick, op} ->
          reject(st, op, :malformed_term, role)

        {:genesis, d} ->
          cond do
            deleg_valid[d.id] != :ok or not MapSet.member?(d.roles, role) ->
              st

            not is_nil(d.parent_id) ->
              reject(st, op, :invalid_genesis, role)

            op.author != d.audience ->
              reject(st, op, :unauthorized_genesis, role)

            true ->
              record_acquire(st, op, d, 0)
          end

        {:transfer, d, at_tick} ->
          decide_transfer(
            st,
            op,
            role,
            d,
            at_tick,
            ancestors,
            deleg_valid,
            {delegations, revokes},
            continuation.family
          )

        {:succeed, d, proof} ->
          if continuation.family != :legacy or Continuation.proof?(proof) do
            decide_continuation(
              st,
              op,
              role,
              d,
              proof,
              ancestors,
              {delegations, revokes},
              continuation
            )
          else
            decide_succeed(
              st,
              op,
              role,
              d,
              proof,
              ancestors,
              deleg_valid,
              {delegations, revokes},
              policies
            )
          end

        {:heartbeat, at_tick} ->
          decide_heartbeat(st, op, at_tick, ancestors)
      end
    end)
  end

  # Step 2b(e): a tick may enter a role timeline only as a canonical
  # non-negative integer within the wire's uint64 range. Erlang orders all
  # terms, so an unguarded non-integer tick would be recorded, win
  # `last_active_from/3`'s max, and raise ArithmeticError in every later
  # dormancy evaluation. A succession proof may instead be a non-integer
  # witness term, judged downstream by `decide_succession_proof/7`; integer
  # proofs must be portable before entering that path. The tick predicate is
  # public because `compaction_spike.ex` mirrors these decisions.
  defp role_event(%Op{kind: :authority, body: body} = op, role, delegations) do
    case body do
      {:genesis, %Delegation{} = d, _policies} ->
        if valid_delegation_intro?(delegations, d, op.id) and MapSet.member?(d.roles, role),
          do: {:genesis, d}

      {:transfer, ^role, %Delegation{} = d, tick} ->
        # Plan 162 step 2b(e) routes a malformed tick to explicit quarantine
        # rather than dropping it silently, so the reason is attributable and
        # the TypeScript decoder's :malformed_term verdict stays mirrored.
        cond do
          not valid_tick?(tick) -> {:malformed_tick, op}
          not valid_delegation_intro?(delegations, d, op.id) -> nil
          true -> {:transfer, d, tick}
        end

      {:succeed, ^role, %Delegation{} = d, proof} ->
        succession_event(op, d, proof, delegations)

      {:heartbeat, ^role, tick} ->
        if valid_tick?(tick), do: {:heartbeat, tick}, else: {:malformed_tick, op}

      _ ->
        nil
    end
  end

  defp role_event(_op, _role, _delegations), do: nil

  defp succession_event(op, d, proof, delegations) do
    cond do
      Continuation.proof?(proof) -> {:succeed, d, proof}
      is_integer(proof) and not valid_tick?(proof) -> {:malformed_tick, op}
      not valid_delegation_intro?(delegations, d, op.id) -> nil
      true -> {:succeed, d, proof}
    end
  end

  defp record_acquire(st, op, %Delegation{} = delegation, at_tick) do
    %{
      st
      | holder: delegation.audience,
        acquires:
          st.acquires ++
            [
              %{
                op_id: op.id,
                holder: delegation.audience,
                delegation_id: delegation.id,
                at_tick: at_tick
              }
            ],
        decided:
          Map.put(st.decided, op.id, %{
            type: :acquire,
            holder: delegation.audience,
            at_tick: at_tick
          })
    }
  end

  # Clause order mirrors cap_ok/9: structural validity, then revocation, then the
  # holder checks, so a transfer under a revoked chain reports :revoked_capability.
  defp decide_transfer(
         st,
         op,
         role,
         d,
         at_tick,
         ancestors,
         deleg_valid,
         {delegations, revokes},
         family
       ) do
    anc = Map.get(ancestors, op.id, MapSet.new())
    holder_at_deps = holder_from_acquires(st.acquires, anc)

    cond do
      not delegation_valid_at?(deleg_valid[d.id], st.acquires, anc) or
        op.author != d.issuer or not MapSet.member?(d.roles, role) ->
        reject(st, op, :invalid_transfer, role)

      revoked_as_of?(op, d, delegations, revokes, ancestors) ->
        reject(st, op, :revoked_capability, role)

      holder_at_deps != op.author ->
        reject(st, op, :transfer_not_holder, role)

      st.holder != op.author ->
        # A concurrent transfer by the same holder already moved the token: anomaly.
        reject(st, op, :double_transfer, role)

      family != :legacy and holder_acquire_from(st.acquires, anc) != List.last(st.acquires) ->
        reject(st, op, :double_transfer, role)

      true ->
        record_acquire(st, op, d, at_tick)
    end
  end

  # Row 193: an otherwise valid continuation whose own delegation is revoked as of the
  # claim confers nothing, as in decide_succeed/9. Only the claim's chain counts; a
  # revoked predecessor delegation remains a historical ceiling.
  defp decide_continuation(st, op, role, d, proof, ancestors, {delegations, revokes}, context) do
    anc = Map.get(ancestors, op.id, MapSet.new())

    case Continuation.judge(context, op, role, d, proof, st.acquires, anc) do
      {:ok, epoch} ->
        if revoked_as_of?(op, d, delegations, revokes, ancestors),
          do: reject(st, op, :revoked_capability, role),
          else: record_acquire(st, op, d, epoch)

      {:error, reason} ->
        reject(st, op, reason, role)
    end
  end

  defp decide_succeed(
         st,
         op,
         role,
         d,
         proof,
         ancestors,
         deleg_valid,
         {delegations, revokes},
         policies
       ) do
    anc = Map.get(ancestors, op.id, MapSet.new())
    policy = Map.get(policies, role)

    cond do
      not succession_delegation?(deleg_valid[d.id], d.id) or
        op.author != d.audience or op.author != d.issuer or
          not MapSet.member?(d.roles, role) ->
        reject(st, op, :invalid_succession, role)

      revoked_as_of?(op, d, delegations, revokes, ancestors) ->
        reject(st, op, :revoked_capability, role)

      not is_map(policy) or op.author != Map.get(policy, :successor) ->
        reject(st, op, :unauthorized_succession, role)

      Map.has_key?(policy, :recovery) and Map.has_key?(policy, :dormant_ticks) ->
        reject(st, op, :invalid_recovery_policy, role)

      true ->
        decide_succession_proof(st, op, role, d, proof, anc, policy)
    end
  end

  # The claim must have seen the acquire that currently holds the timeline: it is
  # rejected whenever any acquire after its causal position reached the timeline
  # first in canonical order (a concurrent transfer, a round trip or self-transfer
  # that leaves the same holder key under a new acquire, or a second concurrent
  # dormant claim by the same successor). Acquires are compared, not holder keys,
  # for that reason; the check runs before the tick threshold so the reason is stable.
  defp decide_succession_proof(st, op, role, d, at_tick, anc, %{dormant_ticks: dormant_ticks})
       when is_integer(at_tick) do
    last_active = last_active_from(st.acquires, st.heartbeats, anc)

    cond do
      holder_acquire_from(st.acquires, anc) != List.last(st.acquires) ->
        reject(st, op, :double_transfer, role)

      # Row 191: a signed policy may carry any canonical term here; refuse, never raise.
      not is_integer(dormant_ticks) ->
        reject(st, op, :invalid_succession, role)

      at_tick < last_active + dormant_ticks ->
        reject(st, op, :premature_succession, role)

      true ->
        record_acquire(st, op, d, at_tick)
    end
  end

  defp decide_succession_proof(st, op, role, _d, at_tick, _anc, %{recovery: recovery})
       when is_integer(at_tick) do
    case SuccessionCertificate.normalize_policy(recovery) do
      {:ok, _normalized} -> reject(st, op, :recovery_certificate_required, role)
      {:error, reason} -> reject(st, op, reason, role)
    end
  end

  defp decide_succession_proof(
         st,
         op,
         role,
         d,
         {:witnessed, certificate},
         anc,
         %{recovery: recovery}
       ) do
    with %{holder: holder, op_id: holder_epoch} <- holder_acquire_from(st.acquires, anc),
         true <- st.holder == holder,
         {:ok, expected_claim} <-
           SuccessionCertificate.claim(
             op.replica,
             role,
             holder,
             holder_epoch,
             op.author,
             recovery
           ),
         :ok <- SuccessionCertificate.verify(certificate, expected_claim, recovery) do
      record_acquire(st, op, d, 0)
    else
      {:error, reason} -> reject(st, op, reason, role)
      _ -> reject(st, op, :recovery_claim_mismatch, role)
    end
  end

  defp decide_succession_proof(st, op, role, _d, {:witnessed, _certificate}, _anc, _policy),
    do: reject(st, op, :witnessed_recovery_not_configured, role)

  defp decide_succession_proof(st, op, role, _d, _proof, _anc, _policy),
    do: reject(st, op, :invalid_succession, role)

  defp decide_heartbeat(st, op, at_tick, ancestors) do
    anc = Map.get(ancestors, op.id, MapSet.new())
    holder_at_deps = holder_from_acquires(st.acquires, anc)

    if op.author == holder_at_deps do
      %{
        st
        | heartbeats: [%{op_id: op.id, at_tick: at_tick} | st.heartbeats],
          decided: Map.put(st.decided, op.id, %{type: :heartbeat, at_tick: at_tick})
      }
    else
      st
    end
  end

  defp reject(st, op, reason, role) do
    %{
      st
      | quarantine: Map.put(st.quarantine, op.id, reason),
        audit:
          st.audit ++ [%{event: :authority_quarantine, op: op.id, reason: reason, role: role}]
    }
  end

  # Latest activity tick (acquire or heartbeat) visible in `anc`; 0 if none.
  defp last_active_from(acquires, heartbeats, anc) do
    ticks =
      for ev <- acquires ++ heartbeats, MapSet.member?(anc, ev.op_id), do: ev.at_tick

    Enum.max([0 | ticks])
  end

  # --- Command validation -------------------------------------------------

  defp validate_commands(module, ops, ordered, ancestors, cap_evidence, base_reasons) do
    # A log built by hand can hold an op under a key that is not its id. Its commands are
    # judged without an index, which would mix up the two names.
    index =
      if function_exported?(module, :causal_index, 4) and
           Enum.all?(ops, fn {id, op} -> id == op.id end),
         do: module

    # `waiting` counts the children each op still has to serve; `pasts` keeps
    # an op's causal past (the op included) only while that count is positive.
    {quarantine, audit, requests, _waiting, _pasts} =
      Enum.reduce(ordered, {%{}, [], [], child_counts(ops), %{}}, fn
        op, {quarantine, audit, requests, waiting, pasts} ->
          reason_of = &(Map.get(base_reasons, &1) || Map.get(quarantine, &1) || :honored)
          needed? = op.kind == :command or is_map_key(waiting, op.id)

          past =
            if needed?, do: causal_past(op, ops, pasts, reason_of, index)

          {quarantine, audit, requests} =
            cond do
              op.kind == :inbox and match?({:request, _ref, _payload}, op.body) ->
                {:request, ref, payload} = op.body

                {quarantine, audit,
                 [%{op: op.id, author: op.author, ref: ref, payload: payload} | requests]}

              op.kind == :command ->
                context = causal_context(op, ancestors, past, cap_evidence.beacons)

                case validate_command(module, op, ancestors, cap_evidence, context) do
                  :ok ->
                    {quarantine, audit, requests}

                  {:error, reason} ->
                    {Map.put(quarantine, op.id, reason),
                     [%{event: :command_quarantine, op: op.id, reason: reason} | audit], requests}
                end

              true ->
                {quarantine, audit, requests}
            end

          {waiting, pasts} = release_deps(op, ops, waiting, pasts)

          pasts =
            if is_map_key(waiting, op.id) do
              # The op's own verdict is final only now.
              reason = Map.get(base_reasons, op.id) || Map.get(quarantine, op.id) || :honored
              Map.put(pasts, op.id, include_op(past, op.id, op, reason, index))
            else
              pasts
            end

          {quarantine, audit, requests, waiting, pasts}
      end)

    {quarantine, Enum.reverse(audit), Enum.reverse(requests)}
  end

  defp present_deps(op, ops), do: op.deps |> Enum.uniq() |> Enum.filter(&is_map_key(ops, &1))

  defp child_counts(ops) do
    Enum.reduce(ops, %{}, fn {_id, op}, counts ->
      Enum.reduce(present_deps(op, ops), counts, fn dep, counts ->
        Map.update(counts, dep, 1, &(&1 + 1))
      end)
    end)
  end

  defp release_deps(op, ops, waiting, pasts) do
    Enum.reduce(present_deps(op, ops), {waiting, pasts}, fn dep, {waiting, pasts} ->
      case Map.fetch!(waiting, dep) do
        1 -> {Map.delete(waiting, dep), Map.delete(pasts, dep)}
        count -> {Map.put(waiting, dep, count - 1), pasts}
      end
    end)
  end

  # The verdicts of exactly `op`'s causal past (never `op` itself, never a
  # concurrent or future op). It starts from the dependency with the largest past
  # and walks back only over what that one has not seen, so persistent maps share
  # the rest. Topo order makes every ancestor's verdict final before this.
  defp causal_past(op, ops, pasts, reason_of, index) do
    deps = present_deps(op, ops)

    # A log built by hand can hold an op under a key that is not its id. That
    # dependency has no kept past, and the walk below covers it.
    base =
      deps
      |> Enum.flat_map(&List.wrap(Map.get(pasts, &1)))
      |> Enum.max_by(&map_size(&1.visible_ops), fn ->
        empty = %{visible_ops: %{}, verdicts: %{}}
        if index, do: Map.put(empty, :causal_index, index.causal_index()), else: empty
      end)

    # Earliest first on a plain chain, which keeps an index that follows references short.
    deps
    |> missing_ancestors(base.visible_ops, ops, [], MapSet.new())
    |> Enum.reduce(base, fn {id, op}, past ->
      include_op(past, id, op, reason_of.(id), index)
    end)
  end

  # `held` is closed under dependencies, so the walk stops at any op it holds.
  defp missing_ancestors([], _held, _ops, found, _seen), do: found

  defp missing_ancestors([id | rest], held, ops, found, seen) do
    case ops do
      %{^id => op} when not is_map_key(held, id) ->
        if MapSet.member?(seen, id),
          do: missing_ancestors(rest, held, ops, found, seen),
          else:
            missing_ancestors(
              op.deps ++ rest,
              held,
              ops,
              [{id, op} | found],
              MapSet.put(seen, id)
            )

      _held_or_outside_the_set ->
        missing_ancestors(rest, held, ops, found, seen)
    end
  end

  defp include_op(past, id, op, reason, index) do
    visible_ops = Map.put(past.visible_ops, id, op)
    past = %{past | visible_ops: visible_ops, verdicts: Map.put(past.verdicts, id, reason)}

    if index,
      do: %{past | causal_index: index.causal_index(past.causal_index, id, reason, visible_ops)},
      else: past
  end

  # Plan 158 Wave A2: the causal context handed to `command_op_status/3` —
  # `visible_ops`, `verdicts`, and the existing judge's `valid_beacons`, all
  # restricted to `op`'s causal past. A schema that defines `causal_index/4` also
  # gets the `causal_index` it folded over that past.
  defp causal_context(op, ancestors, past, beacons) do
    anc = Map.get(ancestors, op.id, MapSet.new())

    valid_beacons =
      beacons
      |> Enum.filter(&MapSet.member?(anc, &1.op_id))
      |> Enum.sort_by(& &1.op_id)

    Map.put(past, :valid_beacons, valid_beacons)
  end

  defp validate_command(module, op, ancestors, cap_evidence, context) do
    %{
      delegations: delegations,
      deleg_valid: deleg_valid,
      revokes: revokes,
      beacons: beacons,
      timelines: timelines
    } = cap_evidence

    {cmd, args} =
      case op.body do
        {cmd, args} when is_list(args) -> {cmd, args}
        _ -> {nil, nil}
      end

    cond do
      is_nil(cmd) ->
        {:error, :malformed_command}

      true ->
        case command_status(module, cmd, args) do
          :ok ->
            with {:ok, mutations} <- Lattice.Replica.command_effects(module, cmd, args),
                 roles_needed = mutation_roles(module, mutations),
                 :ok <-
                   cap_ok(
                     op,
                     cmd,
                     delegations,
                     deleg_valid,
                     ancestors,
                     revokes,
                     beacons,
                     timelines,
                     roles_needed
                   ),
                 :ok <- authority_ok(op, roles_needed, ancestors, timelines) do
              # ADR 0007 / Plan 158 Wave A2: the replica's op-aware validity
              # conjunct (e.g. the co-signed consent check, or a causal-context
              # policy), judged over the op, its causal-past id set, and the
              # causal context (visible ops + their deterministic verdicts).
              module.command_op_status(op, Map.get(ancestors, op.id, MapSet.new()), context)
            end

          {:error, reason} ->
            {:error, reason}
        end
    end
  end

  defp command_status(module, cmd, args) do
    case module.command_body(cmd, args) do
      {:ok, {^cmd, _args}} -> :ok
      {:error, {:bad_arity, ^cmd, _details}} -> {:error, :bad_command_arity}
      {:error, {:unknown_command, ^cmd}} -> {:error, :unknown_command}
    end
  end

  defp mutation_roles(module, mutations) do
    mutations
    |> Enum.map(fn {field, _m} -> module.authority_role(field) end)
    |> Enum.reject(&is_nil/1)
    |> Enum.uniq()
  end

  # Clause order is pinned (replica → validity → audience → grant scope →
  # visibility → roles → revoked → expired) so an op that is both revoked and
  # lease-expired reports :revoked_capability on every realm — reason
  # precedence must not flap across replicas.
  defp cap_ok(
         op,
         cmd,
         delegations,
         deleg_valid,
         ancestors,
         revokes,
         beacons,
         timelines,
         roles_needed
       ) do
    anc = Map.get(ancestors, op.id, MapSet.new())

    case Map.fetch(delegations, op.cap) do
      :error ->
        {:error, :no_capability}

      {:ok, %{deleg: %Delegation{} = d, op_ids: deleg_ops}} ->
        cond do
          d.replica != op.replica ->
            {:error, :wrong_replica}

          not capability_delegation_valid?(
            deleg_valid[d.id],
            d,
            deleg_ops,
            anc,
            timelines
          ) ->
            {:error, :invalid_capability}

          op.author != d.audience ->
            {:error, :capability_wrong_audience}

          not MapSet.member?(d.ops, cmd) ->
            {:error, :operation_not_granted}

          not Enum.any?(deleg_ops, &MapSet.member?(anc, &1)) ->
            {:error, :capability_not_visible}

          not Enum.all?(roles_needed, &MapSet.member?(d.roles, &1)) ->
            {:error, :role_not_granted}

          revoked_as_of?(op, d, delegations, revokes, ancestors) ->
            {:error, :revoked_capability}

          expired_as_of?(op, d, delegations, beacons, ancestors) ->
            {:error, :lease_expired}

          true ->
            :ok
        end

      {:ok, %{deleg: nil}} ->
        {:error, :invalid_capability}
    end
  end

  defp capability_delegation_valid?(:ok, _delegation, _intro_ops, _ancestors, _timelines),
    do: true

  defp capability_delegation_valid?(
         {:candidate, root_id},
         %Delegation{},
         _intro_ops,
         ancestors,
         timelines
       ) do
    timelines
    |> Enum.flat_map(fn {_role, timeline} -> timeline.acquires end)
    |> delegation_candidate_activated?(root_id, ancestors)
  end

  defp capability_delegation_valid?(
         _validation,
         _delegation,
         _intro_ops,
         _ancestors,
         _timelines
       ),
       do: false

  defp succession_delegation?(:ok, _delegation_id), do: true
  defp succession_delegation?({:candidate, delegation_id}, delegation_id), do: true
  defp succession_delegation?(_validation, _delegation_id), do: false

  defp delegation_valid_at?(:ok, _acquires, _ancestors), do: true

  defp delegation_valid_at?({:candidate, root_id}, acquires, ancestors),
    do: delegation_candidate_activated?(acquires, root_id, ancestors)

  defp delegation_valid_at?(_validation, _acquires, _ancestors), do: false

  defp delegation_candidate_activated?(acquires, root_id, ancestors) do
    Enum.any?(acquires, fn acquire ->
      acquire.delegation_id == root_id and MapSet.member?(ancestors, acquire.op_id)
    end)
  end

  # A delegation is revoked-as-of op O if a valid revoke of it (or an ancestor in
  # its chain) exists that O is not causally before.
  defp revoked_as_of?(op, deleg, delegations, revokes, ancestors) do
    chain_ids = delegation_chain_ids(deleg, delegations)

    Enum.any?(revokes, fn %{op_id: revoke_op, deleg_id: deleg_id} ->
      deleg_id in chain_ids and
        not MapSet.member?(Map.get(ancestors, revoke_op, MapSet.new()), op.id)
    end)
  end

  # A delegation is lease-expired-as-of op O (plan 149) if some link of its
  # chain carries expires_epoch E and a valid beacon with epoch > E exists that
  # O is not causally before — character-for-character the revoked_as_of? shape,
  # so the convergence and replay-stability arguments are the ones already
  # proven for revocation.
  defp expired_as_of?(op, deleg, delegations, beacons, ancestors) do
    deleg
    |> delegation_chain_links(delegations)
    |> Enum.any?(fn %Delegation{expires_epoch: expires} ->
      expires != nil and
        Enum.any?(beacons, fn %{epoch: epoch, op_id: beacon_op} ->
          epoch > expires and
            not MapSet.member?(Map.get(ancestors, beacon_op, MapSet.new()), op.id)
        end)
    end)
  end

  defp delegation_chain_ids(%Delegation{} = d, delegations) do
    case d.parent_id && Map.fetch(delegations, d.parent_id) do
      {:ok, %{deleg: %Delegation{} = parent}} ->
        [d.id | delegation_chain_ids(parent, delegations)]

      _ ->
        [d.id]
    end
  end

  defp delegation_chain_links(%Delegation{} = d, delegations) do
    case d.parent_id && Map.fetch(delegations, d.parent_id) do
      {:ok, %{deleg: %Delegation{} = parent}} ->
        [d | delegation_chain_links(parent, delegations)]

      _ ->
        [d]
    end
  end

  defp authority_ok(_op, [], _ancestors, _timelines), do: :ok

  defp authority_ok(op, roles_needed, ancestors, timelines) do
    anc = Map.get(ancestors, op.id, MapSet.new())

    Enum.reduce_while(roles_needed, :ok, fn role, _ ->
      tl = Map.fetch!(timelines, role)
      holder_at_deps = holder_from_acquires(tl.acquires, anc)

      cond do
        holder_at_deps != op.author ->
          {:halt, {:error, :not_holder}}

        stale_holder?(op, holder_at_deps, tl, ancestors) ->
          {:halt, {:error, :stale_holder}}

        true ->
          {:cont, :ok}
      end
    end)
  end

  # Holder = the holder set by the latest (canonical order) acquire visible in `anc`.
  defp holder_from_acquires(acquires, anc) do
    case holder_acquire_from(acquires, anc) do
      nil -> nil
      %{holder: h} -> h
    end
  end

  defp holder_acquire_from(acquires, anc) do
    acquires
    |> Enum.filter(&MapSet.member?(anc, &1.op_id))
    |> List.last()
  end

  # Author held the role at its causal position; is it superseded by a holder-change
  # the op never saw and that never saw the op (concurrent away-move)?
  defp stale_holder?(op, author, tl, ancestors) do
    anc = Map.get(ancestors, op.id, MapSet.new())

    acquire_index =
      tl.acquires
      |> Enum.with_index()
      |> Enum.filter(fn {a, _i} -> MapSet.member?(anc, a.op_id) and a.holder == author end)
      |> List.last()

    case acquire_index do
      nil ->
        false

      {_acquire, i} ->
        case Enum.at(tl.acquires, i + 1) do
          nil ->
            false

          %{op_id: next_op} ->
            not MapSet.member?(Map.get(ancestors, next_op, MapSet.new()), op.id)
        end
    end
  end

  defp all_roles(module) do
    field_roles =
      module.__lattice_fields__()
      |> Enum.map(fn {field, _spec} -> module.authority_role(field) end)
      |> Enum.reject(&is_nil/1)

    succession_roles = Map.keys(module.__lattice_succession__())
    MapSet.new(field_roles ++ succession_roles)
  end
end
