defmodule Township.ReadModelTest do
  use ExUnit.Case, async: true

  alias Lattice.{Attestation, Identity, Log, Sim}
  alias Township.{AuditBundle, Matter, ReadModel}

  @repo_root Path.expand("../../../..", __DIR__)
  @tracked_dir Path.join(@repo_root, "artifacts/township")
  @replica "replica:matter:read-model-denied"

  test "observe derives the five instrument inputs without mixing their trust boundaries" do
    preload_lattice_core()
    {:ok, log} = Log.restore(Path.join(@tracked_dir, "matter.log"))
    labels = tracked_labels()

    alice = Identity.from_seed("realm:alice", <<9::256>>)
    bob = Identity.from_seed("realm:bob", <<10::256>>)
    carol = Identity.from_seed("realm:carol", <<11::256>>)
    {_alice_token, alice_vouch} = Attestation.cast_vouch(Attestation.Stub, alice, :approve)
    {_bob_token, bob_vouch} = Attestation.cast_vouch(Attestation.Stub, bob, :approve)
    {_carol_token, carol_vouch} = Attestation.cast_vouch(Attestation.Stub, carol, :reject)

    model =
      ReadModel.observe(log,
        labels: labels,
        vouches: [alice_vouch, bob_vouch, carol_vouch]
      )

    assert model.threads == %{
             title: "Zoning variance #24",
             summary: "Leaning approve (clerk edit)",
             posts: [
               "resident: I'll attend",
               "clerk: hearing Tuesday 6pm",
               "resident: posted while offline"
             ],
             clerk_locked?: true
           }

    assert model.members == %{current: ["clerk", "resident"], denied: []}

    assert model.roles.holders == %{clerk: "xI19LiI0w767"}
    assert model.roles.quarantine == ["H32KUYuAjLsX6RSoXWwSYKUZSivCavpQ7i38_EInp6k"]

    assert model.roles.reasons == %{
             "H32KUYuAjLsX6RSoXWwSYKUZSivCavpQ7i38_EInp6k" => :not_holder
           }

    assert model.roles.audit == [
             %{
               event: :command_quarantine,
               op: "H32KUYuAjLsX6RSoXWwSYKUZSivCavpQ7i38_EInp6k",
               reason: :not_holder
             }
           ]

    assert model.attest == %{
             tally: %{outcome: :approve, counts: %{approve: 2, reject: 1}},
             receipt_free?: false,
             status: :stubbed
           }

    assert String.starts_with?(
             model.op_dag.replica,
             "replica:matter:zoning-variance-24#root:"
           )

    assert length(model.op_dag.nodes) > 10
    assert Enum.any?(model.op_dag.nodes, &(&1.status == "quarantined"))
    assert model.op_dag.frontier != []

    assert Enum.any?(model.trust_graph.nodes, &(&1.label == "clerk " <> &1.id))
    assert Enum.any?(model.trust_graph.nodes, &(&1.label == "resident " <> &1.id))

    unlabelled =
      ReadModel.observe(log,
        labels: %{},
        vouches: [alice_vouch, bob_vouch, carol_vouch]
      )

    assert Map.delete(model, :trust_graph) == Map.delete(unlabelled, :trust_graph)

    assert strip_graph_labels(model.trust_graph) ==
             strip_graph_labels(unlabelled.trust_graph)

    {denied_log, denied_op_id} = denied_admission_log()
    denied = ReadModel.observe(denied_log).members.denied

    assert denied == [
             %{
               op_id: denied_op_id,
               command: :admit,
               member: "intruder",
               reason: :no_capability
             }
           ]

    refute "intruder" in ReadModel.observe(denied_log).members.current
  end

  @tag :prose_pin
  test "Plan 122 records the instrument read model without claiming rendered UI" do
    plan = File.read!(Path.join(@repo_root, "plans/122-township-instrument-read-model-g1.md"))
    plans_index = File.read!(Path.join(@repo_root, "plans/README.md"))
    build_map = File.read!(Path.join(@repo_root, "TOWNSHIP_BUILD_MAP.md"))

    assert plan =~ ~r/## Status\s+DONE/
    assert plan =~ "Township.ReadModel.observe/2"
    assert plan =~ "Vouches and coercion tokens never enter the Matter log"
    assert plan =~ "does not build Phoenix, LiveView, Vue"

    assert build_map =~ ~r/Plan 122 adds the\s+Township\s+instrument read model/
    assert build_map =~ "plans 023-133"
    assert build_map =~ "read-model foundation"

    assert plans_index =~
             "| 122 | Township instrument read model | P1 | M | 121 | DONE |"
  end

  test "observe tolerates ill-formed delegation fields and omits their trust-graph edge" do
    {baseline, _} = listform_log(nil)
    base_edges = ReadModel.observe(baseline, labels: %{}, vouches: []).trust_graph.edges

    for field <- [:roles, :ops] do
      {log, op_id} = listform_log(field)
      model = ReadModel.observe(log, labels: %{}, vouches: [])
      graph = model.trust_graph

      assert length(graph.edges) == length(base_edges), "field #{field}"
      assert graph.edges == base_edges
      assert graph.omitted == [op_id], "field #{field}"
    end
  end

  test "an honest log reports no omitted delegations" do
    {baseline, nil} = listform_log(nil)
    assert ReadModel.observe(baseline, labels: %{}, vouches: []).trust_graph.omitted == []
  end

  test "a malformed transfer/succeed role is counted as omitted" do
    sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-listform")
    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, good} = Sim.grant(sim, "clerk", "resident", ops: [:post], roles: [:clerk])
    {sim, transfer} = Sim.append(sim, "clerk", :authority, {:transfer, %{}, good, 0})
    {sim, _heartbeat} = Sim.append(sim, "clerk", :authority, {:heartbeat, %{}, 0})
    {sim, succeed} = Sim.append(sim, "clerk", :authority, {:succeed, %{}, good, 0})
    {sim, _revoke} = Sim.revoke(sim, "clerk", good.id)
    log = sim |> Sim.sync_all() |> Sim.log("clerk")

    assert ReadModel.observe(log, labels: %{}, vouches: []).trust_graph.omitted ==
             [transfer.id, succeed.id]
  end

  test "trust-graph exports without omitted delegations are byte-identical" do
    alias Lattice.Graph.Export

    snapshot = %{
      nodes: [%{id: "a", kind: "realm", label: "A"}, %{id: "b", kind: "realm", label: "B"}],
      edges: [%{from: "a", to: "b", kind: "grant ops=[post]"}]
    }

    # Pinned pre-row-306 bytes.
    dot = """
    digraph lattice {
      "a" [label="A", shape="ellipse"];
      "b" [label="B", shape="ellipse"];
      "a" -> "b" [label="grant ops=[post]"];
    }\
    """

    mermaid = """
    graph TD
      n_a["A"]
      n_b["B"]
      n_a -->|"grant ops=[post]"| n_b\
    """

    for {format, expected} <- [dot: dot, mermaid: mermaid],
        graph <- [snapshot, Map.put(snapshot, :omitted, []), %{nodes: [], edges: []}] do
      bytes = Export.export(graph, format)
      if graph.nodes != [], do: assert(bytes == expected), else: refute(bytes =~ "omitted")
      assert bytes == Export.export(Map.put(graph, :omitted, []), format)
    end

    assert Export.export(Map.put(snapshot, :omitted, ["x", "y"]), :dot) ==
             String.replace(
               dot,
               "digraph lattice {\n",
               "digraph lattice {\n  // omitted 2 ill-formed delegation op(s): x y\n"
             )
  end

  test "observe survives a malformed role or non-binary audience in transfer/succeed/grant bodies" do
    {baseline, _} = listform_log(nil)
    base = ReadModel.observe(baseline, labels: %{}, vouches: [])

    bodies = [
      fn good -> {:transfer, %{}, %{good | roles: [:clerk]}, 0} end,
      fn good -> {:succeed, %{}, %{good | roles: [:clerk]}, 0} end,
      fn good -> {:grant, %{good | roles: [:clerk], audience: 7}} end,
      fn good -> {:transfer, :clerk, %{good | audience: 7}, 0} end
    ]

    for build <- bodies do
      sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-listform")
      {sim, _genesis} = Sim.create_replica(sim, "clerk")
      {sim, good} = Sim.grant(sim, "clerk", "resident", ops: [:post], roles: [:clerk])
      {sim, _} = Sim.append(sim, "clerk", :authority, build.(good))
      log = sim |> Sim.sync_all() |> Sim.log("clerk")

      model = ReadModel.observe(log, labels: %{}, vouches: [])
      assert model.trust_graph.edges == base.trust_graph.edges
      assert is_list(model.op_dag.nodes)
    end
  end

  test "observe keeps the trust-graph edge for a legacy Canonical.Atom transfer/succeed role" do
    for kind <- [:transfer, :succeed] do
      edges =
        for role <- [:clerk, %Lattice.Canonical.Atom{name: "clerk"}] do
          sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-listform")
          {sim, _genesis} = Sim.create_replica(sim, "clerk")
          {sim, good} = Sim.grant(sim, "clerk", "resident", ops: [:post], roles: [:clerk])
          {sim, _} = Sim.append(sim, "clerk", :authority, {kind, role, good, 0})
          log = sim |> Sim.sync_all() |> Sim.log("clerk")
          ReadModel.observe(log, labels: %{}, vouches: []).trust_graph.edges
        end

      [atom_edges, wrapped_edges] = edges
      assert wrapped_edges == atom_edges
      assert Enum.any?(wrapped_edges, &String.starts_with?(&1.kind, "#{kind}:clerk"))
    end
  end

  test "observe and ReplicaSnapshot survive short-binary audience or issuer" do
    {baseline, _} = listform_log(nil)
    base = ReadModel.observe(baseline, labels: %{}, vouches: [])

    for {build, marker} <- [
          {fn good -> {:grant, %{good | audience: <<1>>}} end, "grant -> (malformed)"},
          {fn good -> {:grant, %{good | issuer: <<1>>}} end, nil}
        ] do
      sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-listform")
      {sim, _genesis} = Sim.create_replica(sim, "clerk")
      {sim, good} = Sim.grant(sim, "clerk", "resident", ops: [:post], roles: [:clerk])
      {sim, _} = Sim.append(sim, "clerk", :authority, build.(good))
      log = sim |> Sim.sync_all() |> Sim.log("clerk")

      model = ReadModel.observe(log, labels: %{}, vouches: [])
      assert model.trust_graph.edges == base.trust_graph.edges
      labels = Enum.map(Lattice.Graph.ReplicaSnapshot.build(Matter, log).nodes, & &1.label)

      if marker, do: assert(Enum.any?(labels, &String.contains?(&1, marker)), inspect(labels))
    end
  end

  test "a validly signed leased grant to a short-binary audience keeps a nil fingerprint" do
    sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-short-lease")
    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    clerk = Sim.identity(sim, "clerk")
    genesis = Enum.find(sim.caps["clerk"], &is_nil(&1.parent_id))

    short =
      Lattice.Authority.Delegation.new(clerk, sim.replica, <<1>>,
        ops: [:post],
        parent_id: genesis.id,
        expires_epoch: 4
      )

    assert Lattice.Authority.Delegation.valid_sig?(short)
    {sim, _} = Sim.append(sim, "clerk", :authority, {:grant, short})
    model = sim |> Sim.sync_all() |> Sim.log("clerk") |> ReadModel.observe()

    assert [%{delegation_id: id, audience: nil, issuer: issuer, status: status}] =
             model.roles.leases

    assert id == short.id
    assert issuer == Identity.fingerprint(clerk.pub)
    assert status == :active
    assert is_binary(Jason.encode!(model.roles.leases))
  end

  test "observe survives non-integer transfer, succeed and heartbeat ticks" do
    for {build, expected} <- [
          {fn good -> {:transfer, :clerk, good, %{}} end, "transfer :clerk -> "},
          {fn good -> {:succeed, :clerk, good, %{}} end, "succeed :clerk @t%{}"},
          {fn _good -> {:heartbeat, :clerk, %{}} end, "heartbeat :clerk @t%{}"}
        ] do
      sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-listform")
      {sim, _genesis} = Sim.create_replica(sim, "clerk")
      {sim, good} = Sim.grant(sim, "clerk", "resident", ops: [:post], roles: [:clerk])
      {sim, _} = Sim.append(sim, "clerk", :authority, build.(good))
      log = sim |> Sim.sync_all() |> Sim.log("clerk")

      assert is_list(ReadModel.observe(log, labels: %{}, vouches: []).op_dag.nodes)
      labels = Enum.map(Lattice.Graph.ReplicaSnapshot.build(Matter, log).nodes, & &1.label)

      assert Enum.any?(
               labels,
               &(String.contains?(&1, expected) and String.contains?(&1, "@t%{}"))
             ),
             inspect(labels)
    end
  end

  # Row 157: chronology, beacons and leases from Authority.observe/2.
  test "the tracked matter log observes a fingerprinted clerk chronology and no leases" do
    preload_lattice_core()
    {:ok, log} = Log.restore(Path.join(@tracked_dir, "matter.log"))
    model = ReadModel.observe(log, labels: tracked_labels())

    assert [_ | _] = clerk = model.roles.chronology.clerk
    assert List.last(clerk).holder == model.roles.holders.clerk
    assert Enum.all?(clerk, &(is_binary(&1.holder) and String.length(&1.holder) == 12))
    assert model.roles.beacons == %{valid: [], max_epoch: nil}
    assert model.roles.leases == []
  end

  test "leases report lapsed, revoked and active status with fingerprinted keys" do
    sim = Sim.new(Matter, @replica, ["clerk", "resident", "neighbor"], seed: "read-model-lease")
    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, lapsed} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    {sim, active} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 9)
    {sim, revoked} = Sim.grant(sim, "clerk", "neighbor", ops: [:post], expires_epoch: 9)
    {sim, _revoke} = Sim.revoke(sim, "clerk", revoked.id)
    {sim, revoked_lapsed} = Sim.grant(sim, "clerk", "neighbor", ops: [:post], expires_epoch: 3)
    {sim, _revoke} = Sim.revoke(sim, "clerk", revoked_lapsed.id)
    {sim, _beacon} = Sim.beacon(sim, "clerk", 5)
    sim = Sim.sync_all(sim)
    model = ReadModel.observe(Sim.log(sim, "clerk"))
    by_id = Map.new(model.roles.leases, &{&1.delegation_id, &1})
    clerk_fp = Identity.fingerprint(Sim.identity(sim, "clerk").pub)

    assert %{status: :lapsed, expired?: true, expires_epoch: 3, issuer: ^clerk_fp} =
             by_id[lapsed.id]

    assert %{status: :active, expired?: false, expires_epoch: 9} = by_id[active.id]
    assert %{status: :revoked, expired?: false} = by_id[revoked.id]
    # Verdict's precedence puts revoked before lapsed; expired? is the live-path rule.
    assert %{status: :revoked, expired?: true} = by_id[revoked_lapsed.id]

    assert by_id[active.id].audience ==
             Identity.fingerprint(Sim.identity(sim, "resident").pub)

    assert model.roles.beacons.max_epoch == 5
  end

  # Row 157 review: lease status and expiry are batched, so observation cost tracks
  # one judge pass, not one pass per lease. Before the batch, 120 leases took ~220x
  # an analyze/2 pass; the bound is a wide ratio, never an absolute time.
  test "observing a many-lease log costs a few judge passes, not one per lease" do
    sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-many-leases")
    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    sim =
      Enum.reduce(1..120, sim, fn epoch, acc ->
        {acc, _} = Sim.grant(acc, "clerk", "resident", ops: [:post], expires_epoch: epoch)
        acc
      end)

    log = Sim.log(sim, "clerk")
    model = ReadModel.observe(log)
    assert length(model.roles.leases) == 120
    assert Enum.all?(model.roles.leases, &(&1.status == :active and not &1.expired?))

    analyze_us = min_time(fn -> Lattice.Authority.analyze(Matter, log) end)
    observe_us = min_time(fn -> ReadModel.observe(log) end)

    assert observe_us < 25 * max(analyze_us, 1),
           "observe #{observe_us} us vs analyze #{analyze_us} us"
  end

  defp min_time(fun) do
    1..3 |> Enum.map(fn _ -> fun |> :timer.tc() |> elem(0) end) |> Enum.min()
  end

  # Row 325: Matter command arguments are attacker-shaped. Every text slot of the
  # model and of each replay frame is valid UTF-8; anything else is the marker.
  @tag :tmp_dir
  test "non-text Matter values and denied members render as the malformed marker",
       %{tmp_dir: tmp_dir} do
    {log, denied_id} = malformed_text_log()

    # Non-vacuity: the raw terms reached materialized state.
    raw = Lattice.state(Matter, log)
    assert raw.title == <<255>>
    assert {:x, 1} = raw.summary
    assert %{} in raw.posts
    assert {:m, 1} in raw.members

    model = ReadModel.observe(log)
    assert model.threads.title == "(malformed)"
    assert model.threads.summary == "(malformed)"
    assert model.threads.posts == ["(malformed)", "ok", "(malformed)"]
    assert "(malformed)" in model.members.current
    assert "good" in model.members.current

    assert [%{op_id: ^denied_id, command: :admit, member: "(malformed)", reason: :no_capability}] =
             model.members.denied

    assert is_binary(Jason.encode!(model.threads))
    assert is_binary(Jason.encode!(model.members))
    replay = ReadModel.replay(log)
    assert is_binary(Jason.encode!(replay))

    for %{"state" => state} <- replay["frames"],
        text <- [state["title"], state["summary"] | state["posts"] ++ state["members"]],
        do: assert(is_binary(text) and String.valid?(text), inspect(state))

    assert {:ok, _manifest} = AuditBundle.write(tmp_dir, log)
    assert AuditBundle.verify(tmp_dir) == :ok
  end

  defp malformed_text_log do
    sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-malformed")
    {sim, _genesis} = Sim.create_replica(sim, "clerk")

    {sim, _grant} =
      Sim.grant(sim, "clerk", "resident", ops: [:post, :set_title, :set_summary, :admit])

    sim = Sim.sync_all(sim)

    sim =
      Enum.reduce(
        [
          set_title: <<255>>,
          set_summary: {:x, 1},
          post: %{},
          post: "ok",
          post: <<0xC3>>,
          admit: {:m, 1},
          admit: "good"
        ],
        sim,
        fn {command, arg}, sim ->
          {sim, _op} = Sim.command(sim, "resident", command, [arg])
          sim
        end
      )

    {sim, denied} = Sim.command(sim, "resident", :admit, [<<255>>], cap: :none)
    {sim |> Sim.sync_all() |> Sim.log("clerk"), denied.id}
  end

  defp listform_log(field) do
    sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model-listform")
    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, good} = Sim.grant(sim, "clerk", "resident", ops: [:post], roles: [:clerk])

    {sim, op_id} =
      case field do
        nil ->
          {sim, nil}

        f ->
          bad = %{good | f => MapSet.to_list(Map.fetch!(good, f))}
          {sim, op} = Sim.append(sim, "clerk", :authority, {:grant, bad})
          {sim, op.id}
      end

    {sim |> Sim.sync_all() |> Sim.log("clerk"), op_id}
  end

  defp denied_admission_log do
    sim = Sim.new(Matter, @replica, ["clerk", "resident"], seed: "read-model")
    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    {sim, _grant} = Sim.grant(sim, "clerk", "resident", ops: [:admit, :post])
    sim = Sim.sync_all(sim)
    {sim, _admit} = Sim.command(sim, "clerk", :admit, ["resident"])
    {sim, denied} = Sim.command(sim, "resident", :admit, ["intruder"], cap: :none)
    sim = Sim.sync_all(sim)
    {Sim.log(sim, "clerk"), denied.id}
  end

  defp tracked_labels do
    @tracked_dir
    |> Path.join("manifest.json")
    |> File.read!()
    |> Jason.decode!()
    |> Map.fetch!("labels")
  end

  defp preload_lattice_core do
    :lattice_core
    |> Application.spec(:modules)
    |> Enum.each(&Code.ensure_loaded/1)
  end

  defp strip_graph_labels(graph) do
    update_in(graph.nodes, fn nodes -> Enum.map(nodes, &Map.delete(&1, :label)) end)
  end
end
