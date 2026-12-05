defmodule Treehouse.CatalogStickyFallbackTest do
  use ExUnit.Case, async: false
  alias Treehouse.CatalogTrust
  Code.require_file("../../../../scripts/support/catalog_resolver_json.exs", __DIR__)
  @client Path.expand("../../../../clients/lattice-client", __DIR__)

  # Row 614: a blocked fallback is issued only when its checkpoint replays
  # original-only; otherwise the candidate refusal is returned.
  @tag timeout: 300_000
  test "row 614 sticky-fallback decisions equal the TypeScript owner in both delivery orders" do
    {json, status} =
      System.cmd("node", ["--import", "tsx", "test/support/catalog_sticky_fallback_peer.ts"],
        cd: @client,
        stderr_to_stdout: true
      )

    assert status == 0, json
    cases = Jason.decode!(json)["cases"]
    assert length(cases) == 18
    refute Enum.any?(cases, &(&1["expectedReason"] == "trust_recovery_required"))

    errors =
      for item <- cases, reduce: [] do
        errors ->
          input = NativeCatalogResolverPeer.input(item["input"])
          before = :erlang.term_to_binary(input)
          actual = input |> CatalogTrust.evaluate() |> NativeCatalogResolverPeer.output()
          assert :erlang.term_to_binary(input) == before
          assert actual["kind"] == item["expectedKind"], item["name"]
          assert actual["reason"] == item["expectedReason"], item["name"]

          if actual == item["decision"],
            do: errors,
            else: [{item["name"], Map.take(actual, ["kind", "reason", "detail"])} | errors]
      end

    assert errors == [], "Complete public decisions differ: #{inspect(Enum.reverse(errors))}"
  end
end
