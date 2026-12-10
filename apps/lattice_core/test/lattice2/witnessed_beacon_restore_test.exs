defmodule Lattice2.WitnessedBeaconRestoreTest do
  use ExUnit.Case, async: true

  alias Lattice.Carrier.WireVocabulary
  alias Lattice.{Log, Op, Sim}
  alias Township.Matter

  test "witnessed beacon vocabulary restores in a fresh VM without loading the beacon module" do
    sim = Sim.new(Matter, "matter:beacon-restore", ["clerk", "w0", "w1"], seed: "beacon:restore")

    {sim, _} =
      Sim.create_replica(sim, "clerk",
        policies: %{
          __beacon__: %{
            mode: :witnessed,
            version: 1,
            witnesses: ["w0", "w1"],
            threshold: 2,
            max_epoch_step: 10
          }
        }
      )

    {sim, _} = Sim.beacon(sim, "w0", 4, witnesses: ["w0", "w1"])
    log = Sim.log(sim, "w0")

    path =
      Path.join(System.tmp_dir!(), "beacon-restore-#{System.unique_integer([:positive])}.log")

    on_exit(fn -> File.rm(path) end)
    assert :ok = Log.dump(log, path)

    script = """
    # Log owns the beacon vocabulary. The host names its application vocabulary here, as hosts
    # did before a restore also loaded the closed carrier list (the next test covers that).
    _host_vocabulary = [:clerk, :admit, :post, :set_summary, :set_title, :close_matter,
      :reopen_matter, :remove_member, :link_election]
    case Lattice.Log.restore(#{inspect(path)}) do
      {:ok, restored} ->
        2 = map_size(restored.ops)
        IO.puts("BEACON_RESTORE_OK")
      other -> IO.puts(inspect(other))
    end
    """

    {output, status} = run_fresh_vm(script)

    assert status == 0, output
    assert output =~ "BEACON_RESTORE_OK", output
  end

  test "a log naming every atom the wire decoder admits restores in a fresh VM" do
    sim = Sim.new(Matter, "matter:vocabulary-restore", ["clerk"], seed: "vocabulary:restore")
    {sim, _} = Sim.create_replica(sim, "clerk")
    log = Sim.log(sim, "clerk")

    # A relay delivers structurally, so it stores an op whose body names any listed atom, and
    # some listed names appear in no module's code. The child VM loads nothing but what
    # `Log.restore/1` loads for itself.
    op =
      Op.new(
        Sim.identity(sim, "clerk"),
        log.replica,
        Log.frontier(log),
        :command,
        {:post, WireVocabulary.atoms()}
      )

    path =
      Path.join(System.tmp_dir!(), "vocabulary-restore-#{System.unique_integer([:positive])}.log")

    on_exit(fn -> File.rm(path) end)
    assert :ok = log |> Log.append!(op) |> Log.dump(path)

    script = """
    case Lattice.Log.restore(#{inspect(path)}) do
      {:ok, restored} ->
        #{map_size(log.ops) + 1} = map_size(restored.ops)
        IO.puts("VOCABULARY_RESTORE_OK")
      other -> IO.puts(inspect(other))
    end
    """

    {output, status} = run_fresh_vm(script)

    assert status == 0, output
    assert output =~ "VOCABULARY_RESTORE_OK", output
  end

  defp run_fresh_vm(script) do
    shim = Path.expand("~/.asdf/shims/elixir")

    elixir =
      if File.exists?(shim),
        do: shim,
        else:
          System.find_executable("elixir") ||
            raise("Elixir executable unavailable for restore probe")

    # Match the running test VM's OTP and Elixir, independently of PATH shadows.
    child_path =
      Enum.join(
        [
          Path.join(to_string(:code.root_dir()), "bin"),
          Path.expand("../../bin", Application.app_dir(:elixir)),
          System.get_env("PATH", "")
        ],
        ":"
      )

    System.cmd(elixir, ["-pa", Application.app_dir(:lattice_core, "ebin"), "-e", script],
      stderr_to_stdout: true,
      env: [{"PATH", child_path}]
    )
  end
end
