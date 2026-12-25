defmodule Lattice2.CausalContextDifferentialTest do
  @moduledoc """
  `Lattice.Authority` builds each command's causal context from its dependencies'
  contexts. These tests recompute that context from its definition, one command at a
  time, over generated multi-author, forked, multi-delegation logs and require the
  same values, and the same application verdict, for every schema that reaches the
  per-command walk.
  """
  use ExUnit.Case, async: false

  alias Lattice.{Authority, Dag, Log, Op, Sim}
  alias Mix.Tasks.Lattice.ExportVectors.{DualAuthorityFixture, PolicyFixture}
  alias Treehouse.Invitation

  @realms ["root", "alice", "bob", "carol"]
  @seeds 1..12
  @steps 45

  @schemas [
    Treehouse.Thread,
    Treehouse.Space,
    Toolshed.Tool,
    Toolshed.Shed,
    Township.Matter,
    Township.ElectionBoard,
    Lattice.Demo.Thread,
    DualAuthorityFixture,
    PolicyFixture
  ]

  for schema <- @schemas do
    test "#{inspect(schema)}: every command sees the context its definition describes" do
      schema = unquote(schema)

      compared =
        for seed <- @seeds, log <- logs(schema, seed), reduce: 0 do
          count -> count + compare!(schema, log)
        end

      assert compared > 100
    end
  end

  test "the Thread histories reach the verdicts that depend on earlier honored commands" do
    reasons =
      for seed <- @seeds,
          log <- logs(Treehouse.Thread, seed),
          {_id, reason} <- Authority.analyze(Treehouse.Thread, log).reasons,
          into: MapSet.new(),
          do: reason

    for reason <- [
          :application_archived_thread,
          :application_already_tombstoned,
          :application_target_quarantined,
          :application_target_not_visible
        ] do
      assert reason in reasons
    end
  end

  test "Thread verdicts around archives and tombstones across forks and merges" do
    sim =
      Treehouse.Thread
      |> Sim.new("causal:thread", ["root", "alice", "bob"], seed: "causal-thread")
      |> Sim.create_replica("root")
      |> elem(0)

    ops = [:post, :author_edit, :author_tombstone]
    {sim, _} = Sim.grant(sim, "root", "alice", ops: ops)
    # bob may not archive, so his archive is retained but not honored.
    {sim, _} = Sim.grant(sim, "root", "bob", ops: ops)
    sim = Sim.sync_all(sim)
    {sim, post} = Sim.command(sim, "alice", :post, ["first"])
    sim = Sim.sync_all(sim)
    {sim, refused} = Sim.command(sim, "bob", :archive_thread, [])
    {sim, after_refused} = Sim.command(sim, "bob", :post, ["still open"])
    # A tombstone by the wrong author is quarantined, so a later one still applies.
    {sim, foreign} = Sim.command(sim, "bob", :author_tombstone, [post.id, post.id])
    sim = Sim.sync_all(sim)
    {sim, own} = Sim.command(sim, "alice", :author_tombstone, [post.id, post.id])
    {sim, edit} = Sim.command(sim, "alice", :author_edit, [post.id, post.id, "late"])
    sim = Sim.sync_all(sim)
    {sim, _archive} = Sim.command(sim, "root", :archive_thread, [])
    {sim, concurrent} = Sim.command(sim, "alice", :post, ["concurrent"])
    sim = Sim.sync_all(sim)
    {sim, merged} = Sim.command(sim, "alice", :post, ["after merge"])

    log = Sim.log(sim, "alice")
    reasons = Authority.analyze(Treehouse.Thread, log).reasons

    assert reasons[refused.id] != nil
    assert reasons[after_refused.id] == nil
    assert reasons[foreign.id] == :application_wrong_author
    assert reasons[own.id] == nil
    assert reasons[edit.id] == :application_already_tombstoned
    assert reasons[concurrent.id] == nil
    assert reasons[merged.id] == :application_archived_thread
    assert compare!(Treehouse.Thread, log) > 0
  end

  test "Thread edit lineages: refused, malformed, unseen and foreign links at any depth" do
    met =
      for seed <- 1..60, {log, reasons} <- [lineage_log(seed)], reduce: MapSet.new() do
        met ->
          assert compare!(Treehouse.Thread, log) > 0
          MapSet.union(met, reasons)
      end

    # Each of these was the verdict on an edit that a later command led back through.
    for reason <- [
          :honored,
          :malformed_command,
          :operation_not_granted,
          :application_target_not_visible,
          :application_target_quarantined,
          :application_wrong_target,
          :application_wrong_author,
          :application_already_tombstoned
        ] do
      assert reason in met, "no lineage led through #{reason}"
    end
  end

  test "an edit names an op its author had not seen, until a merge brings it in" do
    {sim, grants} = lineage_founded()
    [root] = Log.frontier(Sim.log(sim, "alice"))
    say = &lineage_op(sim, grants, "alice", &1, &2, &3)

    post = say.([root], :post, ["p"])
    one = say.([post.id], :author_edit, [post.id, post.id, "1"])
    # Neither sees its target; `three` waits for `two`, which waits for `one`.
    two = say.([post.id], :author_edit, [post.id, one.id, "2"])
    three = say.([post.id], :author_edit, [post.id, two.id, "3"])
    early = say.([three.id, two.id], :author_edit, [post.id, three.id, "early"])
    merged = say.([early.id, one.id], :author_edit, [post.id, three.id, "merged"])

    log = lineage_log_of(sim, [post, one, two, three, early, merged])
    reasons = Authority.analyze(Treehouse.Thread, log).reasons

    assert reasons[one.id] == nil
    assert reasons[early.id] == :application_target_not_visible
    # Every link is there now, and the middle ones were refused.
    assert reasons[merged.id] == :application_target_quarantined
    assert compare!(Treehouse.Thread, log) > 0
  end

  test "a Space admission is refused after an honored revocation it saw, and only then" do
    sim =
      Treehouse.Space
      |> Sim.new("causal:space", @realms, seed: "causal-space")
      |> Sim.create_replica("root")
      |> elem(0)
      |> Sim.sync_all()

    alice = Sim.identity(sim, "alice")
    recipient = Base.encode64(alice.pub)
    {sim, _} = Sim.command(sim, "root", :create_thread, ["thread:a", "a"])
    {sim, invite} = Sim.command(sim, "root", :issue_invitation, [recipient, ["thread:a"]])
    admit = [invite.id, recipient, "member", Invitation.accept(alice, sim.replica, invite)]

    sim = Sim.sync_all(sim)
    # bob holds nothing, so his revocation is retained but not honored.
    {sim, refused} = Sim.command(sim, "bob", :revoke_invitation, [invite.id])
    sim = Sim.sync_all(sim)
    {sim, before} = Sim.command(sim, "root", :admit_member, admit)
    {sim, revoked} = Sim.command(sim, "root", :revoke_invitation, [invite.id])
    {sim, later} = Sim.command(sim, "root", :admit_member, admit)

    log = Sim.log(sim, "root")
    reasons = Authority.analyze(Treehouse.Space, log).reasons

    assert reasons[refused.id] != nil
    assert reasons[before.id] == nil
    assert reasons[revoked.id] == nil
    assert reasons[later.id] == :application_invalid_invitation
    assert compare!(Treehouse.Space, log) > 0
  end

  # --- comparison ----------------------------------------------------------

  test "an op stored under a key that is not its id is judged, not raised on" do
    root = Lattice.Identity.generate("root")
    replica = "treehouse:thread:misfiled"
    genesis = Lattice.Op.new(root, replica, [], :command, {:post, ["first"]})
    later = Lattice.Op.new(root, replica, ["misfiled"], :command, {:post, ["second"]})
    log = Lattice.Log.from_ops(replica, %{"misfiled" => genesis, later.id => later})

    assert %{reasons: %{}} = analysis = Lattice.Authority.analyze(Treehouse.Thread, log)
    assert Map.has_key?(analysis.reasons, later.id)
  end

  test "a target that is no op at all, or the post itself being an edit" do
    {sim, grants} = lineage_founded()
    [root] = Log.frontier(Sim.log(sim, "alice"))
    say = &lineage_op(sim, grants, "alice", &1, &2, &3)

    post = say.([root], :post, ["p"])
    odd = say.([post.id], :author_edit, [post.id, nil, "m"])
    next = say.([odd.id], :author_edit, [post.id, odd.id, "x"])
    assert compare!(Treehouse.Thread, lineage_log_of(sim, [post, odd, next])) > 0

    # Hand-numbered: the walk stops at the post, whatever that op itself names.
    self = %{say.([root], :author_edit, ["P", "missing", "p"]) | id: "P"}
    last = say.(["P"], :author_edit, ["P", "P", "x"])
    log = lineage_log_of(sim, [self, last])
    assert compare!(Treehouse.Thread, log) > 0

    assert Authority.analyze(Treehouse.Thread, log).reasons[last.id] ==
             :application_target_quarantined
  end

  test "a log that files an edit under another key is judged by the full walk" do
    {sim, grants} = lineage_founded()
    [root] = Log.frontier(Sim.log(sim, "alice"))
    say = &lineage_op(sim, grants, &1, &2, &3, &4)

    post = say.("alice", [root], :post, ["p"])
    refused = say.("carol", [post.id], :author_edit, [post.id, post.id, "not granted"])
    edit = say.("alice", [refused.id], :author_edit, [post.id, refused.id, "misfiled"])
    deps = [post.id, refused.id, "misfiled"]
    last = say.("alice", deps, :author_edit, [post.id, "misfiled", "last"])

    log = lineage_log_of(sim, [post, refused, last])
    log = Log.from_ops(log.replica, Map.put(Log.ops(log), "misfiled", edit))
    reasons = Authority.analyze(Treehouse.Thread, log).reasons

    # The misfiled edit's own refusal is recorded under its id, not its key.
    assert reasons[last.id] == :application_target_quarantined
  end

  defp compare!(schema, log) do
    {analysis, calls} = traced_analysis(schema, log)
    ops = Log.ops(log)
    {_, beacons} = Authority.analyze_with_beacon_evidence(schema, log)

    # Conflict losers are decided after the walk, so no command saw them as such.
    losers = for %{event: :command_conflict, op: id} <- analysis.audit, do: id
    reasons = Map.drop(analysis.reasons, losers)

    for {op, visible, context} <- calls do
      ancestors = Dag.ancestors(ops, op.id)

      expected = %{
        visible_ops: Map.take(ops, MapSet.to_list(ancestors)),
        verdicts: Map.new(ancestors, &{&1, Map.get(reasons, &1, :honored)}),
        valid_beacons:
          beacons
          |> Enum.filter(&MapSet.member?(ancestors, &1.op_id))
          |> Enum.sort_by(& &1.op_id)
      }

      assert visible == ancestors
      assert Map.delete(context, :causal_index) === expected

      # A context without the index makes a schema scan `visible_ops`, as before.
      assert schema.command_op_status(op, visible, context) ==
               schema.command_op_status(op, visible, expected)
    end

    length(calls)
  end

  # Every `command_op_status/3` call the judge makes, in order.
  defp traced_analysis(schema, log) do
    Code.ensure_loaded!(schema)
    parent = self()

    worker =
      spawn_link(fn ->
        receive do: (:go -> send(parent, {self(), Authority.analyze(schema, log)}))
        receive do: (:stop -> :ok)
      end)

    :erlang.trace_pattern({schema, :command_op_status, 3}, true, [])
    :erlang.trace(worker, true, [:call])
    send(worker, :go)

    analysis = receive do: ({^worker, result} -> result)
    ref = :erlang.trace_delivered(worker)
    calls = collect(worker, ref, [])
    :erlang.trace_pattern({schema, :command_op_status, 3}, false, [])
    send(worker, :stop)

    {analysis, calls}
  end

  defp collect(worker, ref, calls) do
    receive do
      {:trace, ^worker, :call, {_, :command_op_status, [op, visible, context]}} ->
        collect(worker, ref, [{op, visible, context} | calls])

      {:trace_delivered, ^worker, ^ref} ->
        Enum.reverse(calls)
    end
  end

  # --- generated histories -------------------------------------------------

  defp lineage_founded do
    sim =
      Treehouse.Thread
      |> Sim.new("causal:lineage", @realms, seed: "causal-lineage")
      |> Sim.create_replica("root")
      |> elem(0)

    all = [:post, :author_edit, :author_tombstone]

    {sim, grants} =
      Enum.reduce([{"alice", all}, {"bob", all}, {"carol", [:post]}], {sim, %{}}, fn
        {realm, ops}, {sim, grants} ->
          {sim, grant} = Sim.grant(sim, "root", realm, ops: ops)
          {sim, Map.put(grants, realm, grant)}
      end)

    {Sim.sync_all(sim), grants}
  end

  defp lineage_op(sim, grants, realm, deps, command, args) do
    Op.new(Sim.identity(sim, realm), sim.replica, Enum.sort(deps), :command, {command, args},
      cap: grants[realm].id
    )
  end

  defp lineage_log_of(sim, ops) do
    founded = Log.ops(Sim.log(sim, "alice"))
    Log.from_ops(sim.replica, Map.merge(founded, Map.new(ops, &{&1.id, &1})))
  end

  # Two posts and long lineages of edits over them, each edit naming any earlier edit,
  # seen or not. Returns the log and the verdicts of the edits some later command names.
  defp lineage_log(seed) do
    :rand.seed(:exsss, {seed, 11, 7})
    {sim, grants} = lineage_founded()
    root = Log.frontier(Sim.log(sim, "alice"))
    one = lineage_op(sim, grants, "alice", root, :post, ["one"])
    two = lineage_op(sim, grants, "bob", [one.id], :post, ["two"])

    ops =
      Enum.reduce(1..40, [two, one], fn step, ops ->
        deps = ops |> Enum.take(4) |> Enum.take_random(:rand.uniform(2)) |> Enum.map(& &1.id)
        # Mostly the first post and its own author, so that lineages grow long.
        post = if :rand.uniform(6) == 1, do: two, else: one
        realm = pick(["alice", "alice", "alice", "alice", "bob", "carol"])
        target = pick(Enum.take(ops, 3) ++ [post])

        {command, args} =
          case :rand.uniform(30) do
            1 -> {:author_tombstone, [post.id, target.id]}
            2 -> {:author_edit, [post.id, target.id, step]}
            3 -> {:post, ["more"]}
            _ -> {:author_edit, [post.id, target.id, "edit"]}
          end

        [lineage_op(sim, grants, realm, deps, command, args) | ops]
      end)

    log = lineage_log_of(sim, ops)
    verdicts = Authority.analyze(Treehouse.Thread, log).reasons

    named =
      for %Op{body: {_, [_, target | _]}} <- ops,
          %Op{body: {:author_edit, _}} <- [Log.ops(log)[target]],
          into: MapSet.new(),
          do: Map.get(verdicts, target, :honored)

    {log, named}
  end

  # The converged log, one realm's unconverged view, and a slice with missing
  # dependencies.
  defp logs(schema, seed) do
    :rand.seed(:exsss, {seed, :erlang.phash2(schema), 7})

    sim =
      schema
      |> Sim.new("causal:#{seed}", @realms, seed: "causal-#{seed}")
      |> Sim.create_replica("root")
      |> elem(0)

    commands = Enum.map(schema.__lattice_commands__(), &elem(&1, 0))
    roles = Map.keys(schema.__lattice_succession__())

    {sim, _} = Sim.grant(sim, "root", "alice", ops: commands, roles: roles, live: true)
    {sim, _} = Sim.grant(sim, "root", "bob", ops: subset(commands))
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.grant(sim, "alice", "carol", ops: subset(commands))
    {sim, _} = Sim.grant(sim, "root", "carol", ops: commands)

    sim = Enum.reduce(1..@steps, sim, fn _, sim -> step(sim, schema, commands) end)
    partial = Sim.log(sim, "bob")
    full = Sim.log(Sim.sync_all(sim), "root")
    ops = Log.ops(full)
    missing = ops |> Map.keys() |> Enum.sort() |> Enum.take_random(4)

    [full, partial, Log.from_ops(full.replica, Map.drop(ops, missing))]
  end

  defp step(sim, schema, commands) do
    realm = Enum.random(@realms)

    case :rand.uniform(20) do
      n when n <= 4 ->
        Sim.sync(sim, realm, Enum.random(@realms -- [realm]))

      5 ->
        sim |> Sim.beacon("root", :rand.uniform(6)) |> elem(0)

      6 ->
        sim |> Sim.request(realm, "ref", {:note, ["x"]}) |> elem(0)

      7 ->
        case Enum.take_random(own_caps(sim), 1) do
          [id] -> sim |> Sim.revoke("root", id) |> elem(0)
          [] -> sim
        end

      n ->
        command = Enum.random(commands)
        opts = if n == 8, do: [cap: :none], else: []
        {sim, _op} = Sim.command(sim, realm, command, args(sim, schema, realm, command), opts)
        sim
    end
  end

  # Only rarely revoke, and never root's own genesis capability.
  defp own_caps(sim) do
    if :rand.uniform(4) == 1,
      do: for(cap <- Map.get(sim.caps, "carol", []), do: cap.id),
      else: []
  end

  defp subset(commands), do: Enum.take_random(commands, max(1, length(commands) - 1))

  defp args(sim, Treehouse.Thread, realm, command) do
    # Mostly the author's own first posts, so that commands often meet an earlier
    # tombstone of the same post.
    pub = Sim.identity(sim, realm).pub
    ops = Log.ops(Sim.log(sim, realm))
    posts = ids(sim, realm, :post)
    own = Enum.filter(posts, &(ops[&1].author == pub))
    post = pick(Enum.take(if(own == [], do: posts, else: own), 2))

    edits =
      for id <- ids(sim, realm, :author_edit),
          match?(%Op{body: {:author_edit, [^post, _, _]}}, ops[id]),
          do: id

    target = if :rand.uniform(3) == 1, do: pick([post | edits]), else: post

    case command do
      :author_edit -> [post, target, "edit"]
      :author_tombstone -> [post, target]
      :moderator_tombstone -> [post, target]
      :archive_thread -> []
      _ -> ["text"]
    end
  end

  defp args(sim, Treehouse.Space, realm, command) do
    member = pick(["alice", "bob", "carol"])
    identity = Sim.identity(sim, member)
    recipient = Base.encode64(identity.pub)

    case command do
      :create_thread ->
        [pick(["thread:a", "thread:b"]), "title"]

      :issue_invitation ->
        threads =
          for {_, %Op{body: {:create_thread, [thread, _]}}} <- Log.ops(Sim.log(sim, realm)),
              uniq: true,
              do: thread

        [recipient, Enum.sort(threads)]

      :revoke_invitation ->
        [pick(ids(sim, realm, :issue_invitation))]

      :admit_member ->
        invitation = pick(ids(sim, realm, :issue_invitation))

        case Log.ops(Sim.log(sim, realm))[invitation] do
          %Op{body: {:issue_invitation, [invited, _]}} = op ->
            signer =
              Enum.find(
                Enum.map(@realms, &Sim.identity(sim, &1)),
                &(Base.encode64(&1.pub) == invited)
              )

            [invitation, invited, "member", Invitation.accept(signer, sim.replica, op)]

          nil ->
            [invitation, recipient, "member", "none"]
        end

      :remove_member ->
        [recipient]

      _ ->
        arity(Treehouse.Space, command)
    end
  end

  defp args(sim, PolicyFixture, realm, command) do
    case command do
      :reference -> [pick(ids(sim, realm, :source))]
      :claim -> [pick(["k1", "k2"]), "label"]
      _ -> ["label"]
    end
  end

  defp args(_sim, schema, _realm, command), do: arity(schema, command)

  defp arity(schema, command) do
    {_, params, _} = List.keyfind!(schema.__lattice_commands__(), command, 0)
    count = if is_integer(params), do: params, else: length(params)
    List.duplicate("value", count)
  end

  defp ids(sim, realm, command) do
    for {id, %Op{kind: :command, body: {^command, _}}} <- Enum.sort(Log.ops(Sim.log(sim, realm))),
        do: id
  end

  defp pick([]), do: "missing"
  defp pick(values), do: Enum.random(values)
end
