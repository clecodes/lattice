defmodule Lattice2.DelegationChainCostTest do
  @moduledoc """
  Row 694: a delegation chain is validated once per delegation, not once per descendant.

  Verdicts are pinned for an honest 200-deep chain, a chain with a forged signature at
  depth 100, and a chain that widens its parent's ops at depth 100. The cost claim is
  counted (calls to `Delegation.valid_sig?/1`), never timed.
  """
  # `:erlang.trace_pattern/3` is VM-wide, so this module must not run beside others.
  use ExUnit.Case, async: false

  alias Lattice.Authority
  alias Lattice.Authority.{Continuation, Delegation}
  alias Lattice.{Log, Op, Sim}

  @replica "replica:thread:row694-chain"
  @depth 200

  # Builds one log: genesis by realm r0, then grant i is issued by r<i> to r<i+1>
  # with parent = the previous delegation. `forge_at` corrupts that grant's signature;
  # `widen_at` gives that grant an op its parent does not hold.
  defp build(opts \\ []) do
    forge_at = Keyword.get(opts, :forge_at)
    widen_at = Keyword.get(opts, :widen_at)
    names = for i <- 0..@depth, do: "r#{i}"
    sim = Sim.new(Lattice.Demo.Thread, @replica, names, seed: "row694")
    {sim, genesis_op} = Sim.create_replica(sim, "r0", ops: [:post])
    genesis = hd(sim.caps["r0"])
    log = Log.append!(Log.new(sim.replica), genesis_op)

    {log, delegs, grant_ops, _parent} =
      Enum.reduce(0..(@depth - 1), {log, [], [], genesis}, fn i, {log, delegs, ops, parent} ->
        issuer = Sim.identity(sim, "r#{i}")
        audience = Sim.identity(sim, "r#{i + 1}")
        grant_ops = if i == widen_at, do: [:post, :lock], else: [:post]

        d =
          Delegation.new(issuer, sim.replica, audience.pub,
            ops: grant_ops,
            parent_id: parent.id
          )

        d = if i == forge_at, do: %{d | sig: <<0::512>>}, else: d

        op = Op.new(issuer, sim.replica, Log.frontier(log), :authority, {:grant, d})
        {Log.append!(log, op), delegs ++ [d], ops ++ [op], d}
      end)

    {log, genesis, delegs, grant_ops}
  end

  # {reasons per grant index, quarantined grant indices, active-by-index}
  defp verdicts({log, genesis, delegs, grant_ops}) do
    analysis = Authority.analyze(Lattice.Demo.Thread, log)

    reasons =
      grant_ops
      |> Enum.with_index()
      |> Enum.flat_map(fn {op, i} ->
        case Map.fetch(analysis.reasons, op.id) do
          {:ok, reason} -> [{i, reason}]
          :error -> []
        end
      end)

    quarantined =
      for {op, i} <- Enum.with_index(grant_ops), MapSet.member?(analysis.quarantine, op.id), do: i

    ids = [genesis.id | Enum.map(delegs, & &1.id)]
    active = Authority.delegations_active(log, ids)

    # The single-id entry point must agree with the batch one (sampled: each call
    # re-analyses the whole log).
    for i <- [0, 99, 100, 101, @depth - 1] do
      d = Enum.at(delegs, i)
      assert Authority.delegation_active?(log, d.id) == Map.fetch!(active, d.id)
    end

    {Map.new(reasons), quarantined, for(d <- delegs, do: Map.fetch!(active, d.id))}
  end

  test "the chain is the shape the fixtures claim" do
    {_log, genesis, delegs, _ops} = build()
    assert length(delegs) == @depth
    assert hd(delegs).parent_id == genesis.id

    delegs
    |> Enum.chunk_every(2, 1, :discard)
    |> Enum.each(fn [a, b] -> assert b.parent_id == a.id end)
  end

  test "an honest chain is fully honored" do
    {reasons, quarantined, active} = verdicts(build())
    assert reasons == %{}
    assert quarantined == []
    assert Enum.all?(active)
  end

  test "a forged signature at depth 100 invalidates that delegation and every descendant" do
    {reasons, quarantined, active} = verdicts(build(forge_at: 100))
    assert quarantined == Enum.to_list(100..(@depth - 1))

    assert reasons ==
             Map.new(100..(@depth - 1), fn
               100 -> {100, :bad_delegation_sig}
               i -> {i, :invalid_parent}
             end)

    assert active == for(i <- 0..(@depth - 1), do: i < 100)
  end

  test "a delegation widening its parent's ops at depth 100 fails attenuation below it" do
    {reasons, quarantined, active} = verdicts(build(widen_at: 100))
    assert quarantined == Enum.to_list(100..(@depth - 1))

    assert reasons ==
             Map.new(100..(@depth - 1), fn
               100 -> {100, :not_attenuated}
               i -> {i, :invalid_parent}
             end)

    assert active == for(i <- 0..(@depth - 1), do: i < 100)
  end

  test "an honest chain's analysis checks each signature at most twice" do
    {log, genesis, delegs, _ops} = build()
    {analysis, per_id} = sig_checks(fn -> Authority.analyze(Lattice.Demo.Thread, log) end)
    assert MapSet.size(analysis.quarantine) == 0
    assert_bounded(per_id, genesis, delegs)
  end

  test "a rejected verdict is cached: the widening grant is checked at most twice" do
    {log, genesis, delegs, _ops} = build(widen_at: 100)
    {analysis, per_id} = sig_checks(fn -> Authority.analyze(Lattice.Demo.Thread, log) end)
    assert MapSet.size(analysis.quarantine) == @depth - 100
    assert_bounded(per_id, genesis, delegs)
  end

  test "the batch helper checks each requested chain's signatures at most twice" do
    {log, genesis, delegs, _ops} = build()
    ids = [genesis.id | Enum.map(delegs, & &1.id)]
    {active, per_id} = sig_checks(fn -> Authority.delegations_active(log, ids) end)
    assert map_size(active) == length(ids)
    assert Enum.all?(Map.values(active))
    assert_bounded(per_id, genesis, delegs)
  end

  test "repeated introductions of one delegation check its signature at most twice" do
    names = ["root", "member"]
    sim = Sim.new(Lattice.Demo.Thread, @replica, names, seed: "row694-repeat")
    {sim, genesis_op} = Sim.create_replica(sim, "root", ops: [:post])
    genesis = hd(sim.caps["root"])
    root = Sim.identity(sim, "root")
    member = Sim.identity(sim, "member")
    d = Delegation.new(root, sim.replica, member.pub, ops: [:post], parent_id: genesis.id)

    {log, grant_ops} =
      Enum.reduce(1..@depth, {Log.append!(Log.new(sim.replica), genesis_op), []}, fn _,
                                                                                     {log, ops} ->
        op = Op.new(root, sim.replica, Log.frontier(log), :authority, {:grant, d})
        {Log.append!(log, op), [op | ops]}
      end)

    assert length(Enum.uniq_by(grant_ops, & &1.id)) == @depth

    {analysis, per_id} = sig_checks(fn -> Authority.analyze(Lattice.Demo.Thread, log) end)
    assert analysis.reasons == %{}
    assert Map.keys(per_id) |> Enum.sort() == Enum.sort([genesis.id, d.id])
    assert per_id[d.id] <= 2
    assert per_id[genesis.id] <= 2
  end

  test "repeated genesis introductions check the genesis signature at most twice" do
    sim = Sim.new(Lattice.Demo.Thread, @replica, ["root"], seed: "row694-genesis")
    {sim, genesis_op} = Sim.create_replica(sim, "root", ops: [:post])
    genesis = hd(sim.caps["root"])
    root = Sim.identity(sim, "root")
    {:genesis, %Delegation{}, policies} = genesis_op.body

    {log, genesis_ops} =
      Enum.reduce(2..@depth//1, {Log.append!(Log.new(sim.replica), genesis_op), [genesis_op]}, fn
        _, {log, ops} ->
          op =
            Op.new(
              root,
              sim.replica,
              Log.frontier(log),
              :authority,
              {:genesis, genesis, policies}
            )

          {Log.append!(log, op), [op | ops]}
      end)

    assert length(Enum.uniq_by(genesis_ops, & &1.id)) == @depth

    {analysis, per_id} = sig_checks(fn -> Authority.analyze(Lattice.Demo.Thread, log) end)
    assert analysis.reasons == %{}
    assert Map.keys(per_id) == [genesis.id]
    assert per_id[genesis.id] <= 2

    forged = %{genesis | sig: <<0::512>>}

    forged_log =
      Enum.reduce(1..@depth, Log.new(sim.replica), fn _, log ->
        op =
          Op.new(root, sim.replica, Log.frontier(log), :authority, {:genesis, forged, policies})

        Log.append!(log, op)
      end)

    {forged_analysis, forged_per_id} =
      sig_checks(fn -> Authority.analyze(Lattice.Demo.Thread, forged_log) end)

    assert map_size(forged_analysis.reasons) == @depth
    assert Enum.all?(Map.values(forged_analysis.reasons), &(&1 == :bad_delegation_sig))
    assert Map.keys(forged_per_id) == [genesis.id]
    assert forged_per_id[genesis.id] <= 2
  end

  test "an unsupported profile answers false and checks a parent's signature at most twice" do
    name = "replica:treehouse:thread:case#authority:unknown"
    assert Continuation.family(name) == :unsupported
    sim = Sim.new(Lattice.Demo.Thread, @replica, ["root", "member"], seed: "row694-unsupported")
    root = Sim.identity(sim, "root")
    member = Sim.identity(sim, "member")
    g = Delegation.genesis(root, name, ops: [:post], roles: [], live: true)
    genesis_op = Op.new(root, name, [], :authority, {:genesis, g, %{}})
    child = Delegation.new(root, name, member.pub, ops: [:post], parent_id: g.id)
    grant_op = Op.new(root, name, [genesis_op.id], :authority, {:grant, child})
    log = Log.new(name) |> Log.append!(genesis_op) |> Log.append!(grant_op)

    {active, per_id} = sig_checks(fn -> Authority.delegations_active(log, [g.id, child.id]) end)
    assert active == %{g.id => false, child.id => false}
    # The child's validation reuses the genesis verdict instead of re-checking it.
    assert per_id[g.id] <= 2
    assert per_id[child.id] <= 2
  end

  test "identical signed bytes with extra map keys check the signature at most twice" do
    sim = Sim.new(Lattice.Demo.Thread, @replica, ["root", "member"], seed: "row694-annotated")
    {sim, genesis_op} = Sim.create_replica(sim, "root", ops: [:post])
    genesis = hd(sim.caps["root"])
    root = Sim.identity(sim, "root")
    member = Sim.identity(sim, "member")
    d = Delegation.new(root, sim.replica, member.pub, ops: [:post], parent_id: genesis.id)

    {ops, _deps} =
      Enum.reduce(1..5, {[genesis_op], [genesis_op.id]}, fn i, {ops, deps} ->
        op = Op.new(root, sim.replica, deps, :authority, {:grant, d})
        op = %{op | body: {:grant, Map.put(d, :local_annotation, i)}}
        {[op | ops], [op.id]}
      end)

    log = Log.from_ops(sim.replica, Map.new(ops, &{&1.id, &1}))
    {analysis, per_id} = sig_checks(fn -> Authority.analyze(Lattice.Demo.Thread, log) end)
    assert analysis.reasons == %{}
    assert Authority.delegation_active?(log, d.id)
    assert per_id[d.id] <= 2
  end

  test "a genesis-shaped tombstone with an incomplete delegation is quarantined, not a crash" do
    sim = Sim.new(Lattice.Demo.Thread, @replica, ["root", "member"], seed: "row694-tombstone")
    {sim, genesis_op} = Sim.create_replica(sim, "root", ops: [:post])
    member = Sim.identity(sim, "member")
    {:genesis, %Delegation{} = g, policies} = genesis_op.body

    # A non-root author, so the tombstone itself is quarantined as unauthorized.
    op = Op.new(member, sim.replica, [genesis_op.id], :tombstone, {:delete, "x"})
    op = %{op | body: {:genesis, Map.delete(g, :id), policies}}
    log = Log.from_ops(sim.replica, %{genesis_op.id => genesis_op, op.id => op})

    analysis = Authority.analyze(Lattice.Demo.Thread, log)
    assert analysis.reasons == %{op.id => :unauthorized_tombstone}
  end

  # Each delegation, genesis included, is checked once at collection and once by
  # the memoized validation; genesis quarantine reuses the collection result.
  defp assert_bounded(per_id, genesis, delegs) do
    assert map_size(per_id) == length(delegs) + 1
    assert per_id[genesis.id] <= 2
    assert delegs |> Enum.map(&Map.fetch!(per_id, &1.id)) |> Enum.max() <= 2
  end

  # Runs `fun` in a traced worker and returns {result, %{delegation_id => valid_sig? calls}}.
  # A process cannot trace itself, so this process is the tracer. Tracing stops while
  # the worker is alive, and the count waits for `trace_delivered` so it is complete.
  defp sig_checks(fun) do
    pattern = {Delegation, :valid_sig?, 1}
    on_exit(fn -> :erlang.trace_pattern(pattern, false, [:local]) end)
    test_pid = self()

    worker =
      spawn_link(fn ->
        receive do
          :go -> :ok
        end

        send(test_pid, {:sig_checks_done, fun.()})

        receive do
          :release -> :ok
        end
      end)

    assert 1 = :erlang.trace_pattern(pattern, true, [:local])
    assert 1 = :erlang.trace(worker, true, [:call])
    send(worker, :go)
    assert_receive {:sig_checks_done, result}, 120_000

    assert 1 = :erlang.trace(worker, false, [:call])
    ref = :erlang.trace_delivered(worker)
    assert_receive {:trace_delivered, ^worker, ^ref}, 30_000
    send(worker, :release)
    :erlang.trace_pattern(pattern, false, [:local])

    per_id = count_calls(%{})
    assert map_size(per_id) > 0
    {result, per_id}
  end

  defp count_calls(acc) do
    receive do
      {:trace, _pid, :call, {Delegation, :valid_sig?, [%Delegation{id: id}]}} ->
        count_calls(Map.update(acc, id, 1, &(&1 + 1)))
    after
      0 -> acc
    end
  end
end
