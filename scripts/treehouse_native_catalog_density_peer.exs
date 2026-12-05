# Actual BEAM owner; large parsed pages never enter the measured native process.
Code.require_file("support/native_peer_output.exs", __DIR__)
Code.require_file("support/catalog_resolver_json.exs", __DIR__)

read_pinned = fn reference, limit ->
  path = Map.fetch!(reference, "path")
  size = Map.fetch!(reference, "bytes")
  true = is_integer(size) and size > 0 and size <= limit
  %{size: ^size, type: :regular} = File.stat!(path)
  bytes = File.open!(path, [:read, :binary], &IO.binread(&1, limit + 1))
  ^size = byte_size(bytes)
  digest = :crypto.hash(:sha256, bytes) |> Base.encode16(case: :lower)
  ^digest = Map.fetch!(reference, "sha256")
  bytes
end

reference = IO.read(:stdio, :eof) |> Jason.decode!()
manifest = read_pinned.(reference, 1024 * 1024) |> Jason.decode!()
1 = manifest["version"]
target = manifest["targetBytes"]
true = is_integer(target) and target >= 16 * 1024 and target <= 64 * 1024 * 1024
installed = read_pinned.(manifest["snapshot"], 32 * 1024 * 1024) |> Jason.decode!()
4 = length(manifest["cases"])

cases =
  for row <- manifest["cases"] do
    ^target = row["page"]["bytes"]
    incoming = read_pinned.(row["page"], 64 * 1024 * 1024) |> Jason.decode!()

    decision =
      %{"installed" => installed, "expected" => manifest["expected"], "incoming" => incoming}
      |> NativeCatalogResolverPeer.input()
      |> Treehouse.CatalogTrust.evaluate()
      |> NativeCatalogResolverPeer.output()

    %{"name" => row["name"], "decision" => decision}
  end

Lattice.NativePeerOutput.puts(Jason.encode!(%{manifestSha256: reference["sha256"], cases: cases}))
