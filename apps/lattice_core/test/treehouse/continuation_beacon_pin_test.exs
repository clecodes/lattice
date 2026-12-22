defmodule Treehouse.ContinuationBeaconPinTest do
  use ExUnit.Case, async: true

  alias Lattice.{Authority, Log, Op, Sim}
  alias Lattice.Carrier.Wire
  alias Treehouse.{ContinuationBeaconPinVectors, Space}

  @survivors ~w(holder nominee w1 w2 w3)

  test "the parity vector file is byte-identical to a fresh regeneration" do
    path = Path.expand("../../../../" <> ContinuationBeaconPinVectors.relative_path(), __DIR__)
    assert File.read!(path) == ContinuationBeaconPinVectors.encoded()
  end

  test "one root-signed genesis pin carries both policies with the same witnesses and threshold" do
    {_sim, ops} = ContinuationBeaconPinVectors.combined()

    assert {:genesis, delegation, policies} = ops[:pin].body
    assert Enum.empty?(delegation.ops) and Enum.empty?(delegation.roles) and not delegation.live
    assert ops[:pin].author == ops[:genesis].author

    assert Map.keys(policies) |> Enum.sort() == [:__beacon__, :__continuation__]
    assert policies.__beacon__.witnesses == policies.__continuation__.witnesses
    assert policies.__beacon__.threshold == policies.__continuation__.threshold
    assert policies.__beacon__.max_epoch_step == 1
  end

  test "after the starter is gone the witnesses advance the beacon and the nominee continues" do
    {sim, ops} = ContinuationBeaconPinVectors.combined()
    refute Map.has_key?(sim.realms, "starter")
    nominee = Sim.identity(sim, "nominee").pub

    for realm <- @survivors do
      assert false == Sim.quarantined(sim, realm, ops[:witnessed_beacon].id)
      assert false == Sim.quarantined(sim, realm, ops[:continuation].id)
      assert {true, :not_holder} == Sim.quarantined(sim, realm, ops[:stale_holder_command].id)
      assert false == Sim.quarantined(sim, realm, ops[:nominee_command].id)

      assert Authority.holder_epoch(Space, Sim.log(sim, realm), :admin) ==
               %{holder: nominee, op_id: ops[:continuation].id}

      assert Sim.state(sim, realm).threads == [
               %{"replica" => "thread:first", "title" => "First"}
             ]
    end
  end

  test "with __continuation__ only, a post-loss witnessed beacon is refused" do
    {sim, ops} = ContinuationBeaconPinVectors.continuation_only()
    refute Map.has_key?(sim.realms, "starter")
    assert {:genesis, _delegation, policies} = ops[:pin].body
    assert Map.keys(policies) == [:__continuation__]

    for realm <- @survivors do
      assert {true, :unauthorized_beacon} ==
               Sim.quarantined(sim, realm, ops[:witnessed_beacon].id)

      assert Authority.holder_epoch(Space, Sim.log(sim, realm), :admin).op_id ==
               ops[:transfer].id
    end
  end

  test "the committed frames, as TypeScript reproduces them, are judged the same from the wire" do
    vector =
      Path.expand("../../../../" <> ContinuationBeaconPinVectors.relative_path(), __DIR__)
      |> File.read!()
      |> Jason.decode!()

    expected = %{
      "combined" => %{"stale_holder_command" => :not_holder},
      "continuation_only" => %{"witnessed_beacon" => :unauthorized_beacon}
    }

    for {name, refusals} <- expected do
      entries = vector["histories"][name]["ops"]
      ids = Map.new(entries, &{&1["label"], &1["id"]})
      assert {:ok, ops} = Wire.decode_ops(Enum.map(entries, & &1["frame"]))
      assert Enum.all?(ops, &Op.valid?/1)

      log =
        Enum.reduce(ops, Log.new(vector["replica"]), fn op, log ->
          assert {:ok, log} = Log.accept(log, op)
          log
        end)

      assert Authority.analyze(Space, log).reasons ==
               Map.new(refusals, fn {label, reason} -> {ids[label], reason} end)
    end
  end
end
