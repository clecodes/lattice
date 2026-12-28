defmodule Lattice2.DeliveryOrderPropertyTest do
  @moduledoc """
  Delivery-order independence (plan 697). A realm's fully synced log is replayed
  into a fresh log in random orders; the op set, the authority verdicts and the
  materialized state must not depend on the order the ops arrived in.

  Order 1 respects dependencies; order 2 is an arbitrary shuffle, with some ops
  repeated and some `deps` lists reordered and repeated (same ids), that goes
  through the sync delivery path, which buffers ops whose dependencies are
  missing. Each batch is then delivered a second time.
  """
  use ExUnit.Case, async: true
  use ExUnitProperties

  @moduletag timeout: 300_000

  alias Lattice.{Authority, AuthorityOracle, Dag, Log, Sim, Sync}
  alias Lattice.Demo.Thread

  @replica "replica:thread:order"
  @realms ["r0", "r1", "r2"]

  defp realm(i), do: Enum.at(@realms, i)
  defp idx, do: StreamData.member_of([0, 1, 2])

  defp action_gen do
    one_of([
      tuple({constant(:post), idx(), string(:alphanumeric, min_length: 1, max_length: 5)}),
      tuple({constant(:title), idx(), string(:alphanumeric, min_length: 1, max_length: 5)}),
      tuple({constant(:join), idx()}),
      tuple({constant(:leave), idx()}),
      tuple({constant(:lock), idx()}),
      tuple({constant(:unlock), idx()}),
      tuple({constant(:transfer), idx()}),
      tuple({constant(:partition), idx(), idx()}),
      tuple({constant(:heal), idx(), idx()}),
      tuple({constant(:sync), idx(), idx()}),
      tuple({constant(:revoke), idx()}),
      tuple({constant(:succeed), StreamData.integer(0..3)}),
      tuple({constant(:beacon), StreamData.integer(1..4)}),
      tuple({constant(:lease), idx(), StreamData.integer(1..4)}),
      tuple({constant(:heartbeat), idx()})
    ])
  end

  defp run(actions, seed) do
    sim = Sim.new(Thread, @replica, @realms, seed: seed)

    {sim, _g} =
      Sim.create_replica(sim, "r0", policies: %{moderator: %{successor: "r1", dormant_ticks: 2}})

    {sim, _} = Sim.grant(sim, "r0", "r1", ops: [:post, :set_title, :join, :leave])
    {sim, _} = Sim.grant(sim, "r0", "r2", ops: [:post, :set_title, :join, :leave])
    authored = all_ops(sim)
    sim = Sim.sync_all(sim)

    # Every op any realm authors, recorded before sync can move (or lose) it, so the
    # reference set does not depend on the delivery path under test.
    {sim, _tick, authored} =
      Enum.reduce(actions, {sim, 1, authored}, fn action, {sim, t, authored} ->
        {sim, t} = apply_action(action, {sim, t})
        {sim, t, if(authoring?(action), do: Map.merge(authored, all_ops(sim)), else: authored)}
      end)

    sim =
      Enum.reduce(@realms, sim, fn a, acc ->
        Enum.reduce(@realms, acc, fn b, acc2 -> if a < b, do: Sim.heal(acc2, a, b), else: acc2 end)
      end)

    {Sim.sync_all(sim), authored}
  end

  defp authoring?({kind, _i, _j}) when kind in [:partition, :heal, :sync], do: false
  defp authoring?(_action), do: true

  # Author-side union: a realm's own appends are in its log before any sync.
  defp all_ops(sim),
    do: Enum.reduce(@realms, %{}, &Map.merge(&2, Log.ops(Sim.log(sim, &1))))

  defp apply_action({:post, i, text}, {sim, t}),
    do: {elem(Sim.command(sim, realm(i), :post, [text]), 0), t}

  defp apply_action({:title, i, text}, {sim, t}),
    do: {elem(Sim.command(sim, realm(i), :set_title, [text]), 0), t}

  defp apply_action({:join, i}, {sim, t}),
    do: {elem(Sim.command(sim, realm(i), :join, [realm(i)]), 0), t}

  defp apply_action({:leave, i}, {sim, t}),
    do: {elem(Sim.command(sim, realm(i), :leave, [realm(i)]), 0), t}

  defp apply_action({:lock, i}, {sim, t}), do: {elem(Sim.command(sim, realm(i), :lock, []), 0), t}

  defp apply_action({:unlock, i}, {sim, t}),
    do: {elem(Sim.command(sim, realm(i), :unlock, []), 0), t}

  defp apply_action({:transfer, to_i}, {sim, t}) do
    case Enum.find(@realms, fn r -> Sim.holder(sim, r, :moderator) == Sim.identity(sim, r).pub end) do
      nil -> {sim, t}
      from -> {elem(Sim.transfer(sim, from, realm(to_i), :moderator, at_tick: t), 0), t + 1}
    end
  end

  defp apply_action({:partition, i, j}, {sim, t}),
    do: {if(i == j, do: sim, else: Sim.partition(sim, realm(i), realm(j))), t}

  defp apply_action({:heal, i, j}, {sim, t}), do: {Sim.heal(sim, realm(i), realm(j)), t}

  defp apply_action({:sync, i, j}, {sim, t}),
    do: {if(i == j, do: sim, else: Sim.sync(sim, realm(i), realm(j))), t}

  # Root (r0) revokes a delegation it issued to realm i; nothing to revoke is a no-op.
  defp apply_action({:revoke, i}, {sim, t}) do
    root = Sim.identity(sim, "r0").pub

    case Enum.find(Map.get(sim.caps, realm(i), []), &(&1.issuer == root)) do
      nil -> {sim, t}
      deleg -> {elem(Sim.revoke(sim, "r0", deleg.id), 0), t}
    end
  end

  # The configured successor (r1) claims the moderator role at an asserted tick
  # `t + delta`; the engine honors it only once the holder's last activity is at
  # least `dormant_ticks` (2) behind, so both an honored succession and a
  # :premature_succession refusal are reachable.
  defp apply_action({:succeed, delta}, {sim, t}),
    do: {elem(Sim.succeed(sim, "r1", :moderator, at_tick: t + delta), 0), t + delta + 1}

  # Root beacon at a small epoch; a non-monotonic one is quarantined by the engine.
  defp apply_action({:beacon, epoch}, {sim, t}),
    do: {elem(Sim.beacon(sim, "r0", epoch), 0), t}

  # Root grants a leased delegation to realm i.
  defp apply_action({:lease, i, epoch}, {sim, t}),
    do: {elem(Sim.grant(sim, "r0", realm(i), ops: [:post], expires_epoch: epoch), 0), t}

  # Heartbeat only from the realm that believes it holds the moderator role.
  defp apply_action({:heartbeat, i}, {sim, t}) do
    if Sim.holder(sim, realm(i), :moderator) == Sim.identity(sim, realm(i)).pub,
      do: {elem(Sim.heartbeat(sim, realm(i), :moderator, t), 0), t + 1},
      else: {sim, t}
  end

  # --- delivery orders -------------------------------------------------------

  # Repeatedly pick a random op whose deps are all already delivered.
  defp random_causal_order(ops, rand_seed) do
    :rand.seed(:exsss, {rand_seed, 2, 3})
    pick(ops, MapSet.new(), [])
  end

  defp pick([], _delivered, acc), do: Enum.reverse(acc)

  defp pick(remaining, delivered, acc) do
    ready =
      Enum.filter(remaining, fn op -> Enum.all?(op.deps, &MapSet.member?(delivered, &1)) end)

    # A ready set is never empty for a fully synced log (it is a DAG).
    op = Enum.random(ready)
    pick(List.delete(remaining, op), MapSet.put(delivered, op.id), [op | acc])
  end

  defp random_shuffle(ops, rand_seed) do
    :rand.seed(:exsss, {rand_seed, 5, 7})
    Enum.shuffle(ops)
  end

  # A shuffle that also repeats a random non-empty subset of the ops, so one batch
  # carries in-batch duplicates (for example child, child, genesis) that arrive both
  # before and after their dependencies. About half the entries carry altered
  # `deps`, so canonical and altered copies of one op arrive in either order.
  defp random_shuffle_with_duplicates(ops, rand_seed) do
    :rand.seed(:exsss, {rand_seed, 11, 13})

    (ops ++ Enum.take_random(ops, :rand.uniform(length(ops))))
    |> Enum.shuffle()
    |> Enum.map(fn op -> if :rand.uniform(2) == 1, do: alter_deps(op), else: op end)
  end

  # The signed bytes hold the sorted, de-duplicated list, so the id is unchanged.
  defp alter_deps(%{deps: []} = op), do: op

  defp alter_deps(%{deps: deps} = op) do
    extra = Enum.take_random(deps, :rand.uniform(length(deps)))
    %{op | deps: Enum.shuffle(deps ++ extra)}
  end

  defp assert_same(sim, authored, ops_in_order) do
    original = Sim.log(sim, "r0")
    {fresh, report} = Sync.deliver(Log.new(original.replica), ops_in_order)

    assert report.pending == []
    assert report.rejected == []
    assert report.quarantined == []
    # Each authored op is stored exactly once; every further copy is a duplicate.
    assert Enum.sort(report.accepted) == Enum.sort(Map.keys(authored))
    # Retry passes reorder the report, so compare which ids, not their order.
    ids = Enum.map(ops_in_order, & &1.id)
    assert Enum.sort(report.duplicate) == Enum.sort(ids -- Map.keys(authored))
    assert report.frontier_after == expected_frontier(authored)
    assert_log_matches(sim, authored, original, fresh)
    # No copy left structural evidence behind, reported or not.
    assert Log.quarantine(fresh) == []

    # Delivering the whole batch again changes nothing: every op is a duplicate.
    {again, report2} = Sync.deliver(fresh, ops_in_order)
    assert report2.accepted == [] and report2.pending == [] and report2.rejected == []
    assert report2.quarantined == []
    assert Enum.sort(report2.duplicate) == Enum.sort(ids)
    assert again == fresh
  end

  defp assert_log_matches(sim, authored, original, fresh) do
    assert Log.op_ids(fresh) == authored_ids(authored)
    # The causal frontier (the deps the next authored op signs) is the set of
    # authored ops no authored op depends on, whatever order the ops arrived in.
    assert Log.frontier(fresh) == expected_frontier(authored)

    # The whole analysis: reasons, quarantine set, holders and the rest.
    assert Authority.analyze(Thread, fresh) == Authority.analyze(Thread, original)

    assert Lattice.state(Thread, fresh) == Sim.state(sim, "r0")
  end

  # Computed from the authored ops directly, not through Log.frontier/1.
  defp expected_frontier(authored) do
    referenced = authored |> Map.values() |> Enum.flat_map(& &1.deps) |> MapSet.new()
    authored |> Map.keys() |> Enum.reject(&MapSet.member?(referenced, &1)) |> Enum.sort()
  end

  defp authored_ids(authored), do: authored |> Map.keys() |> MapSet.new()

  # Every realm's synced log holds exactly the ops that were authored.
  defp assert_synced_logs_complete(sim, authored) do
    for r <- @realms,
        do: assert(Log.op_ids(Sim.log(sim, r)) == authored_ids(authored), "realm #{r}")
  end

  # Once per history, on the original log: assert_same/3 then holds every delivery
  # order to that analysis.
  defp assert_oracle(sim) do
    log = Sim.log(sim, "r0")
    verdicts = AuthorityOracle.judge(Log.ops(log))
    assert AuthorityOracle.compare(Authority.analyze(Thread, log), verdicts) == :ok
  end

  property "dependency-respecting delivery orders give the same ops, verdicts and state" do
    check all(
            actions <- list_of(action_gen(), max_length: 14),
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            order_seeds <- list_of(integer(1..1_000_000), length: 3),
            max_runs: 150
          ) do
      {sim, authored} = run(actions, seed)
      assert_synced_logs_complete(sim, authored)
      assert_oracle(sim)
      ops = Dag.topo_sort(authored)

      for s <- order_seeds, do: assert_same(sim, authored, random_causal_order(ops, s))
    end
  end

  property "arbitrary shuffled delivery with duplicates (buffering missing deps) gives the same ops, verdicts and state" do
    check all(
            actions <- list_of(action_gen(), max_length: 14),
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            order_seeds <- list_of(integer(1..1_000_000), length: 3),
            max_runs: 150
          ) do
      {sim, authored} = run(actions, seed)
      assert_synced_logs_complete(sim, authored)
      assert_oracle(sim)
      ops = Dag.topo_sort(authored)

      for s <- order_seeds,
          do: assert_same(sim, authored, random_shuffle_with_duplicates(ops, s))
    end
  end

  test "reordered and repeated deps on every op give the same ops, verdicts and state" do
    actions = [
      {:partition, 0, 1},
      {:post, 0, "a"},
      {:post, 1, "b"},
      {:heal, 0, 1},
      {:sync, 0, 1},
      {:post, 0, "c"},
      {:revoke, 2},
      {:sync, 0, 2},
      {:post, 2, "after"},
      {:succeed, 3}
    ]

    {sim, authored} = run(actions, "deps")
    assert_oracle(sim)
    # The holder has moved, so a replay that fell back to the root would show.
    assert Sim.holder(sim, "r0", :moderator) == Sim.identity(sim, "r1").pub
    ops = Dag.topo_sort(authored)

    for alter <- [&Enum.reverse/1, &Enum.reverse(&1 ++ &1)] do
      altered = Enum.map(ops, &%{&1 | deps: alter.(&1.deps)})
      assert Enum.any?(Enum.zip(ops, altered), fn {a, b} -> a.deps != b.deps end)

      # Altered copies alone, then canonical and altered copies in both orders.
      for batch <- [altered, ops ++ altered, altered ++ ops],
          do: assert_same(sim, authored, batch)
    end
  end

  test "a post after the generated revoke keeps its :revoked_capability verdict through shuffled delivery" do
    {sim, authored} = run([{:revoke, 2}, {:sync, 0, 2}, {:post, 2, "after"}], "revoke")

    {:ok, body} = Thread.command_body(:post, ["after"])
    post = Enum.find(Map.values(authored), &(&1.kind == :command and &1.body == body))

    assert post, "the generated post was not authored"
    assert Sim.quarantined(sim, "r0", post.id) == {true, :revoked_capability}

    for s <- [1, 2, 3] do
      shuffled = random_shuffle(Dag.topo_sort(authored), s)
      {fresh, _report} = Sync.deliver(Log.new(Sim.log(sim, "r0").replica), shuffled)
      assert Map.get(Authority.analyze(Thread, fresh).reasons, post.id) == :revoked_capability
    end
  end

  test "a lapsed-lease post keeps its :lease_expired verdict through shuffled delivery" do
    actions = [{:lease, 1, 1}, {:beacon, 2}, {:sync, 0, 1}, {:post, 1, "late"}]
    {sim, authored} = run(actions, "lease")

    {:ok, body} = Thread.command_body(:post, ["late"])
    post = Enum.find(Map.values(authored), &(&1.kind == :command and &1.body == body))

    assert post, "the generated post was not authored"
    assert Sim.quarantined(sim, "r0", post.id) == {true, :lease_expired}

    for s <- [1, 2, 3] do
      shuffled = random_shuffle(Dag.topo_sort(authored), s)
      {fresh, _report} = Sync.deliver(Log.new(Sim.log(sim, "r0").replica), shuffled)
      assert Map.get(Authority.analyze(Thread, fresh).reasons, post.id) == :lease_expired
    end
  end
end
