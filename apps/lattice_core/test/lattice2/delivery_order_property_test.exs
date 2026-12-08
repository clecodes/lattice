defmodule Lattice2.DeliveryOrderPropertyTest do
  @moduledoc """
  Delivery-order independence (plan 697). A realm's fully synced log is replayed
  into a fresh log in random orders; the op set, the authority verdicts and the
  materialized state must not depend on the order the ops arrived in.

  Order 1 respects dependencies; order 2 is an arbitrary shuffle that goes through
  the sync delivery path, which buffers ops whose dependencies are missing.
  """
  use ExUnit.Case, async: true
  use ExUnitProperties

  @moduletag timeout: 300_000

  alias Lattice.{Authority, Log, Sim, Sync}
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
      tuple({constant(:sync), idx(), idx()})
    ])
  end

  defp run(actions, seed) do
    sim = Sim.new(Thread, @replica, @realms, seed: seed)

    {sim, _g} =
      Sim.create_replica(sim, "r0", policies: %{moderator: %{successor: "r1", dormant_ticks: 2}})

    {sim, _} = Sim.grant(sim, "r0", "r1", ops: [:post, :set_title, :join, :leave])
    {sim, _} = Sim.grant(sim, "r0", "r2", ops: [:post, :set_title, :join, :leave])
    sim = Sim.sync_all(sim)

    {sim, _tick} = Enum.reduce(actions, {sim, 1}, &apply_action/2)

    sim =
      Enum.reduce(@realms, sim, fn a, acc ->
        Enum.reduce(@realms, acc, fn b, acc2 -> if a < b, do: Sim.heal(acc2, a, b), else: acc2 end)
      end)

    Sim.sync_all(sim)
  end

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

  # --- delivery orders -------------------------------------------------------

  # Repeatedly pick a random op whose deps are all already delivered.
  defp random_causal_order(ops, rand_seed) do
    :rand.seed(:exsss, {rand_seed, 2, 3})
    pick(ops, MapSet.new(), [])
  end

  defp pick([], _delivered, acc), do: Enum.reverse(acc)

  defp pick(remaining, delivered, acc) do
    ready = Enum.filter(remaining, fn op -> Enum.all?(op.deps, &MapSet.member?(delivered, &1)) end)
    # A ready set is never empty for a fully synced log (it is a DAG).
    op = Enum.random(ready)
    pick(List.delete(remaining, op), MapSet.put(delivered, op.id), [op | acc])
  end

  defp random_shuffle(ops, rand_seed) do
    :rand.seed(:exsss, {rand_seed, 5, 7})
    Enum.shuffle(ops)
  end

  defp assert_same(sim, ops_in_order) do
    original = Sim.log(sim, "r0")
    {fresh, report} = Sync.deliver(Log.new(original.replica), ops_in_order)

    assert report.pending == []
    assert Log.op_ids(fresh) == Log.op_ids(original)

    assert Authority.analyze(Thread, fresh).reasons ==
             Authority.analyze(Thread, original).reasons

    assert Lattice.state(Thread, fresh) == Sim.state(sim, "r0")
  end

  property "dependency-respecting delivery orders give the same ops, verdicts and state" do
    check all(
            actions <- list_of(action_gen(), max_length: 14),
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            order_seeds <- list_of(integer(1..1_000_000), length: 3),
            max_runs: 150
          ) do
      sim = run(actions, seed)
      ops = Log.topo_ops(Sim.log(sim, "r0"))

      for s <- order_seeds, do: assert_same(sim, random_causal_order(ops, s))
    end
  end

  property "arbitrary shuffled delivery (buffering missing deps) gives the same ops, verdicts and state" do
    check all(
            actions <- list_of(action_gen(), max_length: 14),
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            order_seeds <- list_of(integer(1..1_000_000), length: 3),
            max_runs: 150
          ) do
      sim = run(actions, seed)
      ops = Log.topo_ops(Sim.log(sim, "r0"))

      for s <- order_seeds, do: assert_same(sim, random_shuffle(ops, s))
    end
  end
end
