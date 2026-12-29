defmodule LatticeCarrierServer.FenceRecoveryTest do
  @moduledoc """
  Row 721: a holder fenced after an ambiguous storage outcome proves its path
  again, in place, before it accepts writes.
  """
  use ExUnit.Case, async: false

  alias Lattice.{Identity, Log, Op}
  alias LatticeCarrierServer.{DemoAdmission, Durability, Health, Holder, Runtime}
  alias LatticeCarrierServer.Operator.ReleaseGate

  @moduletag :capture_log

  @route "route"
  @key {:holder, @route}
  @replica "replica:fence-recovery"

  # Faults are keyed by the log's directory. Every adapter call is reported to
  # the arming test, so a recovery attempt that reaches the rewrite is visible.
  defmodule Fault do
    def arm(dir, fault, observer \\ self()),
      do: :persistent_term.put({__MODULE__, dir}, {fault, observer})

    def clear(dir), do: arm(dir, nil, observer(dir))
    def forget(dir), do: :persistent_term.erase({__MODULE__, dir})

    def sync_file(path) do
      case call(Path.dirname(path), :sync_file) do
        :before -> {:error, :injected_before}
        _ -> Durability.Posix.sync_file(path)
      end
    end

    def rename(from, to) do
      case call(Path.dirname(to), :rename) do
        :no_rename ->
          {:error, :eio}

        _ ->
          File.rename(from, to)
      end
    end

    def sync_directory(dir) do
      case call(dir, :sync_directory) do
        :after ->
          {:error, :injected_after}

        :hang ->
          receive do
            :continue -> :ok
          end

        _ ->
          :ok
      end
    end

    defp observer(dir), do: elem(:persistent_term.get({__MODULE__, dir}, {nil, self()}), 1)

    defp call(dir, step) do
      case :persistent_term.get({__MODULE__, dir}, nil) do
        {fault, observer} ->
          send(observer, {:fault_call, step, self()})
          fault

        nil ->
          nil
      end
    end
  end

  @initial_ms 20
  @max_ms 80

  setup context do
    put_env(:fence_recovery_initial_ms, @initial_ms)
    put_env(:fence_recovery_max_ms, @max_ms)
    if dir = context[:tmp_dir], do: on_exit(fn -> Fault.forget(dir) end)
    :ok
  end

  test "only the recorded holder, with no write or proof in flight, unfences a key" do
    owner = gate!()
    {:ok, start} = ReleaseGate.acquire(owner, @key)
    :ok = ReleaseGate.complete(owner, start, @key, self())

    {:ok, write} = ReleaseGate.acquire(owner, {:holder_write, @key, self()})
    :ok = ReleaseGate.fence_writes(owner, @key)
    assert {:error, _} = ReleaseGate.unfence_writes(owner, @key)
    :ok = ReleaseGate.finish(owner, write)

    assert {:error, :persistence_ambiguous} =
             ReleaseGate.acquire(owner, {:holder_write, @key, self()})

    # A proof is admitted through the fence, one at a time.
    {:ok, proof} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
    assert :ok = ReleaseGate.authorize_write(owner, proof)
    assert {:error, _} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
    assert {:error, _} = ReleaseGate.unfence_writes(owner, @key)
    :ok = ReleaseGate.finish(owner, proof)

    assert {:error, _} = Task.await(Task.async(fn -> ReleaseGate.unfence_writes(owner, @key) end))
    stranger = spawn(fn -> Process.sleep(:infinity) end)
    assert {:error, _} = ReleaseGate.acquire(owner, {:holder_recovery, @key, stranger})
    Process.exit(stranger, :kill)

    assert ReleaseGate.accepting?(owner)
    assert :ok = ReleaseGate.unfence_writes(owner, @key)
    # Without a fence there is nothing to prove, and no proof to run beside a write.
    assert {:error, _} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
    {:ok, again} = ReleaseGate.acquire(owner, {:holder_write, @key, self()})
    :ok = ReleaseGate.finish(owner, again)

    :ok = ReleaseGate.fence_writes(owner, @key)
    {:ok, late} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
    {:ok, closing} = ReleaseGate.close(owner, "attempt", %{})
    # Like a write lease, a proof lease is hidden from snapshots but blocks a commit.
    assert closing.leases == %{}
    assert {:error, :release_closed} = ReleaseGate.authorize_write(owner, late)
    :ok = ReleaseGate.finish(owner, late)
    assert {:error, _} = ReleaseGate.unfence_writes(owner, @key)
    assert {:error, _} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
  end

  @tag :tmp_dir
  test "a timeout after the rename recovers without a restart", %{tmp_dir: dir} do
    put_env(:persistence_timeout_ms, 1_000)
    {holder, path, author} = holder(dir, gate!())
    landed = op(author, "landed, unacknowledged")
    Fault.arm(dir, :hang)
    task = Task.async(fn -> Holder.relay(holder, "author", landed) end)
    assert_receive {:fault_call, :sync_directory, _worker}, 1_000
    Fault.clear(dir)

    assert {:error, {:persistence_failed, :persistence_timeout}} = Task.await(task)
    await_ready(holder)
    assert Holder.op_ids(holder) == [landed.id]
    before = file_snapshot(path)
    assert {:ok, %{accepted: []}} = Holder.relay(holder, "author", landed)
    assert file_snapshot(path) == before
    next = op(author, "next")
    assert {:ok, %{accepted: [id]}} = Holder.relay(holder, "author", next)
    assert id == next.id
  end

  @tag :tmp_dir
  test "stays fenced, serving nothing new, while storage keeps failing", %{tmp_dir: dir} do
    {holder, _path, author} = holder(dir, gate!())
    landed = op(author, "landed")
    Fault.arm(dir, :after)

    assert {:error, {:persistence_failed, :injected_after}} =
             Holder.relay(holder, "author", landed)

    flush_calls()
    for _ <- 1..3, do: assert_receive({:fault_call, :sync_directory, _}, 1_000)
    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    assert {:error, :persistence_ambiguous} = Holder.relay(holder, "author", op(author, "other"))
    assert Holder.op_ids(holder) == []

    Fault.clear(dir)
    await_ready(holder)
    assert Holder.op_ids(holder) == [landed.id]
  end

  @tag :tmp_dir
  test "a proof that hangs is abandoned and the next one still runs", %{tmp_dir: dir} do
    put_env(:persistence_timeout_ms, 500)
    {holder, _path, author} = holder(dir, gate!())
    landed = op(author, "landed")
    Fault.arm(dir, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", landed)
    Fault.arm(dir, :hang)
    flush_calls()
    assert_receive {:fault_call, :sync_directory, worker}, 1_000
    Fault.clear(dir)
    monitor = Process.monitor(worker)
    assert_receive {:DOWN, ^monitor, :process, ^worker, _}, 2_000
    await_ready(holder)
    assert Holder.op_ids(holder) == [landed.id]
  end

  @tag :tmp_dir
  test "a proof rewrites the file through every durability step", %{tmp_dir: dir} do
    # Attempts are driven by hand, so each fault covers exactly one of them.
    put_env(:fence_recovery_initial_ms, 600_000)
    put_env(:fence_recovery_max_ms, 600_000)
    {holder, path, author} = holder(dir, gate!())
    Fault.arm(dir, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", op(author, "one"))
    {bytes, _inode, _mtime} = file_snapshot(path)

    for {fault, steps} <- [
          before: [:sync_file],
          no_rename: [:sync_file, :rename],
          after: [:sync_file, :rename, :sync_directory]
        ] do
      Fault.arm(dir, fault)
      flush_calls()
      send(holder, :recover_fence)
      assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
      assert recorded_steps() == steps
    end

    Fault.arm(dir, nil)
    {^bytes, unproven, _mtime} = file_snapshot(path)
    send(holder, :recover_fence)
    assert :ok = Holder.ready?(holder)
    assert recorded_steps() == [:sync_file, :rename, :sync_directory]
    assert {^bytes, proven, _mtime} = file_snapshot(path)
    # Only the file it replaced: the number of an earlier, unlinked one can be used again.
    assert proven != unproven
  end

  @tag :tmp_dir
  test "a write the gate refused is never adopted from disk", %{tmp_dir: dir} do
    put_env(:fence_recovery_initial_ms, 600_000)
    put_env(:fence_recovery_max_ms, 600_000)
    owner = gate!()
    {holder, path, author} = holder(dir, owner)
    refused = op(author, "never attempted")
    :ok = ReleaseGate.fence_writes(owner, @key)

    assert {:error, {:persistence_failed, :persistence_ambiguous}} =
             Holder.relay(holder, "author", refused)

    dump_history!(path, refused)
    before = file_snapshot(path)
    send(holder, :recover_fence)

    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    assert Holder.op_ids(holder) == []
    assert file_snapshot(path) == before
  end

  @tag :tmp_dir
  test "a write that never landed recovers to the old log", %{tmp_dir: dir} do
    {holder, path, author} = holder(dir, gate!())
    lost = op(author, "never renamed")
    before = File.read!(path)
    Fault.arm(dir, :no_rename)
    assert {:error, {:persistence_failed, :eio}} = Holder.relay(holder, "author", lost)
    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    Fault.clear(dir)
    await_ready(holder)

    assert Holder.op_ids(holder) == []
    assert File.read!(path) == before
    assert {:ok, %{accepted: [id]}} = Holder.relay(holder, "author", lost)
    assert id == lost.id
    assert {:ok, %{accepted: []}} = Holder.relay(holder, "author", lost)
  end

  @tag :tmp_dir
  test "a third history on disk is never unfenced or overwritten", %{tmp_dir: dir} do
    {holder, path, author} = holder(dir, gate!())
    Fault.arm(dir, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", op(author, "mine"))
    dump_history!(path, op(author, "someone else's"))
    before = file_snapshot(path)
    Fault.clear(dir)
    await_backed_off(holder)
    Process.sleep(3 * @max_ms)

    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    assert file_snapshot(path) == before
  end

  @tag :tmp_dir
  test "a closed release is never unfenced or written again", %{tmp_dir: dir} do
    owner = gate!()
    {holder, path, author} = holder(dir, owner)
    Fault.arm(dir, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", op(author, "one"))
    # The holder is retrying before the close, so the silence after it means something.
    flush_calls()
    assert_receive {:fault_call, :sync_directory, _}, 1_000
    assert {:ok, _} = ReleaseGate.close(owner, "attempt", %{})
    # Any attempt admitted before the close has finished once the holder answers.
    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    before = file_snapshot(path)
    flush_calls()
    Fault.clear(dir)

    refute_receive {:fault_call, _, _}, 3 * @max_ms
    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    assert file_snapshot(path) == before
  end

  @tag :tmp_dir
  test "after recovery the gate admits writes again and a release drains", %{tmp_dir: dir} do
    owner = gate!()
    {holder, path, author} = holder(dir, owner)
    landed = op(author, "landed")
    Fault.arm(dir, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", landed)
    Fault.clear(dir)
    await_ready(holder)

    assert {:ok, lease} = ReleaseGate.acquire(owner, {:holder_write, @key, holder})
    :ok = ReleaseGate.finish(owner, lease)
    assert {:ok, _} = ReleaseGate.close(owner, "attempt", %{})
    assert {:ok, %{log: held}} = GenServer.call(holder, {:drain_release, owner})
    assert {:ok, %{log: disk}} = Log.restore_verified(path)
    assert held == disk
    assert disk.ops[landed.id] == landed
  end

  @tag :tmp_dir
  test "a holder without a release owner recovers", %{tmp_dir: dir} do
    {holder, _path, author} = holder(dir, nil)
    landed = op(author, "landed")
    Fault.arm(dir, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", landed)
    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    Fault.clear(dir)
    await_ready(holder)
    assert Holder.op_ids(holder) == [landed.id]
    assert {:ok, %{accepted: [_]}} = Holder.relay(holder, "author", op(author, "next"))
  end

  @tag :tmp_dir
  test "a diverged disk fences until the exact bytes are back", %{tmp_dir: dir} do
    {holder, path, author} = holder(dir, gate!())
    served = File.read!(path)
    dump_history!(path, op(author, "someone else's"))
    mine = op(author, "mine")

    assert {:error, {:persistence_failed, :disk_history_diverged}} =
             Holder.relay(holder, "author", mine)

    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    File.write!(path, served)
    await_ready(holder)
    assert {:ok, %{accepted: [_]}} = Holder.relay(holder, "author", mine)
  end

  @tag :tmp_dir
  test "a duplicate is not acknowledged while the log file is missing", %{tmp_dir: dir} do
    {holder, path, author} = holder(dir, gate!())
    mine = op(author, "mine")
    assert {:ok, %{accepted: [_]}} = Holder.relay(holder, "author", mine)
    # Once the file is old enough, the second answer keeps its stamp.
    Process.sleep(3_000)
    assert {:ok, %{accepted: []}} = Holder.relay(holder, "author", mine)
    assert {:ok, %{accepted: []}} = Holder.relay(holder, "author", mine)
    assert :sys.get_state(holder).disk_stamp
    served = File.read!(path)
    File.rm!(path)

    assert {:error, {:persistence_failed, :durability_unsupported}} =
             Holder.relay(holder, "author", mine)

    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    File.write!(path, served)
    await_ready(holder)
    assert {:ok, %{accepted: []}} = Holder.relay(holder, "author", mine)
  end

  @tag :tmp_dir
  test "a duplicate is not acknowledged over another history of the same size", %{tmp_dir: dir} do
    {holder, path, author} = holder(dir, gate!())
    mine = op(author, "mine")
    assert {:ok, %{accepted: [_]}} = Holder.relay(holder, "author", mine)
    assert {:ok, %{accepted: []}} = Holder.relay(holder, "author", mine)
    # Same size, written in place, within the same second.
    size = File.stat!(path).size
    dump_history!(path <> ".other", op(author, "them"))
    File.write!(path, File.read!(path <> ".other"))
    assert File.stat!(path).size == size
    before = file_snapshot(path)

    assert {:error, {:persistence_failed, :disk_history_diverged}} =
             Holder.relay(holder, "author", mine)

    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)
    assert file_snapshot(path) == before
  end

  @tag :tmp_dir
  test "an unreadable disk fences without being reported as diverged", %{tmp_dir: dir} do
    {holder, path, author} = holder(dir, gate!())
    served = File.read!(path)
    mine = op(author, "mine")
    File.rm!(path)
    File.mkdir!(path)

    assert {:error, {:persistence_failed, :durability_unsupported}} =
             Holder.relay(holder, "author", mine)

    assert {:error, :persistence_ambiguous} = Holder.ready?(holder)

    :ok =
      Durability.with_target_lock(path, fn ->
        File.rmdir!(path)
        File.write!(path, served)
      end)

    await_ready(holder)
    assert {:ok, %{accepted: [_]}} = Holder.relay(holder, "author", mine)
  end

  # `mktemp` runs between the byte comparison and the stat before replacement,
  # so a shim there changes the log at that point every time.
  for {change, script} <- [
        {"removed", "/bin/rm '$LOG'"},
        {"made unreadable", "/bin/chmod 000 '$LOG'"},
        {"replaced by a directory", "/bin/rm '$LOG' && /bin/mkdir '$LOG'"}
      ] do
    @tag :tmp_dir
    test "a log #{change} after the comparison fences the holder", %{tmp_dir: dir} do
      File.chmod!(dir, 0o755)
      {holder, path, author} = holder(dir, gate!())
      served = File.read!(path)
      mine = op(author, "mine")
      shim_dir = Path.join(dir, "shim")
      File.mkdir!(shim_dir)
      shim = Path.join(shim_dir, "mktemp")
      real = System.find_executable("mktemp")
      change = String.replace(unquote(script), "$LOG", path)
      File.write!(shim, "#!/bin/sh\n#{change}\nexec '#{real}' \"$@\"\n")
      File.chmod!(shim, 0o755)
      previous = System.get_env("PATH")
      on_exit(fn -> System.put_env("PATH", previous) end)
      System.put_env("PATH", shim_dir <> ":" <> previous)

      assert {:error, {:persistence_failed, :durability_unsupported}} =
               Holder.relay(holder, "author", mine)

      System.put_env("PATH", previous)
      assert {:error, :persistence_ambiguous} = Holder.ready?(holder)

      :ok =
        Durability.with_target_lock(path, fn ->
          File.rm_rf!(path)
          File.write!(path, served)
        end)

      await_ready(holder)
      assert {:ok, %{accepted: [_]}} = Holder.relay(holder, "author", mine)
    end
  end

  @tag :tmp_dir
  test "a subscriber hears once of an operation adopted by recovery", %{tmp_dir: dir} do
    {holder, _path, author} = holder(dir, gate!())
    {:ok, _} = Holder.subscribe(holder, self())
    Fault.arm(dir, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", op(author, "one"))
    refute_received {:lattice_carrier_ops_available, ^holder, _}
    Fault.clear(dir)

    assert_receive {:lattice_carrier_ops_available, ^holder, %{generation: 1}}, 1_000
    refute_receive {:lattice_carrier_ops_available, ^holder, _}, 3 * @max_ms
  end

  @tag :tmp_dir
  test "reads follow the log that recovery adopts", %{tmp_dir: dir} do
    put_env(:fence_recovery_initial_ms, 600_000)
    put_env(:fence_recovery_max_ms, 600_000)
    {holder, _path, author} = holder(dir, gate!())

    for index <- 1..3 do
      text = "#{index}: #{String.duplicate("x", 30_000)}"
      assert {:ok, _} = Holder.relay(holder, "author", op(author, text))
    end

    Fault.arm(dir, :after)
    adopted = op(author, "adopted")
    assert {:error, {:persistence_failed, _}} = Holder.relay(holder, "author", adopted)

    # Fenced reads still serve the log that was acknowledged.
    assert {:ok, %{"next_cursor" => cursor}} = Holder.read_page(holder, :pull, [], nil)
    assert {:ok, _} = Holder.read_page(holder, :pull, [], cursor)

    Fault.clear(dir)
    send(holder, :recover_fence)
    await_ready(holder)

    assert {:error, :stale_cursor} = Holder.read_page(holder, :pull, [], cursor)
    have = holder |> Holder.op_ids() |> List.delete(adopted.id)
    assert {:ok, %{"ops" => [%{"id" => id}]}} = Holder.read_page(holder, :pull, have, nil)
    assert id == adopted.id
  end

  @tag :tmp_dir
  test "readiness of a manifest instance follows the fence", %{tmp_dir: dir} do
    put_env(:storage_check_ttl_ms, 0)
    instance = boot!(dir, nil)
    assert Health.ready?()
    Fault.arm(instance.log_dir, :after)

    assert {:error, {:persistence_failed, _}} =
             Holder.relay(instance.holder, "author", op(instance.author, "one", instance.replica))

    refute Health.ready?()
    Fault.clear(instance.log_dir)
    await(fn -> Health.ready?() end)
  end

  @tag :tmp_dir
  test "a fence raised while readiness is probing storage is reported", %{tmp_dir: dir} do
    put_env(:storage_check_ttl_ms, 0)
    put_env(:persistence_timeout_ms, 300)
    put_env(:fence_recovery_initial_ms, 600_000)
    put_env(:health_durability_impl, Fault)
    instance = boot!(dir, nil)
    Fault.arm(instance.log_dir, :hang)
    probe = Task.async(fn -> Health.ready?() end)
    assert_receive {:fault_call, :sync_directory, rehearsal}, 1_000

    # The probe holds the target lock, so the write times out behind it.
    assert {:error, {:persistence_failed, :persistence_timeout}} =
             Holder.relay(instance.holder, "author", op(instance.author, "one", instance.replica))

    Fault.clear(instance.log_dir)
    send(rehearsal, :continue)
    refute Task.await(probe)
  end

  @tag :tmp_dir
  test "a fence outside the manifest does not fail readiness", %{tmp_dir: dir} do
    put_env(:storage_check_ttl_ms, 0)
    put_env(:fence_recovery_initial_ms, 600_000)
    put_env(:health_durability_impl, Fault)
    instance = boot!(dir, nil)
    other = Path.join(dir, "slot")
    File.mkdir_p!(other)
    on_exit(fn -> Fault.forget(other) end)
    {slot, _path, author} = holder(other, nil)
    Fault.arm(instance.log_dir, :hang)
    probe = Task.async(fn -> Health.ready?() end)
    assert_receive {:fault_call, :sync_directory, rehearsal}, 1_000

    Fault.arm(other, :after)
    assert {:error, {:persistence_failed, _}} = Holder.relay(slot, "author", op(author, "one"))
    assert {:error, :persistence_ambiguous} = Holder.ready?(slot)

    Fault.clear(instance.log_dir)
    send(rehearsal, :continue)
    assert Task.await(probe)
  end

  @tag :tmp_dir
  test "an admitted demo key pays for an operation adopted by recovery", %{tmp_dir: dir} do
    instance = boot!(dir, instances: ["space"], port: 0)
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519)
    demo = %Identity{realm_id: DemoAdmission.realm_for(pub), pub: pub, priv: priv}
    {:ok, _} = DemoAdmission.admit(pub)
    [{_, _, _, 0, admission}] = :ets.lookup(DemoAdmission.table(), demo.realm_id)
    size = File.stat!(instance.log_path).size
    Fault.arm(instance.log_dir, :after)

    assert {:error, {:persistence_failed, _}} =
             Holder.relay(
               instance.holder,
               demo.realm_id,
               op(demo, "demo", instance.replica),
               admission
             )

    assert [{_, _, _, 0, _}] = :ets.lookup(DemoAdmission.table(), demo.realm_id)
    Fault.clear(instance.log_dir)
    await_ready(instance.holder)

    growth = File.stat!(instance.log_path).size - size
    assert growth > 0
    assert [{_, _, _, ^growth, _}] = :ets.lookup(DemoAdmission.table(), demo.realm_id)
  end

  defp gate! do
    start_supervised!({ReleaseGate, latch: :atomics.new(1, [])})
    ReleaseGate.owner()
  end

  defp holder(dir, owner) do
    path = Path.join(dir, "matter.log")
    :ok = Log.dump(Log.new(@replica), path)

    opts = [
      name: {:global, make_ref()},
      identity: Identity.from_seed("server", "fence-recovery-server"),
      source: {:path, path},
      relay_realms: ["author"],
      durability: Fault,
      release_owner: owner,
      release_route: @route
    ]

    holder = start_supervised!(Supervisor.child_spec({Holder, opts}, restart: :temporary))
    {holder, path, Identity.from_seed("author", "fence-recovery-author")}
  end

  defp op(author, text, replica \\ @replica),
    do: Op.new(author, replica, [], :command, {:post, [text]})

  # An independent writer, serialized like any other so it cannot interleave
  # with a recovery attempt.
  defp dump_history!(path, op) do
    :ok =
      Durability.with_target_lock(path, fn ->
        Log.dump(Log.append!(Log.new(@replica), op), path)
      end)
  end

  defp file_snapshot(path) do
    stat = File.stat!(path, time: :posix)
    {File.read!(path), stat.inode, stat.mtime}
  end

  defp flush_calls do
    receive do
      {:fault_call, _, _} -> flush_calls()
    after
      0 -> :ok
    end
  end

  defp recorded_steps do
    receive do
      {:fault_call, step, _} -> [step | recorded_steps()]
    after
      50 -> []
    end
  end

  defp await(fun, attempts \\ 300) do
    cond do
      fun.() -> :ok
      attempts == 0 -> flunk("condition not reached")
      true -> Process.sleep(10) && await(fun, attempts - 1)
    end
  end

  defp await_ready(holder), do: await(fn -> Holder.ready?(holder) == :ok end)

  # The delay reaches its cap only after repeated failed attempts.
  defp await_backed_off(holder),
    do: await(fn -> :sys.get_state(holder)[:recovery_delay_ms] == @max_ms end)

  # A manifest deployment of one relay instance with the fault adapter swapped
  # into its booted holder: the manifest has no adapter option.
  defp boot!(dir, demo) do
    previous =
      Map.new([:manifest, :demo_admission], fn key ->
        {key, Application.fetch_env(:lattice_carrier_server, key)}
      end)

    on_exit(fn ->
      :ok = Application.stop(:lattice_carrier_server)
      Enum.each(previous, &restore_env/1)
      {:ok, _} = Application.ensure_all_started(:lattice_carrier_server)
    end)

    replica = "replica:treehouse:test:fence-recovery"
    author = Identity.from_seed("author", "fence-recovery-author")
    log_dir = Path.join(dir, "data")
    File.mkdir_p!(log_dir)
    log_path = Path.join(log_dir, "space.log")
    :ok = Log.dump(Log.new(replica), log_path)
    seed = :crypto.hash(:sha256, "fence-recovery-#{Path.basename(dir)}")
    {pub, _} = :crypto.generate_key(:eddsa, :ed25519, seed)
    identity_path = Path.join(dir, "identity")
    File.write!(identity_path, Base.encode16(seed, case: :lower))
    File.chmod!(identity_path, 0o600)

    entry = %{
      "name" => "space",
      "realm" => "carrier",
      "identity_file" => identity_path,
      "log_file" => log_path,
      "listener" => %{"ip" => "127.0.0.1", "port" => 0},
      "trusted_peers" => [%{"realm" => "author", "pubkey" => Base.encode64(author.pub)}],
      "relay_realms" => ["author"]
    }

    refute pub == author.pub
    manifest = Path.join(dir, "manifest.json")
    File.write!(manifest, Jason.encode!(%{"version" => 1, "instances" => [entry]}))

    :ok = Application.stop(:lattice_carrier_server)
    Application.put_env(:lattice_carrier_server, :manifest, manifest)
    if demo, do: Application.put_env(:lattice_carrier_server, :demo_admission, demo)
    {:ok, _} = Application.ensure_all_started(:lattice_carrier_server)
    assert %{} = Runtime.deployment()

    holder = Holder.via("space")
    :sys.replace_state(holder, &%{&1 | durability: Fault})
    on_exit(fn -> Fault.forget(log_dir) end)

    %{holder: holder, log_dir: log_dir, log_path: log_path, replica: replica, author: author}
  end

  defp put_env(key, value) do
    previous = {key, Application.fetch_env(:lattice_carrier_server, key)}
    on_exit(fn -> restore_env(previous) end)
    Application.put_env(:lattice_carrier_server, key, value)
  end

  defp restore_env({key, {:ok, value}}),
    do: Application.put_env(:lattice_carrier_server, key, value)

  defp restore_env({key, :error}), do: Application.delete_env(:lattice_carrier_server, key)
end
