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
