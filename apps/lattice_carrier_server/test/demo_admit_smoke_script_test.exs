defmodule LatticeCarrierServer.DemoAdmitSmokeScriptTest do
  @moduledoc """
  Row 621/630: the argument guards of `scripts/demo_admit_smoke.exs`, spawned in a
  separate BEAM OS process exactly as `demo_relay_node_test.exs` spawns its script.
  Demo scaffolding only.

  Every case exits 64 before any network I/O: the smoke only ever reaches loopback
  URLs, and a hosted fixture (one whose Treehouse routes are not loopback) is smoked
  read-only through a loopback proxy origin.
  """

  use ExUnit.Case, async: true

  @moduletag :tmp_dir
  @moduletag timeout: 120_000

  @smoke_script Path.expand("../../../scripts/demo_admit_smoke.exs", __DIR__)

  test "refuses a non-loopback --admit-url", %{tmp_dir: dir} do
    write_endpoints!(dir, :loopback)

    {output, status} =
      run_smoke([
        "--dir",
        dir,
        "--admit-url",
        "http://lattice-demo-wss.fly.dev/demo/admit",
        "--no-post"
      ])

    assert status == 64, output
    assert output =~ "DEMO_ADMIT_SMOKE_REFUSED --admit-url must be a loopback http:// URL"
    refute output =~ "ADMITTED"
  end

  test "refuses a non-loopback --routes-origin", %{tmp_dir: dir} do
    write_endpoints!(dir, :hosted)

    {output, status} =
      run_smoke([
        "--dir",
        dir,
        "--routes-origin",
        "https://lattice-demo-wss.fly.dev",
        "--no-post"
      ])

    assert status == 64, output
    assert output =~ "DEMO_ADMIT_SMOKE_REFUSED --routes-origin must be a loopback http:// URL"
    refute output =~ "ADMITTED"
  end

  test "refuses to post against a hosted fixture", %{tmp_dir: dir} do
    write_endpoints!(dir, :hosted)

    {output, status} =
      run_smoke([
        "--dir",
        dir,
        "--admit-url",
        "http://127.0.0.1:1/demo/admit",
        "--routes-origin",
        "http://127.0.0.1:1"
      ])

    assert status == 64, output
    assert output =~ "a hosted fixture is smoked read-only"
    refute output =~ "ADMITTED"
  end

  test "requires --routes-origin for a hosted fixture", %{tmp_dir: dir} do
    write_endpoints!(dir, :hosted)

    {output, status} =
      run_smoke(["--dir", dir, "--admit-url", "http://127.0.0.1:1/demo/admit", "--no-post"])

    assert status == 64, output
    assert output =~ "a hosted fixture needs --routes-origin"
    refute output =~ "ADMITTED"
  end

  # A fake demo-endpoints.json in the shape scripts/demo_ecosystem_prepare.exs writes.
  defp write_endpoints!(dir, kind) do
    pubkey = Base.encode64(:binary.copy(<<7>>, 32))

    endpoints =
      for {name, port} <- [{"treehouse_space", 4201}, {"treehouse_thread", 4202}] do
        ws_url =
          case kind do
            :loopback -> "ws://127.0.0.1:#{port}/carrier"
            :hosted -> "wss://lattice-demo-wss.fly.dev/ws/#{name}"
          end

        %{
          "name" => name,
          "ws_url" => ws_url,
          "replica" => "replica:treehouse:#{name}:fake",
          "peer_realm" => "service:#{name}",
          "peer_pubkey" => pubkey
        }
      end

    File.write!(Path.join(dir, "demo-endpoints.json"), Jason.encode!(%{"endpoints" => endpoints}))
  end

  defp run_smoke(args) do
    System.cmd(elixir_bin(), code_path_args() ++ [@smoke_script | args],
      cd: repo_root(),
      stderr_to_stdout: true
    )
  end

  defp code_path_args do
    :code.get_path()
    |> Enum.map(&List.to_string/1)
    |> Enum.filter(&String.contains?(&1, "_build"))
    |> Enum.flat_map(&["-pa", &1])
  end

  defp elixir_bin do
    shim = Path.expand("~/.asdf/shims/elixir")

    cond do
      File.exists?(shim) -> shim
      path = System.find_executable("elixir") -> path
      true -> flunk("no elixir executable available to spawn the smoke script")
    end
  end

  defp repo_root, do: Path.expand("../../..", __DIR__)
end
