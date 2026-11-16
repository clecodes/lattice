# CI/source verification only. Every run authors a fresh, exact-size corpus and
# compares both public owners. No saved verdict can substitute for execution.
Code.require_file("support/catalog_resolver_json.exs", __DIR__)

defmodule TreehouseCatalogDensityGate do
  @repo Path.expand("..", __DIR__)
  @maximum 64 * 1024 * 1024
  @names ~w(array-unblocked array-frozen object-unblocked object-frozen)

  def run do
    {revision, dirty} = source_state()
    if dirty, do: raise("density source gate requires a clean checkout")

    directory =
      System.get_env("CATALOG_DENSITY_EVIDENCE_DIR") ||
        Path.join(
          System.tmp_dir!(),
          "catalog-density-" <> Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
        )

    directory = Path.expand(directory)
    File.mkdir!(directory)
    IO.puts("Density evidence: #{directory}")
    request = Path.join(directory, "request.json")
    File.write!(request, Jason.encode!(%{directory: directory}))

    {output, status} =
      System.cmd(
        "node",
        ["--import", "tsx", "test/support/native_catalog_density_peer.ts", request],
        cd: Path.join(@repo, "clients/lattice-client"),
        stderr_to_stdout: true
      )

    File.write!(Path.join(directory, "producer.log"), output)
    manifest_bytes = read_bounded(Path.join(directory, "manifest.json"), 1024 * 1024)
    manifest = Jason.decode!(manifest_bytes)
    1 = manifest["version"]
    @maximum = manifest["targetBytes"]
    @names = Enum.map(manifest["cases"], & &1["name"])
    %{"trustRevision" => 0, "historyGeneration" => 0} = manifest["expected"]
    snapshot_path = Path.join(directory, "snapshot.json")
    ^snapshot_path = manifest["snapshot"]["path"]
    installed = manifest["snapshot"] |> read_pinned(32 * 1024 * 1024) |> Jason.decode!()

    # Even a producer that reports a semantic mismatch must be compared with
    # the second owner before reporting failure; retain every control result.
    results =
      for {row, index} <- Enum.with_index(manifest["cases"]) do
        page_path = Path.join(directory, row["name"] <> ".json")
        ^page_path = row["page"]["path"]
        @maximum = row["page"]["bytes"]
        true = row["frozen"] == (rem(index, 2) == 1)
        true = row["shape"] == if(index < 2, do: "array", else: "object")
        incoming = row["page"] |> read_pinned(@maximum) |> Jason.decode!()
        [values] = incoming["cutoffProofs"]

        if row["shape"] == "array" do
          true =
            is_list(values) and length(values) == row["entries"] and row["entries"] > 16_777_216

          true = Enum.all?(values, &(&1 == 0))
        else
          true =
            is_map(values) and map_size(values) == row["entries"] and row["entries"] > 1_000_000

          true = Enum.all?(values, fn {_key, value} -> value == 0 end)
        end

        beam =
          %{"installed" => installed, "expected" => manifest["expected"], "incoming" => incoming}
          |> NativeCatalogResolverPeer.input()
          |> Treehouse.CatalogTrust.evaluate()
          |> NativeCatalogResolverPeer.output()

        %{"name" => row["name"], "page" => row["page"], "ts" => row["decision"], "beam" => beam}
      end

    File.write!(Path.join(directory, "decisions.json"), Jason.encode!(results))
    failures = Enum.reject(results, &(&1["ts"] == &1["beam"] and expected?(&1)))
    {end_revision, dirty} = source_state()

    result = %{
      revision: revision,
      endRevision: end_revision,
      dirty: dirty,
      producerStatus: status,
      manifestSha256: Base.encode16(:crypto.hash(:sha256, manifest_bytes), case: :lower),
      cases: length(results),
      failures: Enum.map(failures, & &1["name"])
    }

    File.write!(Path.join(directory, "result.json"), Jason.encode!(result))

    if status != 0 or failures != [] or dirty or revision != end_revision,
      do: raise("density source gate failed: #{inspect(result)}; evidence: #{directory}")

    IO.puts("PASS: four exact 64 MiB source decisions agree; evidence: #{directory}")
  end

  defp source_state do
    {revision, 0} = System.cmd("git", ["rev-parse", "HEAD"], cd: @repo)
    {dirty, 0} = System.cmd("git", ["status", "--porcelain"], cd: @repo)
    {String.trim(revision), dirty != ""}
  end

  defp expected?(row) do
    d = row["beam"]

    if String.ends_with?(row["name"], "-frozen"),
      do:
        d["kind"] == "retain_blocked" and d["reason"] == "authority_changed" and d["routes"] == [],
      else: d["kind"] == "reject" and d["reason"] == "malformed_catalog"
  end

  defp read_pinned(reference, limit) do
    true =
      is_integer(reference["bytes"]) and reference["bytes"] > 0 and reference["bytes"] <= limit

    bytes = read_bounded(reference["path"], limit)
    true = byte_size(bytes) == reference["bytes"]
    true = Base.encode16(:crypto.hash(:sha256, bytes), case: :lower) == reference["sha256"]
    bytes
  end

  defp read_bounded(path, limit) do
    %{size: size, type: :regular} = File.stat!(path)
    true = size > 0 and size <= limit
    bytes = File.open!(path, [:read, :binary], &IO.binread(&1, limit + 1))
    true = byte_size(bytes) == size
    bytes
  end
end

TreehouseCatalogDensityGate.run()
