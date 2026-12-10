defmodule LatticeCarrierServer.DemoSlotSmokeScriptTest do
  @moduledoc """
  Row 623: `scripts/demo_slot_smoke.exs` run as a person runs it, in a separate
  BEAM OS process, against `scripts/demo_relay_node.exs --slots-dir` spawned in
  another. Demo scaffolding only; every key is disposable. The smoke judges its
  own post with `Lattice.Authority.analyze/2` over the pulled log.
  """

  use ExUnit.Case, async: false

  alias LatticeCarrierServer.DemoSlotFixture, as: Slots

  @moduletag :tmp_dir
  @moduletag timeout: 240_000

  @smoke_script Path.expand("../../../scripts/demo_slot_smoke.exs", __DIR__)

  setup do
    {:ok, _inets} = Application.ensure_all_started(:inets)
    :ok
  end

  test "the smoke prints DEMO_SLOT_SMOKE_OK against a spawned demo node with slots", %{
    tmp_dir: dir
  } do
    eco = Slots.ecosystem(dir)

    server =
      Slots.spawn_node(
        [
          Slots.demo_script(),
          eco.manifest_path,
          "--admit-instances",
          "treehouse_space,treehouse_thread",
          "--admit-port",
          "0",
          "--slots-dir",
          Path.join(dir, "slots"),
          "--slot-base-port",
          "0"
        ],
        [:admit, :slots]
      )

    {output, status} =
      Slots.run_script(@smoke_script, [
        "--dir",
        dir,
        "--claim-url",
        "http://127.0.0.1:#{server.admit_port}/demo/slots/claim"
      ])

    assert status == 0, output

    lines = output |> String.split("\n") |> Enum.filter(&(&1 =~ ~r/^[A-Z_]+( |$)/))

    assert [
             "CLAIMED space 01",
             "CLAIMED thread 02",
             "JOINED",
             "POSTED accepted " <> _id,
             "VERDICT honored",
             "FOUNDER unauthenticated",
             "DEMO_SLOT_SMOKE_OK"
           ] = lines

    Slots.stop(server)
  end

  test "refuses a non-loopback --claim-url", %{tmp_dir: dir} do
    {output, status} =
      Slots.run_script(@smoke_script, [
        "--dir",
        dir,
        "--claim-url",
        "http://lattice-demo-wss.fly.dev/demo/slots/claim"
      ])

    assert status == 64, output
    assert output =~ "DEMO_SLOT_SMOKE_REFUSED --claim-url must be a loopback http:// URL"
    refute output =~ "CLAIMED"
  end

  test "refuses a non-loopback --routes-origin", %{tmp_dir: dir} do
    {output, status} =
      Slots.run_script(@smoke_script, [
        "--dir",
        dir,
        "--routes-origin",
        "https://lattice-demo-wss.fly.dev"
      ])

    assert status == 64, output
    assert output =~ "DEMO_SLOT_SMOKE_REFUSED --routes-origin must be a loopback http:// URL"
    refute output =~ "CLAIMED"
  end
end
