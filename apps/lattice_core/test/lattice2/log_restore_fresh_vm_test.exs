defmodule Lattice2.LogRestoreFreshVmTest do
  use ExUnit.Case, async: true

  alias Lattice.Authority
  alias Lattice.Authority.Delegation
  alias Lattice.{Identity, Log, Op}

  @tag :tmp_dir
  test "a term-valid dump with the wrong shape is a corrupt_dump error, not a raise", %{
    tmp_dir: tmp_dir
  } do
    path = Path.join(tmp_dir, "shape.log")

    File.write!(
      path,
      :erlang.term_to_binary({:lattice_log_dump_v1, %Log{ops: :not_a_map}})
    )

    assert Log.restore(path) == {:error, :corrupt_dump}
  end

  test "only a malformed dump becomes corrupt_dump; an invalid path argument still raises" do
    assert_raise UnicodeConversionError, fn -> Log.restore([<<255>>]) end
  end

  @tag :tmp_dir
  test "a dump whose ops are an enumerable but not a plain map is a corrupt_dump error", %{
    tmp_dir: tmp_dir
  } do
    path = Path.join(tmp_dir, "ops_shape.log")

    for ops <- [[], MapSet.new(), [{"op:id", :not_an_op}]] do
      log = %Log{replica: "replica:test", ops: ops, referenced: MapSet.new(), quarantine: []}
      File.write!(path, :erlang.term_to_binary({:lattice_log_dump_v1, log}))

      assert Log.restore(path) == {:error, :corrupt_dump}, "ops: #{inspect(ops)}"
    end
  end

  @tag :tmp_dir
  test "a dump whose quarantine or references have the wrong shape is a corrupt_dump error", %{
    tmp_dir: tmp_dir
  } do
    path = Path.join(tmp_dir, "fields_shape.log")

    for log <- [
          %{Log.new("replica:test") | quarantine: :invalid_log},
          %{Log.new("replica:test") | quarantine: [nil | :bad]},
          %{Log.new("replica:test") | referenced: [:not_a_set]}
        ] do
      File.write!(path, :erlang.term_to_binary({:lattice_log_dump_v1, log}))

      assert Log.restore(path) == {:error, :corrupt_dump}, "log: #{inspect(log)}"
    end
  end

  @tag :tmp_dir
  test "a well-shaped dump holding a value that is not an op is a corrupt_dump error", %{
    tmp_dir: tmp_dir
  } do
    path = Path.join(tmp_dir, "op_shape.log")
    log = %{Log.new("replica:test") | ops: %{"op:id" => :not_an_op}}
    File.write!(path, :erlang.term_to_binary({:lattice_log_dump_v1, log}))

    assert Log.restore(path) == {:error, :corrupt_dump}
  end

  # `Log.restore/1` decodes dumps with `:safe`, which refuses atoms the running
  # VM has not interned. A freshly booted server VM loads modules lazily, so the
  # decoder module itself must keep the dump format's policy vocabulary alive:
  # a witnessed-recovery dump must restore in a bare VM that loaded nothing but
  # Lattice.Log and its struct dependencies.
  test "a witnessed-policy dump restores in a fresh bare VM" do
    clerk = Identity.from_seed("clerk", "log-restore-fresh-vm:clerk")
    successor = Identity.from_seed("resident", "log-restore-fresh-vm:resident")
    witness_a = :crypto.hash(:sha256, "log-restore-fresh-vm:witness-a")
    witness_b = :crypto.hash(:sha256, "log-restore-fresh-vm:witness-b")
    replica = Authority.bind_replica("matter:log-restore-fresh-vm", clerk.pub)

    delegation =
      Delegation.genesis(clerk, replica, ops: [:close_matter], roles: [:clerk], live: true)

    policies = %{
      clerk: %{
        successor: successor.pub,
        recovery: %{
          mode: :witnessed,
          version: 1,
          witnesses: [witness_a, witness_b],
          threshold: 2
        }
      }
    }

    genesis = Op.new(clerk, replica, [], :authority, {:genesis, delegation, policies})
    log = Log.append!(Log.new(replica), genesis)

    path =
      Path.join(
        System.tmp_dir!(),
        "log-restore-fresh-vm-#{System.unique_integer([:positive])}.log"
      )

    on_exit(fn -> File.rm(path) end)
    assert :ok = Log.dump(log, path)

    core_ebin = Application.app_dir(:lattice_core, "ebin")

    script = """
    # The host owns its app-level vocabulary (roles, command names), exactly as
    # the stable carrier server does by loading its configured state reporter;
    # the substrate succession/policy vocabulary must come from Lattice.Log.
    _host_vocabulary = [:clerk, :close_matter]

    case Lattice.Log.restore(#{inspect(path)}) do
      {:ok, restored} ->
        1 = map_size(restored.ops)
        IO.puts("FRESH_VM_RESTORE_OK")

      other ->
        IO.puts("FRESH_VM_RESTORE_FAILED " <> inspect(other))
    end
    """

    {output, exit_status} =
      System.cmd(elixir_bin(), ["-pa", core_ebin, "-e", script], stderr_to_stdout: true)

    assert exit_status == 0, "bare VM exited #{exit_status}: #{output}"

    assert String.contains?(output, "FRESH_VM_RESTORE_OK"),
           "witnessed-policy dump must restore in a fresh VM: #{output}"
  end

  defp elixir_bin do
    direct = Path.expand("~/.asdf/installs/elixir/1.19.5-otp-28/bin/elixir")
    if File.exists?(direct), do: direct, else: "elixir"
  end
end
