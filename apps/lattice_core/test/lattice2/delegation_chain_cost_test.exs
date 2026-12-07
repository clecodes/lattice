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
  alias Lattice.Authority.Delegation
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

  test "each delegation's signature is checked a bounded number of times per analysis" do
    {log, _genesis, delegs, _ops} = build()
    pattern = {Delegation, :valid_sig?, 1}
    on_exit(fn -> :erlang.trace_pattern(pattern, false, [:local]) end)

    test_pid = self()

    worker =
      spawn_link(fn ->
        receive do
          :go -> :ok
        end

        analysis = Authority.analyze(Lattice.Demo.Thread, log)
        send(test_pid, {:analysis_done, MapSet.size(analysis.quarantine)})

        receive do
          :release -> :ok
        end
      end)

    assert 1 = :erlang.trace_pattern(pattern, true, [:local])
    assert 1 = :erlang.trace(worker, true, [:call])
    send(worker, :go)
    assert_receive {:analysis_done, 0}, 120_000

    # Stop tracing while the worker is still alive, then wait for delivery.
    assert 1 = :erlang.trace(worker, false, [:call])
    ref = :erlang.trace_delivered(worker)
    assert_receive {:trace_delivered, ^worker, ^ref}, 30_000
    send(worker, :release)

    calls = count_calls(0)
    assert calls > 0
    assert calls <= 3 * length(delegs)
  end

  defp count_calls(n) do
    receive do
      {:trace, _pid, :call, _mfa} -> count_calls(n + 1)
    after
      0 -> n
    end
  end
end
