defmodule Lattice2.AuthorityTest do
  @moduledoc """
  Phase C gate: in-log delegation + serialized authority.

  Behaviors 5 (cap-gated append), 6 (authoritative serialization / queue-through-
  holder), 7 (offline-authoritative), 8 (stale-holder quarantine), 9 (double-transfer
  anomaly), 10 (revocation). Behavior 16 (unified chain) is covered in
  unified_chain_test.exs.
  """
  use ExUnit.Case, async: true

  alias Lattice.Authority.Delegation
  alias Lattice.{Log, Op, Sim}

  @replica "replica:thread:auth"

  defp base do
    Sim.new(Lattice.Demo.Thread, @replica, ["server", "tab", "phone"], seed: "auth")
  end

  defp pub(sim, realm), do: Sim.identity(sim, realm).pub

  defp transfer_op!(log, delegation_id) do
    Enum.find(
      Log.topo_ops(log),
      &match?({:transfer, _role, %Delegation{id: ^delegation_id}, _tick}, &1.body)
    ) || flunk("transfer op for delegation #{inspect(delegation_id)} not in log")
  end

  test "behavior 5: a command whose cap does not chain to a valid delegation is quarantined" do
    {sim, _g} = base() |> Sim.create_replica("server")
    # tab never received any grant; it forges a post op with no capability.
    {sim, op} = Sim.command(sim, "tab", :post, ["sneaky"], cap: :none)

    assert {true, :no_capability} = Sim.quarantined(sim, "tab", op.id)
    refute "sneaky" in Sim.state(sim, "tab").messages
  end

  test "behavior 5: a command concurrent with (not causally after) its grant is quarantined as not-visible" do
    {sim, _g} = base() |> Sim.create_replica("server")
    {sim, grant} = Sim.grant(sim, "server", "tab", ops: [:post])
    # tab posts citing the grant on a frontier that does NOT include the grant op
    # (concurrent with it), then the logs merge. The grant is present but was not
    # causally visible to the post.
    {sim, op} = Sim.command(sim, "tab", :post, ["early"], cap: grant.id)
    {merged, _, _} = Lattice.Sync.reconcile(Sim.log(sim, "server"), Sim.log(sim, "tab"))

    analysis = Lattice.Authority.analyze(Lattice.Demo.Thread, merged)
    assert Map.get(analysis.reasons, op.id) == :capability_not_visible
  end

  test "behavior 6: a non-holder authoritative command is quarantined; the request routes through the holder" do
    {sim, _g} = base() |> Sim.create_replica("server", policies: %{})
    {sim, grant} = Sim.grant(sim, "server", "tab", ops: [:post, :lock, :unlock])
    sim = Sim.sync_all(sim)

    # tab holds the :lock OP capability but NOT the :moderator role => direct lock
    # quarantined as :role_not_granted.
    {sim, bad_lock} = Sim.command(sim, "tab", :lock, [], cap: grant.id)
    assert {true, :role_not_granted} = Sim.quarantined(sim, "tab", bad_lock.id)
    refute Sim.state(sim, "tab").locked?

    # Instead tab queues a request; the holder (server) processes it and emits the
    # real lock op, which IS honored.
    {sim, _req} = Sim.request(sim, "tab", "ref-1", {:lock, []})
    sim = Sim.sync_all(sim)
    requests = Sim.authority(sim, "server").requests
    assert Enum.any?(requests, &(&1.ref == "ref-1"))

    {sim, good_lock} = Sim.command(sim, "server", :lock, [])
    refute Sim.quarantined(sim, "server", good_lock.id)
    assert Sim.state(sim, "server").locked? == true
  end

  test "behavior 7: the authority holder can execute authoritative commands while partitioned" do
    {sim, _g} = base() |> Sim.create_replica("server")
    sim = Sim.sync_all(sim)
    sim = Sim.partition(sim, "server", "tab")

    # server holds :moderator (genesis) and locks while offline.
    {sim, lock} = Sim.command(sim, "server", :lock, [])
    assert Sim.state(sim, "server").locked? == true
    refute Sim.quarantined(sim, "server", lock.id)

    # On heal the offline lock is valid everywhere.
    sim = sim |> Sim.heal("server", "tab") |> Sim.sync_all()
    assert Sim.state(sim, "tab").locked? == true
    refute Sim.quarantined(sim, "tab", lock.id)
  end

  test "behavior 8: an authoritative op concurrent with an unseen transfer-away is quarantined deterministically" do
    {sim, _g} = base() |> Sim.create_replica("server")
    sim = Sim.sync_all(sim)

    # A holder always sees its own transfer, so the stale op must be authored on a
    # concurrent branch that does not include the transfer — exactly the shape of a
    # lagging/restored server replica. Fork the stale lock off the pre-transfer
    # frontier, then advance the main line through the transfer.
    {branch_l, stale_lock} = Sim.command(sim, "server", :lock, [])

    {sim, _d} = Sim.transfer(sim, "server", "phone", :moderator, at_tick: 1)
    sim = Sim.sync_all(sim)
    {sim, phone_lock} = Sim.command(sim, "phone", :lock, [])
    sim = Sim.sync_all(sim)

    # Merge the stale branch into the main line.
    {merged, _, _} = Lattice.Sync.reconcile(Sim.log(sim, "server"), Sim.log(branch_l, "server"))

    analysis = Lattice.Authority.analyze(Lattice.Demo.Thread, merged)

    # Every realm computes the same verdict from the merged log.
    assert Map.get(analysis.reasons, stale_lock.id) == :stale_holder
    refute MapSet.member?(analysis.quarantine, phone_lock.id)
    assert Lattice.Authority.holder(Lattice.Demo.Thread, merged, :moderator) == pub(sim, "phone")

    # Determinism: merging in the opposite order gives the identical quarantine set.
    {merged2, _, _} = Lattice.Sync.reconcile(Sim.log(branch_l, "server"), Sim.log(sim, "server"))
    analysis2 = Lattice.Authority.analyze(Lattice.Demo.Thread, merged2)
    assert analysis2.quarantine == analysis.quarantine
  end

  test "behavior 9: two concurrent transfers by the same holder resolve deterministically; the loser is audited" do
    {sim, _g} = base() |> Sim.create_replica("server")
    sim = Sim.sync_all(sim)

    # server, on the same frontier, issues two conflicting transfers (to tab and to
    # phone) without either seeing the other — a partition of server's own intent.
    {branch_a, _d1} = Sim.transfer(sim, "server", "tab", :moderator, at_tick: 1)
    {branch_b, _d2} = Sim.transfer(sim, "server", "phone", :moderator, at_tick: 1)

    # Merge both branches' logs.
    merged_log =
      Lattice.Sync.reconcile(Sim.log(branch_a, "server"), Sim.log(branch_b, "server"))
      |> elem(0)

    analysis = Lattice.Authority.analyze(Lattice.Demo.Thread, merged_log)
    winner = Lattice.Authority.holder(Lattice.Demo.Thread, merged_log, :moderator)

    assert winner in [pub(sim, "tab"), pub(sim, "phone")]
    # Exactly one transfer survived; the other is a quarantined double-transfer anomaly.
    assert Enum.any?(analysis.audit, &(&1[:reason] == :double_transfer))

    # Determinism: re-merging in the other order yields the same winner.
    merged_log2 =
      Lattice.Sync.reconcile(Sim.log(branch_b, "server"), Sim.log(branch_a, "server"))
      |> elem(0)

    assert Lattice.Authority.holder(Lattice.Demo.Thread, merged_log2, :moderator) == winner
  end

  test "behavior 10: ops authored under a revoked delegation are quarantined" do
    {sim, _g} = base() |> Sim.create_replica("server")
    {sim, grant} = Sim.grant(sim, "server", "tab", ops: [:post])
    sim = Sim.sync_all(sim)

    # tab posts legitimately first, and everyone sees it.
    {sim, ok_post} = Sim.command(sim, "tab", :post, ["before revoke"], cap: grant.id)
    sim = Sim.sync_all(sim)
    refute Sim.quarantined(sim, "tab", ok_post.id)

    # server revokes tab's delegation (causally after the legitimate post).
    {sim, _r} = Sim.revoke(sim, "server", grant.id)
    sim = Sim.sync_all(sim)

    # tab posts again under the now-revoked delegation => quarantined.
    {sim, after_post} = Sim.command(sim, "tab", :post, ["after revoke"], cap: grant.id)
    sim = Sim.sync_all(sim)

    assert {true, :revoked_capability} = Sim.quarantined(sim, "server", after_post.id)
    assert "before revoke" in Sim.state(sim, "server").messages
    refute "after revoke" in Sim.state(sim, "server").messages
  end

  test "a holder whose delegation chain is revoked cannot transfer the role" do
    sim =
      Sim.new(Lattice.Demo.Thread, @replica, ["root", "b", "c"], seed: "auth:revoked-transfer")

    {sim, _g} = Sim.create_replica(sim, "root")
    {sim, d1} = Sim.transfer(sim, "root", "b", :moderator)
    sim = Sim.sync_all(sim)

    # root revokes the delegation that carried the role to b, and b sees it.
    {sim, _r} = Sim.revoke(sim, "root", d1.id)
    sim = Sim.sync_all(sim)

    # b still holds the role on the timeline, but its chain is revoked: a transfer
    # citing a child of d1 must not move the role.
    {sim, to_c} = Sim.transfer(sim, "b", "c", :moderator)
    assert to_c.parent_id == d1.id
    transfer_bc = transfer_op!(Sim.log(sim, "b"), to_c.id)
    sim = Sim.sync_all(sim)

    assert {true, :revoked_capability} = Sim.quarantined(sim, "root", transfer_bc.id)

    assert Lattice.Authority.holder(Lattice.Demo.Thread, Sim.log(sim, "root"), :moderator) ==
             pub(sim, "b")
  end

  test "a command-kind op with a revoke-shaped body does not revoke" do
    sim =
      Sim.new(Lattice.Demo.Thread, @replica, ["root", "b", "c"],
        seed: "auth:command-shaped-revoke"
      )

    {sim, _g} = Sim.create_replica(sim, "root")
    {sim, d1} = Sim.transfer(sim, "root", "b", :moderator)
    sim = Sim.sync_all(sim)

    # Only an :authority op can revoke; a command carrying the same body is just a
    # malformed command and must not reach the revocation set.
    {sim, fake_revoke} = Sim.append(sim, "root", :command, {:revoke, d1.id})
    sim = Sim.sync_all(sim)

    {sim, to_c} = Sim.transfer(sim, "b", "c", :moderator)
    assert to_c.parent_id == d1.id
    transfer_bc = transfer_op!(Sim.log(sim, "b"), to_c.id)
    sim = Sim.sync_all(sim)

    assert Sim.quarantined(sim, "root", transfer_bc.id) == false
    assert {true, :malformed_command} = Sim.quarantined(sim, "root", fake_revoke.id)

    assert Lattice.Authority.holder(Lattice.Demo.Thread, Sim.log(sim, "root"), :moderator) ==
             pub(sim, "c")

    # The live-path check (Live.authorize, carrier staging) agrees with the judge.
    refute Lattice.Authority.revoked?(Sim.log(sim, "root"), d1.id)
  end

  test "a revocation query follows the whole grant chain" do
    sim =
      Sim.new(Lattice.Demo.Thread, @replica, ["root", "a", "c", "s", "x"], seed: "auth:chain")

    {sim, _g} = Sim.create_replica(sim, "root")
    {sim, a} = Sim.grant(sim, "root", "a", ops: [:post])
    {sim, s} = Sim.grant(sim, "root", "s", ops: [:post])
    sim = Sim.sync_all(sim)
    {sim, c} = Sim.grant(sim, "a", "c", ops: [:post])
    sim = Sim.sync_all(sim)
    assert c.parent_id == a.id

    revoked? = fn sim, id -> Lattice.Authority.revoked?(Sim.log(sim, "root"), id) end
    refute revoked?.(sim, c.id)
    refute revoked?.(sim, "unknown")

    # A realm that is neither the issuer of the link nor the root revokes nothing.
    {stranger, _} = Sim.revoke(sim, "x", a.id)
    stranger = Sim.sync_all(stranger)
    refute revoked?.(stranger, a.id)
    refute revoked?.(stranger, c.id)

    # Revoking a child leaves its parent alone.
    {child_only, _} = Sim.revoke(sim, "a", c.id)
    child_only = Sim.sync_all(child_only)
    assert revoked?.(child_only, c.id)
    refute revoked?.(child_only, a.id)

    # A link its own issuer, not the root, revoked takes its descendants with it.
    {delegated, x} = Sim.grant(sim, "c", "x", ops: [:post])
    delegated = Sim.sync_all(delegated)
    assert x.parent_id == c.id
    refute revoked?.(delegated, x.id)
    {delegated, _} = Sim.revoke(delegated, "a", c.id)
    delegated = Sim.sync_all(delegated)
    assert revoked?.(delegated, x.id)
    refute revoked?.(delegated, a.id)

    {sim, _} = Sim.revoke(sim, "root", a.id)
    sim = Sim.sync_all(sim)
    assert revoked?.(sim, a.id)
    assert revoked?.(sim, c.id)
    refute revoked?.(sim, s.id)

    log = Sim.log(sim, "root")
    assert Lattice.Verdict.delegation_status(Lattice.Demo.Thread, log, c.id).status == :revoked

    {sim, post} = Sim.command(sim, "c", :post, ["after"], cap: c.id)
    sim = Sim.sync_all(sim)
    assert {true, :revoked_capability} = Sim.quarantined(sim, "root", post.id)
  end

  test "a dormant-tick succession that has not seen a concurrent transfer is quarantined" do
    # Seed chosen so the precondition below holds (canonical order is by op id).
    sim =
      Sim.new(Lattice.Demo.Thread, @replica, ["h", "s", "b"], seed: "auth:stale-dormant:1")

    {sim, _g} =
      Sim.create_replica(sim, "h", policies: %{moderator: %{successor: "s", dormant_ticks: 3}})

    sim = Sim.sync_all(sim)
    sim = sim |> Sim.partition("h", "s") |> Sim.partition("b", "s")

    # h hands the role to b; b sees it, the successor s does not.
    {sim, to_b} = Sim.transfer(sim, "h", "b", :moderator)
    transfer_hb = transfer_op!(Sim.log(sim, "h"), to_b.id)
    sim = Sim.sync(sim, "h", "b")

    # On its own branch s sees only h's genesis acquire at tick 0 and claims at
    # the dormancy threshold.
    {sim, succeed} = Sim.succeed(sim, "s", :moderator, at_tick: 3)

    # Precondition: canonical order judges the transfer before the claim, so the
    # claim meets a holder (b) it never saw.
    assert transfer_hb.id < succeed.id

    sim =
      sim
      |> Sim.heal("h", "s")
      |> Sim.heal("b", "s")
      |> Sim.sync_all()

    assert {true, :double_transfer} = Sim.quarantined(sim, "h", succeed.id)

    assert Lattice.Authority.holder(Lattice.Demo.Thread, Sim.log(sim, "h"), :moderator) ==
             pub(sim, "b")
  end

  test "a dormant-tick succession that has not seen a transfer and its return is quarantined" do
    # The holder key is h both before and after the unseen round trip; only the
    # acquire differs, so a holder-identity check alone would admit the claim.
    sim =
      Sim.new(Lattice.Demo.Thread, @replica, ["h", "s", "b"], seed: "auth:stale-dormant:return:1")

    {sim, _g} =
      Sim.create_replica(sim, "h", policies: %{moderator: %{successor: "s", dormant_ticks: 3}})

    sim = Sim.sync_all(sim)
    sim = sim |> Sim.partition("h", "s") |> Sim.partition("b", "s")

    {sim, _to_b} = Sim.transfer(sim, "h", "b", :moderator)
    sim = Sim.sync(sim, "h", "b")
    {sim, to_h} = Sim.transfer(sim, "b", "h", :moderator)
    transfer_bh = transfer_op!(Sim.log(sim, "b"), to_h.id)
    sim = Sim.sync(sim, "h", "b")

    {sim, succeed} = Sim.succeed(sim, "s", :moderator, at_tick: 3)

    # Precondition: canonical order judges the return before the claim.
    assert transfer_bh.id < succeed.id

    sim =
      sim
      |> Sim.heal("h", "s")
      |> Sim.heal("b", "s")
      |> Sim.sync_all()

    assert {true, :double_transfer} = Sim.quarantined(sim, "h", succeed.id)

    assert Lattice.Authority.holder(Lattice.Demo.Thread, Sim.log(sim, "h"), :moderator) ==
             pub(sim, "h")
  end

  test "a dormant-tick succession that has not seen the holder re-acquire is quarantined" do
    sim =
      Sim.new(Lattice.Demo.Thread, @replica, ["h", "s"], seed: "auth:stale-dormant:self:1")

    {sim, _g} =
      Sim.create_replica(sim, "h", policies: %{moderator: %{successor: "s", dormant_ticks: 3}})

    sim = Sim.sync_all(sim)
    sim = Sim.partition(sim, "h", "s")

    # h re-acquires the role from itself: a new acquire under the same holder key.
    {sim, to_h} = Sim.transfer(sim, "h", "h", :moderator)
    transfer_hh = transfer_op!(Sim.log(sim, "h"), to_h.id)
    assert Sim.quarantined(sim, "h", transfer_hh.id) == false

    {sim, succeed} = Sim.succeed(sim, "s", :moderator, at_tick: 3)
    assert transfer_hh.id < succeed.id

    sim = sim |> Sim.heal("h", "s") |> Sim.sync_all()

    assert {true, :double_transfer} = Sim.quarantined(sim, "h", succeed.id)

    assert Lattice.Authority.holder(Lattice.Demo.Thread, Sim.log(sim, "h"), :moderator) ==
             pub(sim, "h")
  end

  test "bad-arity command ops are quarantined instead of disappearing" do
    {sim, _g} = base() |> Sim.create_replica("server")
    {sim, grant} = Sim.grant(sim, "server", "tab", ops: [:post])
    sim = Sim.sync_all(sim)

    {sim, bad_post} = Sim.append(sim, "tab", :command, {:post, []}, cap: grant.id)

    assert {true, :bad_command_arity} = Sim.quarantined(sim, "tab", bad_post.id)
  end

  test "a bad-sig delegation intro cannot poison a later valid intro with the same id" do
    {sim, _g} = base() |> Sim.create_replica("server")
    server = Sim.identity(sim, "server")
    tab = Sim.identity(sim, "tab")
    genesis = hd(sim.caps["server"])

    valid = Delegation.new(server, Sim.replica(sim), tab.pub, ops: [:post], parent_id: genesis.id)
    forged = %{valid | sig: <<0::512>>}
    assert forged.id == valid.id
    refute Delegation.valid_sig?(forged)
    assert Delegation.valid_sig?(valid)

    log = Sim.log(sim, "server")

    forged_grant =
      Op.new(server, Sim.replica(sim), Log.frontier(log), :authority, {:grant, forged})

    log = Log.append!(log, forged_grant)
    valid_grant = Op.new(server, Sim.replica(sim), Log.frontier(log), :authority, {:grant, valid})
    log = Log.append!(log, valid_grant)

    post =
      Op.new(tab, Sim.replica(sim), Log.frontier(log), :command, {:post, ["kept"]}, cap: valid.id)

    log = Log.append!(log, post)

    analysis = Lattice.Authority.analyze(Lattice.Demo.Thread, log)
    assert Map.get(analysis.reasons, forged_grant.id) == :bad_delegation_sig
    refute MapSet.member?(analysis.quarantine, valid_grant.id)
    refute MapSet.member?(analysis.quarantine, post.id)
    assert "kept" in Lattice.state(Lattice.Demo.Thread, log).messages
  end

  # Row 191: a non-integer dormant threshold refuses the claim instead of raising, and
  # the seeded compaction judge agrees at every cut.
  test "a malformed dormant_ticks refuses a fresh claim as invalid_succession" do
    sim = Sim.new(Township.Matter, "replica:matter:row191-dormant", ["clerk", "resident"])

    {sim, genesis} =
      Sim.create_replica(sim, "clerk",
        policies: %{clerk: %{successor: "resident", dormant_ticks: "x"}}
      )

    sim = Sim.sync_all(sim)
    {sim, claim} = Sim.succeed(sim, "resident", :clerk, at_tick: 3, ops: [:close_matter])
    log = Sim.log(sim, "resident")
    analysis = Lattice.Authority.analyze(Township.Matter, log)

    assert analysis.reasons == %{claim.id => :invalid_succession}
    assert analysis.holder_epochs[:clerk].op_id == genesis.id

    for at <- [[genesis.id], Log.frontier(log)] do
      assert {:ok, snapshot, retained} =
               Lattice.CompactionSpike.compact(Township.Matter, log, at)

      result = Lattice.CompactionSpike.reduce_compacted(Township.Matter, snapshot, retained)
      assert result.reasons == analysis.reasons
      assert result.holders == analysis.holders
    end
  end

  test "a role policy naming no successor refuses a claim as unauthorized_succession" do
    for policy <- [%{dormant_ticks: 0}, "x"] do
      sim = Sim.new(Township.Matter, "replica:matter:row191-successor", ["clerk", "resident"])
      clerk = Sim.identity(sim, "clerk")

      d =
        Delegation.genesis(clerk, Sim.replica(sim),
          ops: [:close_matter],
          roles: [:clerk],
          live: true
        )

      {sim, genesis} = Sim.append(sim, "clerk", :authority, {:genesis, d, %{clerk: policy}})
      sim = Sim.sync_all(sim)
      {sim, claim} = Sim.succeed(sim, "resident", :clerk, at_tick: 3, ops: [:close_matter])
      log = Sim.log(sim, "resident")
      analysis = Lattice.Authority.analyze(Township.Matter, log)
      assert analysis.reasons == %{claim.id => :unauthorized_succession}, inspect(policy)

      for at <- [[genesis.id], Log.frontier(log)] do
        assert {:ok, snapshot, retained} =
                 Lattice.CompactionSpike.compact(Township.Matter, log, at)

        result = Lattice.CompactionSpike.reduce_compacted(Township.Matter, snapshot, retained)
        assert result.reasons == analysis.reasons
      end
    end
  end
end
