defmodule Treehouse.NativePreviewOracleTest do
  use ExUnit.Case, async: true

  Code.require_file(Path.expand("../../../../scripts/treehouse_verify_preview.exs", __DIR__))

  alias Lattice.Carrier.Wire
  alias Lattice.{Log, Sim}

  test "a participant under a revoked genesis grant has no current posting authority" do
    sim = Sim.new(Treehouse.Thread, "replica:preview-oracle", ["root", "p"])
    {sim, genesis} = Sim.create_replica(sim, "root")
    {sim, _grant} = Sim.grant(sim, "root", "p", ops: [:post])
    {:genesis, root_delegation, _} = genesis.body

    # The empty expectation makes a passed authority check end at the parity comparison.
    assert_raise RuntimeError, ~r/preview parity mismatch/, fn ->
      Treehouse.NativePreviewOracle.verify!(artifact(sim))
    end

    {sim, _} = Sim.revoke(sim, "root", root_delegation.id)

    assert_raise MatchError, fn ->
      Treehouse.NativePreviewOracle.verify!(artifact(sim))
    end
  end

  defp artifact(sim) do
    log = Sim.log(sim, "root")
    frames = Enum.map(Log.topo_ops(log), &Wire.encode_op/1)

    JSON.decode!(
      JSON.encode!(%{
        "version" => 1,
        "product" => "treehouse",
        "readiness" => "recovery_not_ready",
        "publicKey" => Base.encode64(Sim.identity(sim, "p").pub),
        "profiles" => [
          %{
            "product" => "Treehouse.Thread",
            "replica" => Sim.replica(sim),
            "frames" => frames,
            "expect" => %{}
          }
        ]
      })
    )
  end
end
