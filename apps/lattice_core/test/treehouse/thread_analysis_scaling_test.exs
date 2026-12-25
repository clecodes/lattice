defmodule Treehouse.ThreadAnalysisScalingTest do
  @moduledoc """
  Judging a Thread's posts and edits, or a Space's admissions, must grow about linearly
  with the log. Counted in reductions, which do not depend on how loaded the machine is.
  """
  use ExUnit.Case, async: true

  alias Lattice.{Authority, Log, Op, Sim}
  alias Treehouse.Invitation

  @n 600

  test "a chain of posts: doubling the log less than 2.5 times the work" do
    assert_near_linear(&chain/1)
  end

  test "two writers braided: doubling the log less than 2.5 times the work" do
    assert_near_linear(&braid/1)
  end

  test "edits that each name the one before: doubling the log less than 2.5 times the work" do
    assert_near_linear(&edits(&1, "alice"))
  end

  test "the same edits by someone else, all refused" do
    assert_near_linear(&edits(&1, "bob"), fn n, reasons -> map_size(reasons) == n end)
  end

  test "edits that name an edit only the merging posts have seen" do
    refused? = fn n, reasons -> map_size(reasons) == div(n, 2) end
    assert_near_linear(&unseen_target/1, refused?)
  end

  test "a Space's invitations and admissions" do
    assert_near_linear(&admissions/1, fn _n, reasons -> reasons == %{} end, Treehouse.Space)
  end

  defp assert_near_linear(
         build,
         expected? \\ fn _n, reasons -> reasons == %{} end,
         schema \\ Treehouse.Thread
       ) do
    [small, large] =
      for n <- [@n, 2 * @n], do: reductions(schema, build.(n), &expected?.(n, &1))

    assert large < small * 2.5,
           "analysis took #{small} reductions at #{@n} ops and #{large} at #{2 * @n}"
  end

  defp reductions(schema, log, expected?) do
    Task.async(fn ->
      {:reductions, before} = Process.info(self(), :reductions)
      analysis = Authority.analyze(schema, log)
      {:reductions, later} = Process.info(self(), :reductions)
      # Every command reached the application rule, and each paid for its checks.
      assert expected?.(analysis.reasons)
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

    {sim, alice} = Sim.grant(sim, "root", "alice", ops: [:post, :author_edit])
    {sim, bob} = Sim.grant(sim, "root", "bob", ops: [:post, :author_edit])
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

  defp edits(n, writer) do
    {sim, grants} = founded()
    post = post(sim, grants, "alice", Log.frontier(Sim.log(sim, "alice")), 0)

    {ops, _} =
      Enum.map_reduce(1..n, post.id, fn index, previous ->
        op = edit(sim, grants, writer, [previous], [post.id, previous, "edit #{index}"])
        {op, op.id}
      end)

    with_ops(sim, [post | ops])
  end

  # Half are edits of one edit their author never saw; half are posts that merge it in.
  defp unseen_target(n) do
    {sim, grants} = founded()
    post = post(sim, grants, "alice", Log.frontier(Sim.log(sim, "alice")), 0)
    unseen = edit(sim, grants, "alice", [post.id], [post.id, post.id, "unseen"])

    {edits, tip} =
      Enum.map_reduce(1..div(n, 2), post.id, fn index, previous ->
        op = edit(sim, grants, "alice", [previous], [post.id, unseen.id, "edit #{index}"])
        {op, op.id}
      end)

    deps = Enum.sort([tip, unseen.id])
    posts = for index <- 1..div(n, 2), do: post(sim, grants, "alice", deps, index)
    with_ops(sim, [post, unseen] ++ edits ++ posts)
  end

  defp edit(sim, grants, writer, deps, args) do
    {:ok, body} = Treehouse.Thread.command_body(:author_edit, args)
    Op.new(Sim.identity(sim, writer), sim.replica, deps, :command, body, cap: grants[writer].id)
  end

  defp admissions(n) do
    sim =
      Treehouse.Space
      |> Sim.new("treehouse:space:scaling", ["root", "alice"], seed: "space-scaling")
      |> Sim.create_replica("root")
      |> elem(0)
      |> Sim.sync_all()

    [cap | _] = sim.caps["root"]
    member = Sim.identity(sim, "alice")
    recipient = Base.encode64(member.pub)

    author = fn deps, name, args ->
      {:ok, body} = Treehouse.Space.command_body(name, args)
      Op.new(Sim.identity(sim, "root"), sim.replica, deps, :command, body, cap: cap.id)
    end

    thread = author.(Log.frontier(Sim.log(sim, "alice")), :create_thread, ["thread:a", "a"])

    {pairs, _} =
      Enum.map_reduce(1..div(n, 2), thread.id, fn _index, previous ->
        invite = author.([previous], :issue_invitation, [recipient, ["thread:a"]])
        acceptance = Invitation.accept(member, sim.replica, invite)
        args = [invite.id, recipient, "member", acceptance]
        admit = author.([invite.id], :admit_member, args)
        {[invite, admit], admit.id}
      end)

    with_ops(sim, [thread | List.flatten(pairs)])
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
