defmodule LatticeCarrierServer.DurabilityTest do
  @moduledoc """
  Persist-before-acknowledge durability contract (plan 158).

  A path-backed relay may be acknowledged only after the full sequence:
  write temp file -> fsync file -> atomic rename -> fsync containing
  directory. These tests drive the sequence through an injectable durability
  implementation, interrupt it before and after the rename and before the
  directory sync, and require a relay-enabled path holder to rehearse the
  sequence at startup so an incapable platform refuses instead of serving.
  """

  use ExUnit.Case, async: false

  alias Lattice.{Identity, Log, Op}
  alias LatticeCarrierServer.{Durability, Holder}

  @replica "replica:carrier-durability:test"

  @effective_uid {Durability, :effective_uid}

  defmodule InjectedDurability do
    @moduledoc """
    Test durability implementation keyed by the log's directory.

    Records each call to the registered listener pid and fails at the armed
    stage. Arming happens after holder startup, so the startup rehearsal can
    also be exercised independently by arming before start.
    """

    def listen(dir), do: :persistent_term.put({__MODULE__, :listener, dir}, self())

    def arm_failure(dir, stage), do: :persistent_term.put({__MODULE__, :fail, dir}, stage)

    def disarm(dir) do
      :persistent_term.erase({__MODULE__, :fail, dir})
      :persistent_term.erase({__MODULE__, :listener, dir})
    end

    def sync_file(path) do
      dir = Path.dirname(path)
      record(dir, {:sync_file, path})

      case armed(dir) do
        :sync_file -> {:error, :injected_sync_file}
        :slow_sync_file -> Process.sleep(250)
        _other -> :ok
      end
    end

    def rename(temp_path, path) do
      dir = Path.dirname(path)
      record(dir, {:rename, temp_path, path})

      case armed(dir) do
        :rename -> {:error, :injected_rename}
        _other -> File.rename(temp_path, path)
      end
    end

    def sync_directory(dir) do
      record(dir, {:sync_directory, dir})

      case armed(dir) do
        :sync_directory -> {:error, :injected_directory_sync}
        _other -> :ok
      end
    end

    defp record(dir, event) do
      case :persistent_term.get({__MODULE__, :listener, dir}, nil) do
        nil -> :ok
        pid -> send(pid, {:durability, event})
      end
    end

    defp armed(dir), do: :persistent_term.get({__MODULE__, :fail, dir}, nil)
  end

  defmodule SizingDurability do
    @moduledoc false

    def listen(dir), do: :persistent_term.put({__MODULE__, :listener, dir}, self())
    def stop_listening(dir), do: :persistent_term.erase({__MODULE__, :listener, dir})

    def sync_file(path) do
      send(
        :persistent_term.get({__MODULE__, :listener, Path.dirname(path)}),
        {:synced_size, File.stat!(path).size}
      )

      :ok
    end

    def rename(temp_path, target_path) do
      send(
        :persistent_term.get({__MODULE__, :listener, Path.dirname(target_path)}),
        {:renamed, temp_path, target_path}
      )

      File.rename(temp_path, target_path)
    end

    def sync_directory(_path), do: :ok
  end

  @tag :tmp_dir
  test "a relay acknowledgement follows file sync, rename, then directory sync", %{
    tmp_dir: tmp_dir
  } do
    %{holder: holder, path: path, relay_identity: relay_identity, relayed: relayed} =
      durable_holder(tmp_dir)

    InjectedDurability.listen(tmp_dir)

    assert {:ok, %{accepted: [relayed_id]}} =
             Holder.relay(holder, relay_identity.realm_id, relayed)

    assert relayed_id == relayed.id

    assert_received {:durability, {:sync_file, temp_path}}
    assert String.starts_with?(temp_path, path <> ".tmp.")
    assert_received {:durability, {:rename, ^temp_path, ^path}}
    dir = tmp_dir
    assert_received {:durability, {:sync_directory, ^dir}}
    refute_received {:durability, _event}
  end

  @tag :tmp_dir
  test "secure target allocation is exclusive and private", %{tmp_dir: tmp_dir} do
    path = Path.join(tmp_dir, "matter.log")

    assert {:ok, temp_path} = Durability.secure_temp(path)
    assert String.starts_with?(temp_path, path <> ".tmp.")
    assert {:ok, %File.Stat{type: :regular, mode: mode}} = File.lstat(temp_path)
    assert Bitwise.band(mode, 0o077) == 0

    File.rm!(temp_path)
  end

  @tag :tmp_dir
  test "finite target-lock acquisition refuses contention instead of hanging boot", %{
    tmp_dir: tmp_dir
  } do
    path = Path.join(tmp_dir, "matter.log")
    parent = self()

    lock_holder =
      Task.async(fn ->
        Durability.with_target_lock(path, fn ->
          send(parent, :target_lock_held)

          receive do
            :release_target_lock -> :ok
          end
        end)
      end)

    assert_receive :target_lock_held

    assert {:error, {Durability, :target_lock_aborted}} =
             Durability.with_target_lock(path, fn -> :unexpected end, retries: 0)

    send(lock_holder.pid, :release_target_lock)
    assert :ok = Task.await(lock_holder)
  end

  @tag :tmp_dir
  test "target lock preserves a function result shaped like an aborted tuple", %{tmp_dir: tmp_dir} do
    path = Path.join(tmp_dir, "matter.log")

    assert :aborted = Durability.with_target_lock(path, fn -> :aborted end)

    assert {:aborted, :function_result} =
             Durability.with_target_lock(path, fn -> {:aborted, :function_result} end)
  end

  @tag :tmp_dir
  test "isolated target rehearsal mirrors full-size replacement without touching the live log", %{
    tmp_dir: tmp_dir
  } do
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.dump(path)
    File.touch!(path, 1)
    before = File.stat!(path, time: :posix)
    before_bytes = File.read!(path)
    SizingDurability.listen(tmp_dir)
    on_exit(fn -> SizingDurability.stop_listening(tmp_dir) end)

    assert :ok = Durability.rehearse_target_isolated(SizingDurability, path)

    assert_received {:synced_size, size}
    assert size == byte_size(before_bytes)
    assert_received {:renamed, temp_path, target_path}
    assert String.starts_with?(temp_path, path <> ".tmp.")
    assert String.starts_with?(target_path, path <> ".tmp.")
    refute temp_path == target_path
    refute target_path == path

    after_rehearsal = File.stat!(path, time: :posix)

    assert {after_rehearsal.major_device, after_rehearsal.minor_device, after_rehearsal.inode} ==
             {before.major_device, before.minor_device, before.inode}

    assert after_rehearsal.mtime == before.mtime
    assert File.read!(path) == before_bytes
    assert Path.wildcard("#{path}.tmp.*") == []
  end

  @tag :tmp_dir
  test "a stalled durable relay is refused within a bounded time and the holder survives", %{
    tmp_dir: tmp_dir
  } do
    previous_timeout =
      Application.get_env(:lattice_carrier_server, :persistence_timeout_ms, :missing)

    on_exit(fn ->
      case previous_timeout do
        :missing -> Application.delete_env(:lattice_carrier_server, :persistence_timeout_ms)
        value -> Application.put_env(:lattice_carrier_server, :persistence_timeout_ms, value)
      end
    end)

    %{holder: holder, relay_identity: relay_identity, relayed: relayed} =
      durable_holder(tmp_dir)

    Application.put_env(:lattice_carrier_server, :persistence_timeout_ms, 25)
    InjectedDurability.arm_failure(tmp_dir, :slow_sync_file)
    cleanup_timeout_ms = 250
    call_slack_ms = 750

    started_at = System.monotonic_time(:millisecond)

    assert {:error, {:persistence_failed, :persistence_timeout}} =
             Holder.relay(holder, relay_identity.realm_id, relayed)

    assert System.monotonic_time(:millisecond) - started_at <
             25 + cleanup_timeout_ms + call_slack_ms

    assert Process.alive?(holder)
  end

  @tag :tmp_dir
  test "an interruption before the rename refuses the ack and leaves the log unchanged", %{
    tmp_dir: tmp_dir
  } do
    %{
      holder: holder,
      path: path,
      base: base,
      relay_identity: relay_identity,
      relayed: relayed
    } = durable_holder(tmp_dir)

    for stage <- [:sync_file, :rename] do
      InjectedDurability.arm_failure(tmp_dir, stage)

      assert {:error, {:persistence_failed, reason}} =
               Holder.relay(holder, relay_identity.realm_id, relayed)

      assert reason in [:injected_sync_file, :injected_rename]
      assert Holder.op_ids(holder) == [base.id]
      assert {:ok, persisted} = Log.restore(path)
      assert persisted |> Log.op_ids() |> Enum.sort() == [base.id]
      assert Path.wildcard("#{path}.tmp.*") == []
    end
  end

  @tag :tmp_dir
  test "an interruption after the rename but before the directory sync refuses the ack", %{
    tmp_dir: tmp_dir
  } do
    %{
      holder: holder,
      path: path,
      base: base,
      relay_identity: relay_identity,
      relayed: relayed
    } = durable_holder(tmp_dir)

    assert {:ok, _baseline} = Holder.subscribe(holder, self())
    InjectedDurability.arm_failure(tmp_dir, :sync_directory)

    assert {:error, {:persistence_failed, :injected_directory_sync}} =
             Holder.relay(holder, relay_identity.realm_id, relayed)

    # No acknowledgement, no availability hint, no in-memory state advance.
    assert Holder.op_ids(holder) == [base.id]
    refute_receive {:lattice_carrier_ops_available, ^holder, _availability}, 50

    # The rename already landed, so the durable file may hold the op: that is
    # at-least-once persistence without an ack — a redelivery of the same
    # content-addressed op is idempotent.
    assert {:ok, persisted} = Log.restore(path)
    assert relayed.id in Log.op_ids(persisted)
  end

  @tag :tmp_dir
  test "a relay-enabled path holder rehearses the durability sequence at startup", %{
    tmp_dir: tmp_dir
  } do
    server_identity = Identity.from_seed("town-node", "carrier-durability-rehearsal")
    relay_identity = Identity.from_seed("resident", "carrier-durability-rehearsal-client")
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.dump(path)

    InjectedDurability.arm_failure(tmp_dir, :sync_directory)
    on_exit(fn -> InjectedDurability.disarm(tmp_dir) end)
    previous_flag = Process.flag(:trap_exit, true)

    try do
      assert {:error, {:durability_unsupported, :injected_directory_sync}} =
               Holder.start_link(
                 name: {:global, {__MODULE__, make_ref()}},
                 identity: server_identity,
                 source: {:path, path},
                 relay_realms: [relay_identity.realm_id],
                 durability: InjectedDurability
               )
    after
      Process.flag(:trap_exit, previous_flag)
    end

    # No rehearsal residue may remain in the durable directory.
    assert tmp_dir |> File.ls!() |> Enum.sort() == ["matter.log"]
  end

  @tag :tmp_dir
  test "startup rehearsal exercises replacement of the configured log", %{tmp_dir: tmp_dir} do
    server_identity = Identity.from_seed("town-node", "carrier-target-rehearsal")
    relay_identity = Identity.from_seed("resident", "carrier-target-rehearsal-client")
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.dump(path)

    InjectedDurability.listen(tmp_dir)
    InjectedDurability.arm_failure(tmp_dir, :rename)
    on_exit(fn -> InjectedDurability.disarm(tmp_dir) end)
    previous_flag = Process.flag(:trap_exit, true)

    try do
      assert {:error, {:durability_unsupported, :injected_rename}} =
               Holder.start_link(
                 name: {:global, {__MODULE__, make_ref()}},
                 identity: server_identity,
                 source: {:path, path},
                 relay_realms: [relay_identity.realm_id],
                 durability: InjectedDurability
               )
    after
      Process.flag(:trap_exit, previous_flag)
    end

    assert_received {:durability, {:rename, _temp_path, ^path}}
  end

  @tag :tmp_dir
  test "atomic relay persistence preserves restrictive log permissions", %{tmp_dir: tmp_dir} do
    %{holder: holder, path: path, relay_identity: relay_identity, relayed: relayed} =
      durable_holder(tmp_dir)

    File.chmod!(path, 0o600)
    assert {:ok, _report} = Holder.relay(holder, relay_identity.realm_id, relayed)
    assert {:ok, %File.Stat{mode: mode}} = File.stat(path)
    assert Bitwise.band(mode, 0o777) == 0o600
  end

  @tag :tmp_dir
  test "a target rehearsal serializes with relay persistence", %{tmp_dir: tmp_dir} do
    %{holder: holder, path: path, relay_identity: relay_identity, relayed: relayed} =
      durable_holder(tmp_dir)

    parent = self()

    rehearsal =
      Task.async(fn ->
        Durability.with_target_lock(path, fn ->
          send(parent, :rehearsal_locked)

          receive do
            :release_rehearsal -> :ok
          end
        end)
      end)

    assert_receive :rehearsal_locked

    relay =
      Task.async(fn ->
        Holder.relay(holder, relay_identity.realm_id, relayed)
      end)

    refute Task.yield(relay, 50)
    send(rehearsal.pid, :release_rehearsal)
    assert :ok = Task.await(rehearsal)
    assert {:ok, _report} = Task.await(relay)
    assert {:ok, persisted} = Log.restore(path)
    assert relayed.id in Log.op_ids(persisted)
  end

  @tag :tmp_dir
  test "a directory open to others keeps the mktemp path", %{tmp_dir: tmp_dir} do
    File.chmod!(tmp_dir, 0o755)
    path = Path.join(tmp_dir, "matter.log")
    # Otherwise the missing `id` would raise the same error as a missing `mktemp`.
    warm_effective_uid(tmp_dir)

    without_path(fn ->
      assert {:error, {:secure_temp_unavailable, :enoent}} = Durability.secure_temp(path)
    end)

    assert File.ls!(tmp_dir) == []
    assert {:ok, temp_path} = Durability.secure_temp(path)
    assert Bitwise.band(File.lstat!(temp_path).mode, 0o777) == 0o600
  end

  # A VM without a UTF-8 file name encoding lists a non-ASCII name re-encoded.
  @tag :tmp_dir
  test "a latin1 file name VM still removes a non-ASCII log's temp files", %{tmp_dir: tmp_dir} do
    path = Path.join(tmp_dir, "\u00e9.log")
    orphan = path <> ".tmp.x"
    File.write!(path, "live")
    File.write!(orphan, "orphan")
    paths = Enum.flat_map(:code.get_path(), &[~c"-pa", &1])
    {:ok, peer, _node} = :peer.start_link(%{connection: :standard_io, args: [~c"+fnl" | paths]})

    try do
      assert :peer.call(peer, :file, :native_name_encoding, []) == :latin1
      assert :ok = :peer.call(peer, Durability, :cleanup_orphaned_temps, [path])
    after
      :peer.stop(peer)
    end

    refute File.exists?(orphan)
    assert File.read!(path) == "live"
  end

  # Only Linux file systems accept a name that is not UTF-8.
  # The parent directory shape is a regression guard: `File.ls/1` took the raw
  # directory path too. Only the log name shape fails without the raw listing.
  if match?({:unix, :linux}, :os.type()) do
    for {shape, directory, base} <- [
          {"log name", "plain", <<"m", 0xFF, ".log">>},
          {"parent directory", <<"d", 0xFF>>, "matter.log"}
        ],
        mode <- [0o700, 0o755] do
      @tag :tmp_dir
      test "a #{shape} that is not UTF-8 is cleaned, mode #{mode}", %{
        tmp_dir: tmp_dir
      } do
        directory = Path.join(tmp_dir, unquote(directory))
        File.mkdir!(directory)
        # ExUnit's own tmp_dir removal skips raw names.
        on_exit(fn -> remove_raw_directory(directory) end)
        File.chmod!(directory, unquote(mode))
        path = Path.join(directory, unquote(base))
        File.write!(path, "live")

        orphan = path <> ".tmp.x"
        File.write!(orphan, "orphan")
        assert :ok = Durability.cleanup_orphaned_temps(path)
        assert {:error, :enoent} = File.lstat(orphan)
        assert File.read!(path) == "live"

        # A parent others can read uses the system `mktemp`, which may refuse a
        # raw name; then the write is refused too.
        if unquote(mode) == 0o700 do
          assert {:ok, temp_path} = Durability.secure_temp(path)
          assert String.starts_with?(temp_path, path <> ".tmp.")
          assert :ok = Durability.cleanup_orphaned_temps(path)
          assert {:error, :enoent} = File.lstat(temp_path)
          assert :ok = Durability.rehearse_target(Durability.Posix, path)
        end
      end
    end

    defp remove_raw_directory(directory) do
      with {:ok, entries} <- :file.list_dir_all(directory) do
        Enum.each(entries, &File.rm(Path.join(directory, IO.chardata_to_string(&1))))
        File.rmdir(directory)
      end
    end
  end

  @tag :tmp_dir
  test "a group or world writable directory is refused", %{tmp_dir: tmp_dir} do
    File.chmod!(tmp_dir, 0o770)

    assert {:error, :insecure_target_directory} =
             Durability.secure_temp(Path.join(tmp_dir, "matter.log"))

    assert File.ls!(tmp_dir) == []
  end

  @tag :tmp_dir
  test "a directory owned by another user is refused before anything is created", %{
    tmp_dir: tmp_dir
  } do
    File.chmod!(tmp_dir, 0o700)
    %File.Stat{uid: owner} = File.stat!(tmp_dir)
    on_exit(fn -> :persistent_term.erase(@effective_uid) end)
    :persistent_term.put(@effective_uid, owner + 1)

    # With no PATH, reaching `mktemp` would report a different error.
    without_path(fn ->
      assert {:error, :insecure_target_directory} =
               Durability.secure_temp(Path.join(tmp_dir, "matter.log"))
    end)

    assert File.ls!(tmp_dir) == []
  end

  if match?({:unix, :linux}, :os.type()) do
    @tag :tmp_dir
    test "nothing is created while the effective user is unknown", %{tmp_dir: tmp_dir} do
      File.chmod!(tmp_dir, 0o700)
      :persistent_term.erase(@effective_uid)

      without_path(fn ->
        assert {:error, {:secure_temp_unavailable, :enoent}} =
                 Durability.secure_temp(Path.join(tmp_dir, "matter.log"))
      end)

      assert File.ls!(tmp_dir) == []
    end

    @tag :tmp_dir
    test "a long log name still gets a temp file", %{tmp_dir: tmp_dir} do
      File.chmod!(tmp_dir, 0o700)
      path = Path.join(tmp_dir, String.duplicate("m", 240))

      assert {:ok, _temp_path} = Durability.secure_temp(path)
    end

    # With no PATH any subprocess fails, so success proves none was started.
    @tag :tmp_dir
    test "a private directory persists a relay without any subprocess", %{tmp_dir: tmp_dir} do
      File.chmod!(tmp_dir, 0o700)
      # `id -u` runs once per VM, not once per relay.
      warm_effective_uid(tmp_dir)

      without_path(fn ->
        %{holder: holder, path: path, relay_identity: relay_identity, relayed: relayed} =
          durable_holder(tmp_dir, Durability.Posix)

        assert {:ok, temp_path} = Durability.secure_temp(path)
        assert Bitwise.band(File.lstat!(temp_path).mode, 0o777) == 0o600
        File.rm!(temp_path)

        assert {:ok, %{accepted: [id]}} =
                 Holder.relay(holder, relay_identity.realm_id, relayed)

        assert {:ok, persisted} = Log.restore(path)
        assert id in Log.op_ids(persisted)
        assert File.ls!(tmp_dir) == ["matter.log"]
      end)
    end

    @tag :tmp_dir
    test "a directory that cannot be opened or synced is an error", %{tmp_dir: tmp_dir} do
      assert :ok = Durability.Posix.sync_directory(tmp_dir)

      assert {:error, {:directory_sync_failed, :enoent}} =
               Durability.Posix.sync_directory(Path.join(tmp_dir, "missing"))

      # procfs opens but refuses fsync, so this is the sync error itself.
      assert {:error, {:directory_sync_failed, :einval}} =
               Durability.Posix.sync_directory("/proc/self")
    end
  end

  defp warm_effective_uid(tmp_dir) do
    {:ok, temp_path} = Durability.secure_temp(Path.join(tmp_dir, "warm.log"))
    File.rm!(temp_path)
  end

  defp without_path(fun) do
    previous = System.get_env("PATH")
    System.put_env("PATH", "")

    try do
      fun.()
    after
      System.put_env("PATH", previous)
    end
  end

  defp durable_holder(tmp_dir, durability \\ InjectedDurability) do
    server_identity = Identity.from_seed("town-node", "carrier-durability-server")
    relay_identity = Identity.from_seed("resident", "carrier-durability-client")
    author = Identity.from_seed("author", "carrier-durability-author")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    relayed = Op.new(relay_identity, @replica, [base.id], :command, {:post, "relayed"})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    on_exit(fn -> InjectedDurability.disarm(tmp_dir) end)

    holder =
      start_supervised!(
        {Holder,
         name: {:global, {__MODULE__, make_ref()}},
         identity: server_identity,
         source: {:path, path},
         relay_realms: [relay_identity.realm_id],
         durability: durability}
      )

    %{
      holder: holder,
      path: path,
      base: base,
      relay_identity: relay_identity,
      relayed: relayed
    }
  end
end
