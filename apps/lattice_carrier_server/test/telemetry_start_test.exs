defmodule LatticeCarrierServer.TelemetryStartTest do
  @moduledoc """
  Row 747: a running telemetry application is not asked to start on each event.
  """
  use ExUnit.Case, async: false

  alias Lattice.Carrier.Telemetry

  @event [:lattice_carrier_server, :telemetry_start_test]

  # A module function, so telemetry does not warn about a local handler.
  def handle(event, _measurements, _metadata, test), do: send(test, {:event, event})

  test "events after the first ask nothing of the application controller" do
    id = {__MODULE__, make_ref()}
    :ok = Telemetry.attach(id, @event, &__MODULE__.handle/4, self())
    on_exit(fn -> Telemetry.detach(id) end)

    collector = spawn_link(fn -> collect([]) end)
    :erlang.trace_pattern({Application, :ensure_all_started, :_}, true, [:local])
    :erlang.trace(self(), true, [:call, {:tracer, collector}])

    try do
      for _ <- 1..2, do: :ok = Telemetry.execute(@event, %{}, %{})
      for _ <- 1..2, do: assert_received({:event, @event})
      assert traced(collector) == []

      # The trace does see a call, so the empty list above means none was made.
      {:ok, _} = Application.ensure_all_started(:telemetry)
      refute traced(collector) == []
    after
      :erlang.trace(self(), false, [:call])
      :erlang.trace_pattern({Application, :ensure_all_started, :_}, false, [:local])
    end
  end

  # A peer, so killing the handler table loses no handlers of this VM.
  test "an event during a handler table restart asks nothing either" do
    paths = Enum.flat_map(:code.get_path(), &[~c"-pa", &1])
    {:ok, peer, _node} = :peer.start_link(%{connection: :standard_io, args: paths})
    call = &:peer.call(peer, &1, &2, &3)
    counted = {Application, :ensure_all_started, 1}

    try do
      {:ok, _} = call.(Application, :ensure_all_started, [:telemetry])
      :ok = call.(:sys, :suspend, [:telemetry_sup])
      table = call.(Process, :whereis, [:telemetry_handler_table])
      true = call.(Process, :exit, [table, :kill])
      assert gone?(call, 100)

      {:module, Application} = call.(:code, :ensure_loaded, [Application])
      1 = call.(:erlang, :trace_pattern, [counted, true, [:call_count]])

      for _ <- 1..2, do: :ok = call.(Telemetry, :execute, [@event, %{}, %{}])
      assert call.(:erlang, :trace_info, [counted, :call_count]) == {:call_count, 0}
    after
      :peer.stop(peer)
    end
  end

  defp gone?(_call, 0), do: false

  defp gone?(call, tries) do
    call.(Process, :whereis, [:telemetry_handler_table]) == nil or
      (Process.sleep(10) == :ok and gone?(call, tries - 1))
  end

  defp traced(collector) do
    ref = :erlang.trace_delivered(self())

    receive do
      {:trace_delivered, _, ^ref} -> :ok
    end

    send(collector, {:take, self()})

    receive do
      {:traced, calls} -> calls
    end
  end

  defp collect(calls) do
    receive do
      {:trace, _, :call, call} ->
        collect([call | calls])

      {:take, from} ->
        send(from, {:traced, calls})
        collect([])
    end
  end
end
