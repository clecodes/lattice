# Actual public BEAM owner for fresh full-resolver requests. Frame transport is
# passed through untouched; only the public API's metadata names are translated.
Code.require_file("support/native_peer_output.exs", __DIR__)

Code.require_file("support/catalog_resolver_json.exs", __DIR__)

defmodule NativeCatalogResolverPeer.TestMarkers do
  @moduledoc false
  # Test support only: JSON transport cannot carry an unpaired surrogate to
  # Jason, so reserved ASCII markers become the invalid binaries a term-level
  # caller could hand the public owner. No production input uses them.
  # Only a case's input is rewritten; its name is echoed back unchanged.
  @markers [
    {"lattice-test-unpaired-surrogate-d800", <<0xED, 0xA0, 0x80>>},
    {"lattice-test-unpaired-surrogate-dc00", <<0xED, 0xB0, 0x80>>}
  ]

  def replace(value) when is_binary(value) do
    Enum.reduce(@markers, value, fn {marker, bytes}, acc ->
      :binary.replace(acc, marker, bytes, [:global])
    end)
  end

  def replace(value) when is_list(value), do: Enum.map(value, &replace/1)

  def replace(value) when is_map(value),
    do: Map.new(value, fn {key, item} -> {replace(key), replace(item)} end)

  def replace(value), do: value
end

input =
  IO.read(:stdio, :eof)
  |> Jason.decode!()

results =
  Enum.map(input["cases"], fn item ->
    %{
      name: item["name"],
      decision:
        item["input"]
        |> NativeCatalogResolverPeer.TestMarkers.replace()
        |> NativeCatalogResolverPeer.input()
        |> Treehouse.CatalogTrust.evaluate()
        |> NativeCatalogResolverPeer.output()
    }
  end)

Lattice.NativePeerOutput.puts(Jason.encode!(%{results: results}))
