defmodule Lattice2.ConvergencePropertyTest do
  @moduledoc """
  The required StreamData property suite (design: property-based testing).

  Generators produce three realms, randomized command sequences (convergent +
  authoritative + transfers) and randomized partition/heal/sync schedules, seeded.
  Properties checked after a full heal + sync:

    a. all realms converge to equal state;
    b. the authoritative field (`locked?`) was only ever mutated by the holder at
       each honored op's causal position (single-writer authority);
    c. re-running the same action sequence is byte-identical;
    d. quarantine sets are identical across all realms, and they, their reasons
       and the moderator holder match the independent `Lattice.AuthorityOracle`.

  Any failing seed must be recorded in docs/lattice_poc_status.md.
  """
  use ExUnit.Case, async: true
  use ExUnitProperties

  @moduletag timeout: 300_000

  alias Lattice.{Authority, AuthorityOracle, Dag, Log, Sim}
  alias Lattice.Demo.Thread

  @replica "replica:thread:prop"
  @realms ["r0", "r1", "r2"]

  defp realm(i), do: Enum.at(@realms, i)

  # --- action generators ---------------------------------------------------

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
      # Authority operations (plan 697): each is a no-op when its precondition is absent.
      tuple({constant(:revoke), idx()}),
      tuple({constant(:succeed), StreamData.integer(0..3)}),
      tuple({constant(:beacon), StreamData.integer(1..4)}),
      tuple({constant(:lease), idx(), StreamData.integer(1..4)}),
      tuple({constant(:heartbeat), idx()})
    ])
  end

  defp idx, do: StreamData.member_of([0, 1, 2])

  # --- interpreter ---------------------------------------------------------

  defp base_sim(seed), do: seed |> bootstrap() |> Sim.sync_all()

  # The creator and its two grants, before any sync has carried them anywhere.
  defp bootstrap(seed) do
    sim = Sim.new(Thread, @replica, @realms, seed: seed)

    {sim, _g} =
      Sim.create_replica(sim, "r0", policies: %{moderator: %{successor: "r1", dormant_ticks: 2}})

    {sim, _} = Sim.grant(sim, "r0", "r1", ops: [:post, :set_title, :join, :leave])
    {sim, _} = Sim.grant(sim, "r0", "r2", ops: [:post, :set_title, :join, :leave])
    sim
  end

  defp run(actions, seed), do: actions |> run_authored(seed) |> elem(0)

  # Also every op any realm authored, recorded before sync can move (or lose) it.
  defp run_authored(actions, seed) do
    boot = bootstrap(seed)
    authored = all_ops(boot)
    sim = Sim.sync_all(boot)

    {sim, _tick, authored} =
      Enum.reduce(actions, {sim, 1, authored}, fn action, {sim, t, authored} ->
        {sim, t} = apply_action(action, {sim, t})
        {sim, t, if(authoring?(action), do: Map.merge(authored, all_ops(sim)), else: authored)}
      end)

    # Full heal + converge.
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
    # Author the transfer from whichever realm currently believes it holds (which,
    # under partition, may be more than one — exactly the conflict we want to test).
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

  # --- independent oracle ----------------------------------------------------

  # AuthorityOracle derives every verdict from the documents without calling engine
  # code, so a rule the engine gets wrong on every realm alike is still caught.
  defp assert_oracle(sim, realm) do
    log = Sim.log(sim, realm)
    analysis = Authority.analyze(Thread, log)

    result = AuthorityOracle.compare(analysis, AuthorityOracle.judge(Log.ops(log)))
    assert result == :ok, "realm #{realm}: #{inspect(result)}"

    analysis
  end

  # One fixed history per oracle rule, through the generated actions.
  @rule_scripts [
    premature_succession: [{:heartbeat, 0}, {:sync, 0, 1}, {:succeed, 0}],
    invalid_capability: [{:heartbeat, 0}, {:sync, 0, 1}, {:succeed, 0}, {:lock, 1}],
    stale_holder: [{:partition, 0, 1}, {:lock, 0}, {:succeed, 2}],
    double_transfer: [{:partition, 0, 1}, {:transfer, 2}, {:succeed, 2}],
    stale_beacon: [{:beacon, 2}, {:beacon, 1}],
    not_attenuated: [{:lease, 0, 1}, {:lease, 1, 3}],
    # The third lease both outlives its parent and sits under a refused one.
    not_attenuated: [{:lease, 0, 1}, {:lease, 0, 2}, {:lease, 0, 3}],
    # A post citing the refused lease.
    invalid_capability: [{:lease, 0, 1}, {:lease, 0, 2}, {:post, 0, "x"}],
    capability_not_visible: [{:partition, 0, 1}, {:lease, 1, 4}, {:post, 1, "x"}],
    revoked_capability: [{:revoke, 2}, {:sync, 0, 2}, {:post, 2, "x"}],
    revoked_capability: [{:revoke, 0}, {:post, 0, "x"}],
    revoked_capability: [{:revoke, 0}, {:transfer, 1}],
    lease_expired: [{:lease, 1, 1}, {:beacon, 2}, {:sync, 0, 1}, {:post, 1, "x"}],
    no_capability: [{:lock, 1}],
    not_holder: [{:succeed, 2}, {:sync, 0, 1}, {:lock, 0}],
    invalid_parent: [{:lease, 0, 1}, {:lease, 0, 2}, {:lease, 0, 2}],
    invalid_transfer: [{:transfer, 1}, {:sync, 0, 1}, {:succeed, 0}, {:transfer, 2}]
  ]

  test "the oracle agrees with the engine on a history that reaches each rule" do
    for {reason, actions} <- @rule_scripts do
      sim = run(actions, "s")
      reasons = sim |> assert_oracle("r0") |> Map.fetch!(:reasons) |> Map.values()

      assert reason in reasons, "#{inspect(actions)} did not reach #{reason}"
    end
  end

  # :transfer_not_holder needs the unseen claim to sort before the first transfer,
  # which depends on op ids and so on the seed: several fixed seeds, each compared.
  test "the oracle agrees on a return transfer whose first transfer lost to a claim" do
    actions = [{:transfer, 2}, {:sync, 0, 2}, {:transfer, 0}, {:succeed, 0}]

    reached =
      for seed <- ~w(a b c d e f g h), reduce: MapSet.new() do
        reached ->
          analysis = actions |> run(seed) |> assert_oracle("r0")
          Enum.into(Map.values(analysis.reasons), reached)
      end

    assert :transfer_not_holder in reached, inspect(reached)
  end

  # Hand-built histories (plain maps, made-up ids) pin the oracle to the ADR text
  # without the engine. Root "A" creates the replica; "B" is the policy successor.
  defp hand_delegation(id, who) do
    %{
      id: id,
      issuer: who,
      audience: who,
      parent_id: nil,
      ops: MapSet.new([:lock, :unlock]),
      roles: MapSet.new([:moderator]),
      live: false,
      expires_epoch: nil
    }
  end

  defp hand_op(id, author, deps, kind, body, cap \\ nil),
    do: {id, %{id: id, author: author, deps: deps, kind: kind, body: body, cap: cap}}

  defp hand_genesis do
    policies = %{moderator: %{successor: "B", dormant_ticks: 2}}
    hand_op("g", "A", [], :authority, {:genesis, hand_delegation("root", "A"), policies})
  end

  defp hand_claim(id, deps, tick) do
    body = {:succeed, :moderator, hand_delegation("claim", "B"), tick}
    hand_op(id, "B", deps, :authority, body)
  end

  test "oracle, ADR 0003: a returning holder's unseen command is stale" do
    history =
      Map.new([
        hand_genesis(),
        hand_claim("s", ["g"], 2),
        hand_op("unseen", "A", ["g"], :command, {:lock, []}, "root"),
        hand_op("later", "A", ["s", "unseen"], :command, {:unlock, []}, "root")
      ])

    assert AuthorityOracle.judge(history) == %{
             faults: %{
               "unseen" => MapSet.new([:stale_holder]),
               "later" => MapSet.new([:not_holder])
             },
             holder: "B"
           }
  end

  test "oracle, ADR 0004: a premature claim is refused and a later one honored" do
    history =
      Map.new([
        hand_genesis(),
        hand_claim("early", ["g"], 1),
        hand_op("refused", "B", ["early"], :command, {:lock, []}, "claim"),
        hand_claim("due", ["refused"], 2),
        hand_op("held", "B", ["due"], :command, {:lock, []}, "claim")
      ])

    assert AuthorityOracle.judge(history) == %{
             faults: %{
               "early" => MapSet.new([:premature_succession]),
               "refused" => MapSet.new([:invalid_capability, :not_holder])
             },
             holder: "B"
           }
  end

  # A broken chain is named on the op that introduces the delegation. A command
  # citing it introduces nothing, so it may only report the cap as unusable.
  test "oracle: grant-level reasons stay off commands that cite a broken chain" do
    delegation = fn id, parent_id, lease ->
      %{hand_delegation(id, "A") | ops: MapSet.new([:post]), parent_id: parent_id}
      |> Map.put(:expires_epoch, lease)
    end

    grant = fn id, deps, d -> hand_op(id, "A", deps, :authority, {:grant, d}) end
    post = fn id, deps, cap -> hand_op(id, "A", deps, :command, {:post, ["x"]}, cap) end

    history =
      Map.new([
        hand_genesis(),
        grant.("lease", ["g"], delegation.("short", nil, 1)),
        grant.("outlives", ["lease"], delegation.("long", "short", 2)),
        grant.("under", ["outlives"], delegation.("child", "long", 2)),
        post.("by_outlives", ["under"], "long"),
        post.("by_under", ["by_outlives"], "child")
      ])

    assert AuthorityOracle.judge(history).faults == %{
             "outlives" => MapSet.new([:not_attenuated]),
             "under" => MapSet.new([:invalid_parent]),
             "by_outlives" => MapSet.new([:invalid_capability]),
             "by_under" => MapSet.new([:invalid_capability])
           }
  end

  # compare/2 is what turns a disagreement into a failure, so each kind must show.
  test "the comparison reports each way an analysis can differ from the verdicts" do
    verdicts = %{faults: %{"x" => MapSet.new([:not_holder])}, holder: "A"}

    analysis = %{
      reasons: %{"x" => :not_holder},
      quarantine: MapSet.new(["x"]),
      holders: %{moderator: "A"}
    }

    assert AuthorityOracle.compare(analysis, verdicts) == :ok

    for {changed, differs, unexplained} <- [
          {%{reasons: %{}}, [:reasons_for], []},
          {%{reasons: %{"x" => :not_holder, "y" => :not_holder}}, [:reasons_for],
           [{"y", :not_holder, []}]},
          {%{quarantine: MapSet.new()}, [:quarantine], []},
          {%{holders: %{moderator: "B"}}, [:holder], []},
          {%{reasons: %{"x" => :stale_holder}}, [], [{"x", :stale_holder, [:not_holder]}]}
        ] do
      assert {:mismatch, differences, ^unexplained} =
               AuthorityOracle.compare(Map.merge(analysis, changed), verdicts)

      assert Keyword.keys(differences) == differs, inspect(changed)
    end
  end

  # --- properties ----------------------------------------------------------

  property "a+d: all realms converge to equal state and identical quarantine sets after heal+sync" do
    check all(
            actions <- list_of(action_gen(), max_length: 14),
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            max_runs: 500
          ) do
      {sim, authored} = run_authored(actions, seed)
      ids = authored |> Map.keys() |> MapSet.new()

      # The oracle judges a realm's own log, so first hold that log to what was authored.
      for r <- @realms, do: assert(Log.op_ids(Sim.log(sim, r)) == ids, "realm #{r}")

      states = Enum.map(@realms, &Sim.state(sim, &1))
      quarantines = Enum.map(@realms, &Sim.authority(sim, &1).quarantine)

      assert states |> Enum.uniq() |> length() == 1, "states diverged: #{inspect(states)}"
      assert quarantines |> Enum.uniq() |> length() == 1, "quarantine sets diverged"
      Enum.each(@realms, &assert_oracle(sim, &1))
    end
  end

  property "b: locked? is only ever mutated by the holder at each honored op's causal position" do
    check all(
            actions <- list_of(action_gen(), max_length: 14),
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            max_runs: 500
          ) do
      sim = run(actions, seed)
      log = Sim.log(sim, "r0")
      quarantine = Authority.quarantine(Thread, log)
      ops = Log.ops(log)

      honored_locks =
        ops
        |> Map.values()
        |> Enum.filter(fn op ->
          op.kind == :command and elem_first(op.body) in [:lock, :unlock] and
            not MapSet.member?(quarantine, op.id)
        end)

      for op <- honored_locks do
        # Holder as of this op's causal deps — recomputed on the slice — must be the
        # op's author. An honored authoritative op by a non-holder is impossible.
        slice_ids = Dag.reachable(ops, op.deps)
        # Slice under the log's own (root-bound) replica name: capabilities are
        # replica-scoped, so an unbound slice name would quarantine every
        # delegation as :wrong_replica rather than test holder soundness.
        slice = Log.from_ops(log.replica, Map.take(ops, MapSet.to_list(slice_ids)))
        assert Authority.holder(Thread, slice, :moderator) == op.author
      end
    end
  end

  property "c: re-running the same action sequence is byte-identical" do
    check all(
            actions <- list_of(action_gen(), max_length: 14),
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            max_runs: 500
          ) do
      a = run(actions, seed) |> Sim.state("r0")
      b = run(actions, seed) |> Sim.state("r0")

      assert :erlang.term_to_binary(a, [:deterministic]) ==
               :erlang.term_to_binary(b, [:deterministic])
    end
  end

  # --- known verdicts --------------------------------------------------------
  #
  # Properties a+d and c compare realms (and reruns) with each other, so a verdict
  # that is wrong on every realm alike would pass them. These scenarios pin the
  # verdict the documented rules require, checked on every realm after full sync.

  # Sim.quarantined/3 returns false both for an accepted op and for one the realm
  # does not hold, so check presence first.
  defp assert_verdict(sim, op_id, expected) do
    for r <- @realms do
      assert MapSet.member?(Log.op_ids(Sim.log(sim, r)), op_id), "realm #{r} lacks #{op_id}"
      assert Sim.quarantined(sim, r, op_id) == expected, "realm #{r}"
    end
  end

  defp leased_post(seed, lease_epoch, beacon_epoch, order) do
    sim = base_sim(seed)

    {sim, lease} =
      Sim.grant(sim, "r0", "r1", ops: [:post], expires_epoch: lease_epoch)

    sim = Sim.sync_all(sim)

    {sim, post} =
      case order do
        :beacon_seen ->
          {sim, _} = Sim.beacon(sim, "r0", beacon_epoch)
          sim = Sim.sync(sim, "r0", "r1")
          Sim.command(sim, "r1", :post, ["late"], cap: lease.id)

        :concurrent ->
          {sim, post} = Sim.command(sim, "r1", :post, ["late"], cap: lease.id)
          {sim, _} = Sim.beacon(sim, "r0", beacon_epoch)
          {sim, post}

        :post_seen ->
          {sim, post} = Sim.command(sim, "r1", :post, ["late"], cap: lease.id)
          sim = Sim.sync(sim, "r0", "r1")
          {sim, _} = Sim.beacon(sim, "r0", beacon_epoch)
          {sim, post}
      end

    {Sim.sync_all(sim), post}
  end

  property "e1: a post under a lease is :lease_expired iff a greater beacon did not see it" do
    check all(
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            lease_epoch <- integer(1..3),
            beacon_epoch <- integer(1..4),
            order <- member_of([:beacon_seen, :concurrent, :post_seen]),
            max_runs: 60
          ) do
      {sim, post} = leased_post(seed, lease_epoch, beacon_epoch, order)

      expected =
        if beacon_epoch > lease_epoch and order != :post_seen,
          do: {true, :lease_expired},
          else: false

      assert_verdict(sim, post.id, expected)
    end
  end

  property "e2: a post citing a revoked delegation is :revoked_capability unless the revoke saw it" do
    check all(
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            order <- member_of([:revoke_seen, :concurrent, :post_seen]),
            max_runs: 30
          ) do
      sim = base_sim(seed)
      [deleg] = Map.fetch!(sim.caps, "r2")

      {sim, post} =
        case order do
          :revoke_seen ->
            {sim, _} = Sim.revoke(sim, "r0", deleg.id)
            sim = Sim.sync(sim, "r0", "r2")
            Sim.command(sim, "r2", :post, ["x"], cap: deleg.id)

          :concurrent ->
            {sim, post} = Sim.command(sim, "r2", :post, ["x"], cap: deleg.id)
            {sim, _} = Sim.revoke(sim, "r0", deleg.id)
            {sim, post}

          :post_seen ->
            {sim, post} = Sim.command(sim, "r2", :post, ["x"], cap: deleg.id)
            sim = Sim.sync(sim, "r0", "r2")
            {sim, _} = Sim.revoke(sim, "r0", deleg.id)
            {sim, post}
        end

      sim = Sim.sync_all(sim)
      expected = if order == :post_seen, do: false, else: {true, :revoked_capability}
      assert_verdict(sim, post.id, expected)
    end
  end

  property "e3: a succession claim is honored iff its tick is dormant_ticks past the holder's last activity" do
    check all(
            seed <- string(:alphanumeric, min_length: 1, max_length: 6),
            # Weighted toward a heartbeat so the concurrent-heartbeat case (unseen
            # heartbeat, claim inside its dormancy window) is drawn often.
            heartbeat <- frequency([{1, constant(nil)}, {4, integer(0..3)}]),
            seen? <- boolean(),
            claim_tick <- integer(0..6),
            max_runs: 200
          ) do
      sim = base_sim(seed)

      # Only a heartbeat the claim saw counts: a concurrent one (not synced to r1
      # before the claim) leaves the holder's last activity at the genesis tick 0.
      {sim, last_active} =
        case heartbeat do
          nil -> {sim, 0}
          h -> {elem(Sim.heartbeat(sim, "r0", :moderator, h), 0), if(seen?, do: h, else: 0)}
        end

      sim = if seen?, do: Sim.sync(sim, "r0", "r1"), else: sim
      {sim, claim} = Sim.succeed(sim, "r1", :moderator, at_tick: claim_tick)
      {sim, lock} = Sim.command(sim, "r1", :lock, [])
      sim = Sim.sync_all(sim)

      if claim_tick >= last_active + 2 do
        assert_verdict(sim, claim.id, false)
        assert_verdict(sim, lock.id, false)
        r1 = Sim.identity(sim, "r1").pub
        for r <- @realms, do: assert(Sim.holder(sim, r, :moderator) == r1)
      else
        assert_verdict(sim, claim.id, {true, :premature_succession})
        assert MapSet.member?(Log.op_ids(Sim.log(sim, "r0")), lock.id)
        assert {true, _reason} = Sim.quarantined(sim, "r0", lock.id)
      end
    end
  end

  test "the generated succession action reaches both an honored and a refused claim" do
    r1_holds? = fn sim ->
      Enum.all?(@realms, &(Sim.holder(sim, &1, :moderator) == Sim.identity(sim, "r1").pub))
    end

    # No heartbeat: last activity is the genesis at tick 0; the first claim is at 1 + delta.
    assert r1_holds?.(run([{:succeed, 1}], "s"))
    # A heartbeat at tick 1 that r1 has seen moves last activity to 1, so a claim at
    # tick 2 is premature and one at tick 4 is honored.
    refute r1_holds?.(run([{:heartbeat, 0}, {:sync, 0, 1}, {:succeed, 0}], "s"))
    assert r1_holds?.(run([{:heartbeat, 0}, {:sync, 0, 1}, {:succeed, 2}], "s"))
    # The same heartbeat left unsynced is concurrent with the claim at tick 2, so the
    # claim saw last activity at genesis (tick 0) and is honored.
    assert r1_holds?.(run([{:heartbeat, 0}, {:succeed, 0}], "s"))
  end

  test "the generated revoke action quarantines a later post as :revoked_capability" do
    sim = run([{:revoke, 2}, {:sync, 0, 2}, {:post, 2, "after"}], "s")
    {:ok, body} = Thread.command_body(:post, ["after"])

    post =
      sim |> Sim.log("r0") |> Log.ops() |> Map.values() |> Enum.find(&(&1.body == body))

    assert post, "the generated post was not authored"
    assert_verdict(sim, post.id, {true, :revoked_capability})
  end

  defp elem_first(tuple) when is_tuple(tuple), do: elem(tuple, 0)
  defp elem_first(_), do: nil
end
