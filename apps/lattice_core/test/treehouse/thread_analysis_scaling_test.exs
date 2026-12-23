defmodule Treehouse.ThreadAnalysisScalingTest do
  @moduledoc """
  Judging a Thread's posts must grow about linearly with the log. Counted in
  reductions, which do not depend on how loaded the machine is.
  """
  use ExUnit.Case, async: true

  alias Lattice.{Authority, Log, Op, Sim}

  @n 600

  test "a chain of posts: doubling the log less than 2.5 times the work" do
    assert_near_linear(&chain/1)
  end

  test "two writers braided: doubling the log less than 2.5 times the work" do
    assert_near_linear(&braid/1)
  end

  defp assert_near_linear(build) do
    [small, large] = for n <- [@n, 2 * @n], do: reductions(build.(n))

    assert large < small * 2.5,
           "analysis took #{small} reductions at #{@n} ops and #{large} at #{2 * @n}"
  end

  defp reductions(log) do
    Task.async(fn ->
      {:reductions, before} = Process.info(self(), :reductions)
      analysis = Authority.analyze(Treehouse.Thread, log)
      {:reductions, later} = Process.info(self(), :reductions)
      # Every post is honored, so each one paid for the archive check.
      assert analysis.reasons == %{}
      later - before
    end)
    |> Task.await(60_000)
  end

  defp founded do
    sim =
      Treehouse.Thread
      |> Sim.new("treehouse:thread:scaling", ["root", "alice", "bob"], seed: "thread-scaling")
      |> Sim.create_replica("root")
      |> elem(0)

    {sim, alice} = Sim.grant(sim, "root", "alice", ops: [:post])
    {sim, bob} = Sim.grant(sim, "root", "bob", ops: [:post])
    {Sim.sync_all(sim), %{"alice" => alice, "bob" => bob}}
  end

  defp chain(n) do
    {sim, grants} = founded()

    {ops, _} =
      Enum.map_reduce(1..n, Log.frontier(Sim.log(sim, "alice")), fn index, deps ->
        op = post(sim, grants, "alice", deps, index)
        {op, [op.id]}
      end)

    with_ops(sim, ops)
  end

  # Each round, both writers post on top of both posts of the round before, so
  # neither dependency's causal past contains the other's.
  defp braid(n) do
    {sim, grants} = founded()

    {rounds, _} =
      Enum.map_reduce(1..div(n, 2), Log.frontier(Sim.log(sim, "alice")), fn index, deps ->
        ops = for writer <- ["alice", "bob"], do: post(sim, grants, writer, deps, index)
        {ops, Enum.map(ops, & &1.id)}
      end)

    with_ops(sim, List.flatten(rounds))
  end

  defp post(sim, grants, writer, deps, index) do
    {:ok, body} = Treehouse.Thread.command_body(:post, ["post #{index}"])

    Op.new(Sim.identity(sim, writer), sim.replica, deps, :command, body, cap: grants[writer].id)
  end

  defp with_ops(sim, ops) do
    founded = Log.ops(Sim.log(sim, "alice"))
    Log.from_ops(sim.replica, Map.merge(founded, Map.new(ops, &{&1.id, &1})))
  end
end
