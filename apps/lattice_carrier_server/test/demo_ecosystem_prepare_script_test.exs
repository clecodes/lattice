defmodule LatticeCarrierServer.DemoEcosystemPrepareScriptTest do
  @moduledoc """
  Row 763: `scripts/demo_ecosystem_prepare.exs` run as a person runs it, in a separate BEAM OS
  process, into disposable directories. Demo scaffolding only. Assertions compare public keys and
  booleans; a seed value never appears in an assertion or a message.
  """

  use ExUnit.Case, async: false

  alias Lattice.{Authority, Log, Op}
  alias Lattice.Authority.Delegation
  alias LatticeCarrierServer.DemoSlotFixture, as: Slots

  @moduletag :tmp_dir
  @moduletag timeout: 240_000

  @prepare Path.expand("../../../scripts/demo_ecosystem_prepare.exs", __DIR__)

  @logs [
    {"treehouse_space", Treehouse.Space},
    {"treehouse_thread", Treehouse.Thread},
    {"township_matter", Township.Matter},
    {"toolshed_shed", Toolshed.Shed},
    {"toolshed_tool", Toolshed.Tool}
  ]

  setup do
    for {_, mod} <- @logs, do: Code.ensure_loaded!(mod)
    :ok
  end

  test "two fresh prepares give different server keys and different genesis authors", %{
    tmp_dir: dir
  } do
    a = prepare!(Path.join(dir, "a"))
    b = prepare!(Path.join(dir, "b"))

    assert peer_pubkeys(a) != [] and length(peer_pubkeys(a)) == 5
    assert Enum.all?(Enum.zip(peer_pubkeys(a), peer_pubkeys(b)), fn {x, y} -> x != y end)
    assert Enum.all?(Enum.zip(roots(a), roots(b)), fn {x, y} -> x != y end)
  end

  test "no published seed is the root of any replica", %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "export"), ["--export-demo-seeds"])
    roots = roots(fixture)
    published = Path.wildcard(Path.join([fixture, "public_seeds", "*.json"]))

    assert published != []
    assert Enum.all?(roots, &is_binary/1)

    leaked? =
      Enum.any?(published, fn file ->
        seed =
          file
          |> File.read!()
          |> Jason.decode!()
          |> Map.fetch!("seedHex")
          |> Base.decode16!(case: :mixed)

        {pub, _priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
        pub in roots
      end)

    refute leaked?
  end

  test "the endpoint summary holds no filesystem path", %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "paths"))
    summary = fixture |> Path.join("demo-endpoints.json") |> File.read!() |> Jason.decode!()

    refute Enum.any?(keys_and_strings(summary), fn
             {:key, k} -> k in ["manifest_path", "seed_file"]
             {:string, s} -> String.starts_with?(s, "/") or String.contains?(s, fixture)
           end)
  end

  test "a genesis self-issued by a disposable key is quarantined on all five logs", %{
    tmp_dir: dir
  } do
    fixture = prepare!(Path.join(dir, "unbound"))

    honored =
      for {name, mod} <- @logs, intruder_honored?(fixture, name, mod), do: name

    assert honored == [], "intruder genesis was honored on #{inspect(honored)}"
  end

  # --- helpers ------------------------------------------------------------------------------

  defp prepare!(dir, extra \\ []) do
    {output, status} =
      Slots.run_script(@prepare, ["--dir", dir, "--base-port", "#{free_port()}"] ++ extra)

    assert status == 0, output
    dir
  end

  defp intruder_honored?(fixture, name, mod) do
    {:ok, log} = Log.restore(Path.join([fixture, "logs", "#{name}.log"]))
    intruder = Slots.disposable()
    cap = Delegation.genesis(intruder, log.replica, ops: [:post], roles: [])
    op = Op.new(intruder, log.replica, [], :authority, {:genesis, cap, %{}})
    forged = Log.append!(log, op)

    before = Authority.analyze(mod, log)
    after_ = Authority.analyze(mod, forged)

    op.id not in after_.quarantine or Authority.root(forged) != Authority.root(log) or
      after_.holders != before.holders
  end

  defp peer_pubkeys(dir) do
    dir
    |> Path.join("demo-endpoints.json")
    |> File.read!()
    |> Jason.decode!()
    |> Map.fetch!("endpoints")
    |> Enum.map(& &1["peer_pubkey"])
  end

  defp roots(dir) do
    for {name, _} <- @logs do
      {:ok, log} = Log.restore(Path.join([dir, "logs", "#{name}.log"]))
      Authority.root(log)
    end
  end

  defp keys_and_strings(map) when is_map(map),
    do: Enum.flat_map(map, fn {k, v} -> [{:key, k} | keys_and_strings(v)] end)

  defp keys_and_strings(list) when is_list(list), do: Enum.flat_map(list, &keys_and_strings/1)
  defp keys_and_strings(s) when is_binary(s), do: [{:string, s}]
  defp keys_and_strings(_), do: []

  defp free_port do
    {:ok, socket} = :gen_tcp.listen(0, [:binary, active: false, reuseaddr: true])
    {:ok, {_ip, port}} = :inet.sockname(socket)
    :ok = :gen_tcp.close(socket)
    port
  end
end
