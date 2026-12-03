defmodule Lattice2.LogSyncTest do
  @moduledoc """
  Phase A gate: Op / canonical encoding / signing / Log / Sync.

  Covers behavior 1 at the raw-op level (op-set convergence after partition+heal),
  behavior 3 (idempotent sync), behavior 4 (tamper rejection at sync). Reduced-state
  convergence (the full behavior 1/2/18) is exercised in the Replica/CRDT tests.
  """
  use ExUnit.Case, async: true

  alias Lattice.{Identity, Log, Op, Sync}

  @replica "replica:thread:1"

  defp realm(seed), do: Identity.from_seed(seed, "seed:" <> seed)

  # Author an op on a realm's local log, depping on the realm's current frontier.
  defp author(log, identity, kind, body) do
    op = Op.new(identity, @replica, Log.frontier(log), kind, body)
    {Log.append!(log, op), op}
  end

  test "op id is a deterministic content hash; same content => same id" do
    a = realm("a")
    op1 = Op.new(a, @replica, [], :command, {:post, "hello"})
    op2 = Op.new(a, @replica, [], :command, {:post, "hello"})
    assert op1.id == op2.id
    assert Op.valid?(op1)

    different = Op.new(a, @replica, [], :command, {:post, "world"})
    refute different.id == op1.id
  end

  test "log dumps use deterministic external term encoding" do
    identity = realm("dump")

    log =
      Enum.reduce(1..40, Log.new(@replica), fn index, log ->
        {log, _op} = author(log, identity, :command, {:post, Integer.to_string(index)})
        log
      end)

    path =
      Path.join(System.tmp_dir!(), "lattice_log_dump_#{System.unique_integer([:positive])}")

    on_exit(fn -> File.rm(path) end)

    assert :ok = Log.dump(log, path)

    assert File.read!(path) ==
             :erlang.term_to_binary({:lattice_log_dump_v1, log}, [:deterministic])
  end

  test "restore accepts legacy v1 dumps written without deterministic encoding" do
    identity = realm("legacy-dump")
    {log, _op} = author(Log.new(@replica), identity, :command, {:post, "legacy"})

    path =
      Path.join(System.tmp_dir!(), "lattice_legacy_dump_#{System.unique_integer([:positive])}")

    on_exit(fn -> File.rm(path) end)

    File.write!(path, :erlang.term_to_binary({:lattice_log_dump_v1, log}))
    assert {:ok, ^log} = Log.restore(path)
  end

  test "deps order does not affect the op id (frontier order independence)" do
    a = realm("a")
    base = Op.new(a, @replica, [], :command, {:post, "g"})
    b1 = Op.new(a, @replica, ["x", "y", "z"], :command, {:post, "m"})
    b2 = Op.new(a, @replica, ["z", "x", "y"], :command, {:post, "m"})
    assert b1.id == b2.id
    assert base.id != b1.id
  end

  test "behavior 1 (raw): partitioned realms converge to identical op sets after heal+sync" do
    a = realm("a")
    b = realm("b")

    # Shared genesis both realms start from.
    genesis = Op.new(a, @replica, [], :command, {:post, "genesis"})
    log_a = Log.append!(Log.new(@replica), genesis)
    log_b = Log.append!(Log.new(@replica), genesis)

    # Partitioned: each realm appends its own convergent commands.
    {log_a, _} = author(log_a, a, :command, {:post, "a1"})
    {log_a, _} = author(log_a, a, :command, {:post, "a2"})
    {log_b, _} = author(log_b, b, :command, {:post, "b1"})

    refute Log.op_ids(log_a) == Log.op_ids(log_b)

    {log_a, log_b, report} = Sync.reconcile(log_a, log_b)
    assert report.into_a.frontier_after == Log.frontier(log_a)
    assert report.into_b.frontier_after == Log.frontier(log_b)

    assert Log.op_ids(log_a) == Log.op_ids(log_b)
    assert Log.frontier(log_a) == Log.frontier(log_b)
    assert Log.size(log_a) == 4
    # a was missing b1; b was missing a1, a2.
    assert report.into_a.accepted |> length() == 1
    assert report.into_b.accepted |> length() == 2
    assert report.into_a.quarantined == []
  end

  test "behavior 3: sync is idempotent — re-syncing inserts nothing" do
    a = realm("a")
    b = realm("b")
    genesis = Op.new(a, @replica, [], :command, {:post, "g"})
    log_a = Log.append!(Log.new(@replica), genesis)
    log_b = Log.append!(Log.new(@replica), genesis)
    {log_a, _} = author(log_a, a, :command, {:post, "a1"})
    {log_b, _} = author(log_b, b, :command, {:post, "b1"})

    {log_a, log_b, _} = Sync.reconcile(log_a, log_b)
    size_a = Log.size(log_a)

    {log_a2, log_b2, report} = Sync.reconcile(log_a, log_b)
    assert Log.size(log_a2) == size_a
    assert report.into_a.accepted == []
    assert report.into_b.accepted == []
    assert Log.op_ids(log_a2) == Log.op_ids(log_b2)
  end

  test "behavior 4: a tampered op fails verification and is quarantined at sync" do
    a = realm("a")
    genesis = Op.new(a, @replica, [], :command, {:post, "g"})
    op = Op.new(a, @replica, [genesis.id], :command, {:post, "authentic"})

    # Bit-flip the body but keep the original id/sig — exactly what a malicious
    # or corrupting peer would offer over the wire.
    tampered = %{op | body: {:post, "forged"}}
    refute Op.valid?(tampered)

    log = Log.append!(Log.new(@replica), genesis)
    {log, report} = Sync.deliver(log, [tampered])

    refute Log.has?(log, tampered.id)
    assert [{_id, :bad_signature}] = report.quarantined
    # Nothing dropped on the floor: it is retained for audit.
    assert [%{reason: :bad_signature}] = Log.quarantine(log)
  end

  test "behavior 4 regression: unencodable tampering is invalid and quarantined, not raised" do
    a = realm("a")
    genesis = Op.new(a, @replica, [], :command, {:post, "g"})
    op = Op.new(a, @replica, [genesis.id], :command, {:count, 1})
    tampered = %{op | body: {:count, -1}}

    refute Op.valid?(tampered)

    log = Log.append!(Log.new(@replica), genesis)
    {log, report} = Sync.deliver(log, [tampered])
    tampered_id = tampered.id

    refute Log.has?(log, tampered.id)
    assert [{^tampered_id, :bad_signature}] = report.quarantined
    assert [%{op: ^tampered, reason: :bad_signature}] = Log.quarantine(log)
  end

  test "behavior 4 regression: a quarantined forgery does not poison the valid op with the same id" do
    a = realm("a")
    genesis = Op.new(a, @replica, [], :command, {:post, "g"})
    valid = Op.new(a, @replica, [genesis.id], :command, {:post, "real"})
    # The op id excludes the signature, so a forgery shares the genuine op's id.
    forged = %{valid | sig: <<0::512>>}

    assert forged.id == valid.id
    refute Op.valid?(forged)
    assert Op.valid?(valid)

    log = Log.append!(Log.new(@replica), genesis)

    # Forgery arrives first and is quarantined...
    {log, r1} = Sync.deliver(log, [forged])
    refute Log.has?(log, forged.id)
    assert [{_id, :bad_signature}] = r1.quarantined

    # ...the genuine op with the same id is still accepted (no id-poisoning).
    {log, r2} = Sync.deliver(log, [valid])
    assert Log.has?(log, valid.id)
    assert r2.accepted == [valid.id]
  end

  test "any dep-respecting delivery order converges (buffering missing deps)" do
    a = realm("a")
    g = Op.new(a, @replica, [], :command, {:post, "g"})
    o1 = Op.new(a, @replica, [g.id], :command, {:post, "1"})
    o2 = Op.new(a, @replica, [o1.id], :command, {:post, "2"})
    o3 = Op.new(a, @replica, [o2.id], :command, {:post, "3"})

    # Deliver children before parents; Sync must buffer and still converge.
    {log, report} = Sync.deliver(Log.new(@replica), [o3, o2, o1, g])
    assert Log.size(log) == 4
    assert report.pending == []
    assert MapSet.new(report.accepted) == MapSet.new([g.id, o1.id, o2.id, o3.id])
  end

  describe "held-id integrity (gap: a known id used to skip validation)" do
    test "tampered bytes under a held id are quarantined and the held op is kept" do
      a = realm("a")
      genesis = Op.new(a, @replica, [], :command, {:post, "g"})
      op = Op.new(a, @replica, [genesis.id], :command, {:post, "authentic"})
      log = Log.new(@replica) |> Log.append!(genesis) |> Log.append!(op)

      tampered = %{op | body: {:post, "forged"}}
      refute Op.valid?(tampered)

      assert {:quarantined, log2, :bad_signature} = Log.accept(log, tampered)
      assert {:ok, ^op} = Log.fetch(log2, op.id)
      assert [%{op: ^tampered, reason: :bad_signature}] = Log.quarantine(log2)
      assert {:ok, [%{op_id: id, reason: :bad_signature}]} = Log.verified_quarantine(log2)
      assert id == op.id
      assert :ok = Log.verify_authenticity(log2)

      # A second forgery under the same id is not stored again.
      again = %{op | sig: :binary.copy(<<0>>, byte_size(op.sig))}
      assert {:quarantined, ^log2, :already_quarantined} = Log.accept(log2, again)

      {_log3, report} = Sync.deliver(log, [tampered])
      assert report.quarantined == [{op.id, :bad_signature}]
      assert report.accepted == [] and report.duplicate == []
    end

    test "a held integer body resent as a float is not an identical duplicate" do
      a = realm("a")
      op = Op.new(a, @replica, [], :command, {:count, 1})
      log = Log.append!(Log.new(@replica), op)

      floated = %{op | body: {:count, 1.0}}
      assert floated == op
      refute floated === op
      refute Op.valid?(floated)

      assert {:quarantined, log2, :bad_signature} = Log.accept(log, floated)
      assert {:ok, ^op} = Log.fetch(log2, op.id)
    end

    test "a valid re-encoding of a held op is an idempotent duplicate" do
      a = realm("a")
      x = Op.new(a, @replica, [], :command, {:post, "x"})
      y = Op.new(a, @replica, [], :command, {:post, "y"})
      op = Op.new(a, @replica, [x.id, y.id], :command, {:post, "m"})
      log = Enum.reduce([x, y, op], Log.new(@replica), &Log.append!(&2, &1))

      reordered = %{op | deps: Enum.reverse(op.deps)}
      refute reordered == op
      assert Op.valid?(reordered)

      assert {:ok, ^log} = Log.accept(log, reordered)
      assert {^log, report} = Sync.deliver(log, [op, reordered])
      assert report.duplicate == [op.id, op.id]
      assert report.accepted == [] and report.quarantined == []
    end
  end

  test "the report names the replica, both frontiers, duplicates and pending ops" do
    a = realm("a")
    g = Op.new(a, @replica, [], :command, {:post, "g"})
    o1 = Op.new(a, @replica, [g.id], :command, {:post, "1"})
    orphan = Op.new(a, @replica, ["missing-dep"], :command, {:post, "orphan"})
    wrong = Op.new(a, "replica:other", [], :command, {:post, "elsewhere"})
    log = Log.append!(Log.new(@replica), g)

    {log, report} = Sync.deliver(log, [g, o1, orphan, wrong])

    assert report.replica == @replica
    assert report.frontier_before == [g.id]
    assert report.frontier_after == Log.frontier(log)
    assert report.frontier_after == [o1.id]
    assert report.accepted == [o1.id]
    assert report.duplicate == [g.id]
    assert report.rejected == [{wrong.id, :wrong_replica}]
    assert report.quarantined == []
    assert report.pending == [orphan.id]
    assert report.semantic_quarantined == nil and report.semantic_released == nil
  end

  test "frontier_after matches a rescan for a dependency-incomplete log" do
    a = realm("a")
    p = Op.new(a, @replica, [], :command, {:post, "parent"})
    c = Op.new(a, @replica, [p.id], :command, {:post, "child"})

    # A child held without its parent, as `Log.from_ops/2` permits.
    log = Log.from_ops(@replica, %{c.id => c})
    assert Log.frontier(log) == [c.id]

    {delivered, report} = Sync.deliver(log, [p])
    assert report.accepted == [p.id]
    assert report.frontier_after == Log.frontier(delivered)
    assert report.frontier_after == [c.id]
  end

  test "semantic: names the authority verdicts a delivery changes, including held ops" do
    alias Lattice.Sim

    sim = Sim.new(Lattice.Demo.Thread, @replica, ["server", "phone"], seed: "witness")
    {sim, _g} = Sim.create_replica(sim, "server")
    sim = Sim.sync_all(sim)

    # A stale lock forked off the pre-transfer frontier, as in behavior 8.
    {branch, stale_lock} = Sim.command(sim, "server", :lock, [])
    {sim, _d} = Sim.transfer(sim, "server", "phone", :moderator, at_tick: 1)
    sim = Sim.sync_all(sim)

    main = Sim.log(sim, "server")
    branch_log = Sim.log(branch, "server")
    incoming = Sync.missing(branch_log, Log.op_ids(main))
    assert Enum.map(incoming, & &1.id) == [stale_lock.id]

    {merged, report} = Sync.deliver(main, incoming, semantic: Lattice.Demo.Thread)
    assert report.accepted == [stale_lock.id]
    assert report.semantic_quarantined == [{stale_lock.id, :stale_holder}]
    assert report.semantic_released == []

    # The receipt agrees with the judge run directly over the merged log.
    analysis = Lattice.Authority.analyze(Lattice.Demo.Thread, merged)
    assert Map.get(analysis.reasons, stale_lock.id) == :stale_holder

    # Reverse direction: the transfer reaching the stale branch reclassifies an op the
    # branch already held, which is why the verdict delta compares before and after.
    {_merged, back} =
      Sync.deliver(branch_log, Sync.missing(main, Log.op_ids(branch_log)),
        semantic: Lattice.Demo.Thread
      )

    assert {stale_lock.id, :stale_holder} in back.semantic_quarantined
    refute stale_lock.id in back.accepted

    {a2, b2, both} = Sync.reconcile(main, branch_log, semantic: Lattice.Demo.Thread)
    assert both.into_a.semantic_quarantined == report.semantic_quarantined

    # The incrementally derived frontier equals a full rescan on both sides.
    assert both.into_a.frontier_after == Log.frontier(a2)
    assert both.into_b.frontier_after == Log.frontier(b2)
    assert report.frontier_after == Log.frontier(merged)
  end
end
