defmodule LatticeCarrierServer.HolderTest do
  use ExUnit.Case, async: true

  alias Lattice.{Identity, Log, Op}
  alias LatticeCarrierServer.Holder

  @replica "replica:carrier-holder:test"

  defmodule StateReporter do
    def report(log) do
      %{op_ids: log |> Lattice.Log.op_ids() |> Enum.sort(), log_size: Lattice.Log.size(log)}
    end
  end

  @tag :tmp_dir
  test "startup removes orphaned atomic-dump temp files", %{tmp_dir: tmp_dir} do
    server_identity = Identity.from_seed("town-node", "carrier-holder-orphan-cleanup")
    path = Path.join(tmp_dir, "matter.log")
    orphan_paths = ["#{path}.tmp.1", "#{path}.tmp.2"]
    assert :ok = @replica |> Log.new() |> Log.dump(path)

    for orphan_path <- orphan_paths do
      assert :ok = File.write(orphan_path, "stale")
    end

    holder = start_holder(server_identity, path)

    assert Holder.op_ids(holder) == []
    assert Path.wildcard("#{path}.tmp.*") == []
  end

  @tag :tmp_dir
  test "startup refuses an orphan it cannot remove", %{tmp_dir: tmp_dir} do
    server_identity = Identity.from_seed("town-node", "carrier-holder-orphan-refusal")
    path = Path.join(tmp_dir, "matter.log")
    orphan_path = "#{path}.tmp.blocked"
    assert :ok = @replica |> Log.new() |> Log.dump(path)
    assert :ok = File.mkdir(orphan_path)
    assert :ok = File.write(Path.join(orphan_path, "still-here"), "stale")
    previous_flag = Process.flag(:trap_exit, true)

    try do
      assert {:error, :orphan_cleanup_failed} =
               Holder.start_link(
                 name: {:global, {__MODULE__, make_ref()}},
                 identity: server_identity,
                 source: {:path, path},
                 relay_realms: []
               )
    after
      Process.flag(:trap_exit, previous_flag)
    end
  end

  @tag :tmp_dir
  test "state reports remain read-only without a configured reporter", %{tmp_dir: tmp_dir} do
    server_identity = Identity.from_seed("town-node", "carrier-holder-state-read-only")
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.dump(path)
    holder = start_holder(server_identity, path)

    assert {:error, :read_only} = Holder.state_report(holder)
  end

  @tag :tmp_dir
  test "configured state reporter receives the current durable log", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-holder-state-reporter-author")
    server_identity = Identity.from_seed("town-node", "carrier-holder-state-reporter")
    op = Op.new(author, @replica, [], :command, {:post, "reported"})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(op) |> Log.dump(path)

    holder =
      start_supervised!(
        {Holder,
         name: {:global, {__MODULE__, make_ref()}},
         identity: server_identity,
         source: {:path, path},
         relay_realms: [],
         state_reporter: StateReporter}
      )

    assert {:ok, %{op_ids: [op_id], log_size: 1}} = Holder.state_report(holder)
    assert op_id == op.id
    assert Holder.op_ids(holder) == [op.id]
  end

  @tag :tmp_dir
  test "a pull serves a persisted op whose atoms are on the wire vocabulary", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-holder-listed-author")
    server_identity = Identity.from_seed("town-node", "carrier-holder-listed-server")
    listed = Op.new(author, @replica, [], :command, {:post, ["listed"]})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(listed) |> Log.dump(path)
    holder = start_holder(server_identity, path)

    assert {:ok, %{"type" => "ops", "ops" => [%{"id" => listed_id}]}} =
             Holder.read_page(holder, :pull, [], nil)

    assert listed_id == listed.id
  end

  @tag :tmp_dir
  test "a pull never serves a persisted op naming an atom off the wire vocabulary", %{
    tmp_dir: tmp_dir
  } do
    author = Identity.from_seed("author", "carrier-holder-off-list-author")
    server_identity = Identity.from_seed("town-node", "carrier-holder-off-list-server")
    listed = Op.new(author, @replica, [], :command, {:post, ["listed"]})

    # Persisted before the vocabulary closed: no peer would admit this frame.
    off_list = Op.new(author, @replica, [listed.id], :command, {:post, [:definitely_not_listed]})
    path = Path.join(tmp_dir, "legacy.log")

    assert :ok =
             @replica
             |> Log.new()
             |> Log.append!(listed)
             |> Log.append!(off_list)
             |> Log.dump(path)

    holder = start_holder(server_identity, path)

    assert {:error, :unknown_atom} = Holder.read_page(holder, :pull, [], nil)
    assert {:error, :unknown_atom} = Holder.read_page(holder, :pull, [listed.id], nil)

    assert {:ok, %{"type" => "frontier_result", "ids" => ids}} =
             Holder.read_page(holder, :frontier, [], nil)

    assert Enum.sort(ids) == Enum.sort([listed.id, off_list.id])
  end

  @tag :tmp_dir
  test "subscription returns a bounded baseline from the durable log", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-holder-baseline")
    server_identity = Identity.from_seed("town-node", "carrier-holder-server")

    log =
      Enum.reduce(1..70, Log.new(@replica), fn index, log ->
        Log.append!(log, Op.new(author, @replica, [], :command, {:post, "head #{index}"}))
      end)

    path = Path.join(tmp_dir, "matter.log")
    assert :ok = Log.dump(log, path)
    holder = start_holder(server_identity, path)

    assert {:ok,
            %{
              generation: 70,
              frontier: frontier,
              frontier_truncated: true
            }} = Holder.subscribe(holder, self())

    assert length(frontier) == 64
    assert frontier == log |> Log.frontier() |> Enum.sort() |> Enum.take(64)
    assert :ok = Holder.unsubscribe(holder, self())
  end

  @tag :tmp_dir
  test "a durable relay notifies subscribers once after persistence", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-holder-relay-author")
    relay_identity = Identity.from_seed("resident", "carrier-holder-relay-client")
    server_identity = Identity.from_seed("town-node", "carrier-holder-relay-server")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    relayed = Op.new(relay_identity, @replica, [base.id], :command, {:post, "relayed"})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    holder = start_holder(server_identity, path, [relay_identity.realm_id])

    assert {:ok, %{generation: 1}} = Holder.subscribe(holder, self())

    assert {:ok, %{accepted: [relayed_id]}} =
             Holder.relay(holder, relay_identity.realm_id, relayed)

    assert relayed_id == relayed.id

    assert_receive {:lattice_carrier_ops_available, ^holder,
                    %{generation: 2, frontier: [frontier], frontier_truncated: false}}

    assert frontier == relayed.id
    assert {:ok, persisted} = Log.restore(path)
    assert persisted |> Log.op_ids() |> Enum.sort() == [base.id, relayed.id] |> Enum.sort()

    assert {:ok, %{accepted: []}} = Holder.relay(holder, relay_identity.realm_id, relayed)
    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50
  end

  @tag :tmp_dir
  test "a tampered resend of a held id is quarantined evidence and never replaces the held op",
       %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-holder-held-id-author")
    relay_identity = Identity.from_seed("resident", "carrier-holder-held-id-client")
    server_identity = Identity.from_seed("town-node", "carrier-holder-held-id-server")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    holder = start_holder(server_identity, path, [relay_identity.realm_id])
    assert {:ok, %{generation: 1}} = Holder.subscribe(holder, self())

    tampered = %{base | body: {:post, "forged"}}

    assert {:ok, %{accepted: [], quarantined: [{id, :bad_signature}]}} =
             Holder.relay(holder, relay_identity.realm_id, tampered)

    assert id == base.id

    # Like any structural forgery, the evidence is persisted and counted in the
    # generation; the op set and frontier are unchanged.
    assert_receive {:lattice_carrier_ops_available, ^holder,
                    %{generation: 2, frontier: [frontier]}}

    assert frontier == base.id
    assert {:ok, persisted} = Log.restore(path)
    assert {:ok, ^base} = Log.fetch(persisted, base.id)
    assert [%{op: ^tampered, reason: :bad_signature}] = Log.quarantine(persisted)

    again = %{base | body: {:post, "forged again"}}
    assert {:ok, nil} = Holder.acknowledge(holder, self(), 2)

    assert {:ok, %{quarantined: [{_id, :already_quarantined}]}} =
             Holder.relay(holder, relay_identity.realm_id, again)

    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50
  end

  @tag :tmp_dir
  test "a slow subscriber has one outstanding hint and acknowledges the latest generation", %{
    tmp_dir: tmp_dir
  } do
    author = Identity.from_seed("author", "carrier-holder-coalesce-author")
    relay_identity = Identity.from_seed("resident", "carrier-holder-coalesce-client")
    server_identity = Identity.from_seed("town-node", "carrier-holder-coalesce-server")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    first = Op.new(relay_identity, @replica, [base.id], :command, {:post, "first"})
    second = Op.new(relay_identity, @replica, [first.id], :command, {:post, "second"})
    third = Op.new(relay_identity, @replica, [second.id], :command, {:post, "third"})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    holder = start_holder(server_identity, path, [relay_identity.realm_id])

    assert {:ok, %{generation: 1}} = Holder.subscribe(holder, self())

    for op <- [first, second, third] do
      assert {:ok, %{accepted: [accepted_id]}} =
               Holder.relay(holder, relay_identity.realm_id, op)

      assert accepted_id == op.id
    end

    assert_receive {:lattice_carrier_ops_available, ^holder, %{generation: 2}}
    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50

    assert {:ok, %{generation: 4, frontier: [frontier], frontier_truncated: false}} =
             Holder.acknowledge(holder, self(), 2)

    assert frontier == third.id
    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50
  end

  @tag :tmp_dir
  test "subscriptions monitor their owners and clean up after exit", %{tmp_dir: tmp_dir} do
    server_identity = Identity.from_seed("town-node", "carrier-holder-monitor-server")
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.dump(path)
    holder = start_holder(server_identity, path)
    subscriber = spawn(fn -> Process.sleep(:infinity) end)

    assert {:ok, %{generation: 0}} = Holder.subscribe(holder, subscriber)
    assert {:monitors, monitors} = Process.info(holder, :monitors)
    assert {:process, subscriber} in monitors

    Process.exit(subscriber, :kill)

    assert eventually(fn ->
             {:monitors, monitors} = Process.info(holder, :monitors)
             {:process, subscriber} not in monitors
           end)
  end

  @tag :tmp_dir
  test "quarantine generation is durable and restart-stable", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-holder-quarantine-author")
    relay_identity = Identity.from_seed("resident", "carrier-holder-quarantine-client")
    server_identity = Identity.from_seed("town-node", "carrier-holder-quarantine-server")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    forged = Op.new(relay_identity, @replica, [base.id], :command, {:post, "forged"})
    forged = %{forged | sig: <<0::512>>}
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    holder = start_holder(server_identity, path, [relay_identity.realm_id])

    assert {:ok, %{generation: 1}} = Holder.subscribe(holder, self())

    assert {:ok, %{quarantined: [{forged_id, :bad_signature}]}} =
             Holder.relay(holder, relay_identity.realm_id, forged)

    assert forged_id == forged.id

    assert_receive {:lattice_carrier_ops_available, ^holder,
                    %{generation: 2, frontier: [frontier], frontier_truncated: false}}

    assert frontier == base.id

    assert {:ok, %{quarantined: [{^forged_id, :already_quarantined}]}} =
             Holder.relay(holder, relay_identity.realm_id, forged)

    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50
    assert :ok = stop_supervised(Holder)
    restarted = start_holder(server_identity, path, [relay_identity.realm_id])
    assert {:ok, %{generation: 2}} = Holder.subscribe(restarted, self())
  end

  @tag :tmp_dir
  test "non-durable and non-changing relays stay silent", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-holder-silent-author")
    relay_identity = Identity.from_seed("resident", "carrier-holder-silent-client")
    server_identity = Identity.from_seed("town-node", "carrier-holder-silent-server")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    accepted = Op.new(relay_identity, @replica, [base.id], :command, {:post, "accepted"})
    pending = Op.new(relay_identity, @replica, ["missing"], :command, {:post, "pending"})
    rejected = Op.new(relay_identity, "replica:wrong", [], :command, {:post, "rejected"})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    holder = start_holder(server_identity, path, [relay_identity.realm_id])
    assert {:ok, %{generation: 1}} = Holder.subscribe(holder, self())

    assert {:ok, %{pending: [pending_id]}} =
             Holder.relay(holder, relay_identity.realm_id, pending)

    assert pending_id == pending.id

    assert {:ok, %{rejected: [{rejected_id, :wrong_replica}]}} =
             Holder.relay(holder, relay_identity.realm_id, rejected)

    assert rejected_id == rejected.id
    assert {:error, :read_only} = Holder.relay(holder, "realm:read-only", accepted)
    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50

    assert :ok = Holder.unsubscribe(holder, self())

    assert {:ok, %{accepted: [accepted_id]}} =
             Holder.relay(holder, relay_identity.realm_id, accepted)

    assert accepted_id == accepted.id
    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50

    assert {:ok, %{generation: 2}} = Holder.subscribe(holder, self())
    assert :ok = File.rm(path)
    assert :ok = File.mkdir(path)
    next = Op.new(relay_identity, @replica, [accepted.id], :command, {:post, "not durable"})

    assert {:error, {:persistence_failed, _reason}} =
             Holder.relay(holder, relay_identity.realm_id, next)

    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50
  end

  @tag :tmp_dir
  test "a relay-enabled holder refuses a log that does not re-serialize to its own bytes", %{
    tmp_dir: tmp_dir
  } do
    server_identity = Identity.from_seed("town-node", "carrier-holder-encoding-drift")
    path = Path.join(tmp_dir, "matter.log")
    # Same log, different (compressed, non-deterministic) encoding: restores fine,
    # but Log.dump_bytes/1 would not reproduce the file.
    log = Log.new(@replica)
    File.write!(path, :erlang.term_to_binary({:lattice_log_dump_v1, log}, [:compressed]))
    assert {:ok, _} = Log.restore(path)
    refute File.read!(path) == Log.dump_bytes(log)
    previous_flag = Process.flag(:trap_exit, true)

    try do
      assert {:error, {:source_error, :disk_encoding_drift}} =
               Holder.start_link(
                 name: {:global, {__MODULE__, make_ref()}},
                 identity: server_identity,
                 source: {:path, path},
                 relay_realms: [server_identity.realm_id]
               )

      # A direct caller passing a set of realms gets the same startup proof.
      assert {:error, {:source_error, :disk_encoding_drift}} =
               Holder.start_link(
                 name: {:global, {__MODULE__, make_ref()}},
                 identity: server_identity,
                 source: {:path, path},
                 relay_realms: MapSet.new([server_identity.realm_id])
               )

      # Read-only holders never persist, so the same file still boots.
      assert {:ok, pid} =
               Holder.start_link(
                 name: {:global, {__MODULE__, make_ref()}},
                 identity: server_identity,
                 source: {:path, path},
                 relay_realms: []
               )

      GenServer.stop(pid)
    after
      Process.flag(:trap_exit, previous_flag)
    end
  end

  defmodule DriftNamedDurability do
    def sync_file(_path), do: {:error, :disk_encoding_drift}
    def rename(source, destination), do: File.rename(source, destination)
    def sync_directory(_path), do: :ok
  end

  @tag :tmp_dir
  test "a durability failure that shares the drift reason is still a durability failure", %{
    tmp_dir: tmp_dir
  } do
    server_identity = Identity.from_seed("town-node", "carrier-holder-drift-named-failure")
    path = Path.join(tmp_dir, "matter.log")
    log = Log.new(@replica)
    assert :ok = Log.dump(log, path)
    assert File.read!(path) == Log.dump_bytes(log)
    previous_flag = Process.flag(:trap_exit, true)

    try do
      assert {:error, {:durability_unsupported, :disk_encoding_drift}} =
               Holder.start_link(
                 name: {:global, {__MODULE__, make_ref()}},
                 identity: server_identity,
                 source: {:path, path},
                 relay_realms: [server_identity.realm_id],
                 durability: DriftNamedDurability
               )
    after
      Process.flag(:trap_exit, previous_flag)
    end
  end

  defp start_holder(identity, path, relay_realms \\ []) do
    start_supervised!(
      {Holder,
       name: {:global, {__MODULE__, make_ref()}},
       identity: identity,
       source: {:path, path},
       relay_realms: relay_realms}
    )
  end

  defp eventually(fun, attempts \\ 50)

  defp eventually(fun, attempts) when attempts > 0 do
    if fun.() do
      true
    else
      Process.sleep(10)
      eventually(fun, attempts - 1)
    end
  end

  defp eventually(_fun, 0), do: false
end
