defmodule LatticeCarrierServer.ReadBudgetTest do
  use ExUnit.Case, async: true

  alias Lattice.Carrier.Telemetry
  alias Lattice.{Identity, Log, Op}
  alias LatticeCarrierServer.{Holder, WebSocket}

  @replica "replica:carrier-read-budget:test"
  @reads [%{type: "frontier"}, %{type: "pull", have: []}, %{type: "state"}]

  # Reports every call it receives, so a test can show that none was made.
  defmodule CountingHolder do
    @moduledoc false
    use GenServer

    def start_link(owner), do: GenServer.start_link(__MODULE__, owner)

    @impl GenServer
    def init(owner), do: {:ok, owner}

    @impl GenServer
    def handle_call(request, _from, owner) do
      send(owner, {:holder_called, request})
      {:reply, {:error, :read_only}, owner}
    end
  end

  test "a first read spends one of 4,096 tokens" do
    {reply, state} = handle(state(start_holder(2)), %{type: "frontier"})

    assert %{"type" => "frontier_result"} = reply
    assert state.read_token_units == 4_095_000
  end

  test "an exhausted socket refuses a Holder read without calling the Holder" do
    frozen = bucket(state(start_holder(2)), 2_000, 3_600_000)

    {first, state} = handle(frozen, %{type: "frontier"})
    {second, state} = handle(state, %{type: "pull", have: []})
    assert %{"type" => "frontier_result"} = first
    assert %{"type" => "ops"} = second
    assert state.read_token_units == 0
    assert state.read_refilled_at_ms == frozen.read_refilled_at_ms

    {:ok, counting} = CountingHolder.start_link(self())

    for message <- @reads, backlog <- [%{}, %{holder_backlog?: true}] do
      exhausted = state |> Map.put(:holder, counting) |> Map.merge(backlog)
      {reply, unchanged} = handle(exhausted, message)

      assert reply == %{"type" => "error", "reason" => "rate_limited"}
      assert unchanged == exhausted
    end

    refute_received {:holder_called, _request}
  end

  test "the bucket refills at 200 tokens a second" do
    emptied = bucket(state(start_holder(2)), 0, -1_000)
    {reply, state} = handle(emptied, %{type: "frontier"})

    assert %{"type" => "frontier_result"} = reply
    # The refill for exactly the time that passed, less the token this read took.
    elapsed_ms = state.read_refilled_at_ms - emptied.read_refilled_at_ms
    assert elapsed_ms >= 1_000
    assert state.read_token_units == elapsed_ms * 200 - 1_000
  end

  test "an idle connection never holds more than the burst" do
    idle = bucket(state(start_holder(2)), 4_096_000, -60_000)
    {reply, state} = handle(idle, %{type: "frontier"})

    assert %{"type" => "frontier_result"} = reply
    assert state.read_token_units == 4_095_000
    # The refill time moves up to now, so the same idle minute is not counted twice.
    assert state.read_refilled_at_ms >= idle.read_refilled_at_ms + 60_000
  end

  test "a read answered without the Holder keeps its reply and spends nothing" do
    exhausted = bucket(state(start_holder(2)), 0, 3_600_000)

    for {message, reason} <- [
          {%{type: "frontier", cursor: nil}, "malformed_cursor"},
          {%{type: "pull", have: [], cursor: nil}, "malformed_cursor"},
          {%{type: "pull"}, "read_only"},
          {%{type: "pull", have: "all"}, "read_only"}
        ] do
      {reply, unchanged} = handle(exhausted, message)

      assert reply == %{"type" => "error", "reason" => reason}
      assert unchanged == exhausted
    end
  end

  test "the read budget belongs to one connection and does not gate relay" do
    holder = start_holder(2)
    realm = "read-budget-relay-#{System.unique_integer([:positive])}"

    exhausted =
      holder
      |> state()
      |> bucket(0, 3_600_000)
      |> Map.merge(%{
        peer_realm: realm,
        relay_token_units: 120_000,
        relay_refilled_at_ms: System.monotonic_time(:millisecond)
      })

    {reply, _state} = handle(exhausted, %{type: "relay"})
    assert reply == %{"type" => "error", "reason" => "malformed"}

    {reply, _state} = handle(state(holder), %{type: "frontier"})
    assert %{"type" => "frontier_result"} = reply
  end

  test "a drain refused mid-way resends the same message and yields the unthrottled pages" do
    holder = start_holder(200)
    {unthrottled, 0} = drain(state(holder), %{type: "pull", have: []})
    assert length(unthrottled) > 2

    # Two tokens and no refill for a second, so the third page is refused at least once.
    throttled = bucket(state(holder), 2_000, 1_000)
    {pages, refusals} = drain(throttled, %{type: "pull", have: []})

    assert pages == unthrottled
    assert refusals >= 1
  end

  def handle_telemetry(event, measurements, metadata, {owner, realm}) do
    if metadata.peer_realm == realm, do: send(owner, {:telemetry, event, measurements, metadata})
  end

  test "a refused read is reported with the read scope" do
    realm = "read-budget-telemetry-#{System.unique_integer([:positive])}"
    handler_id = {__MODULE__, make_ref()}
    event = [:lattice, :carrier, :rate_limited]

    assert :ok =
             Telemetry.attach(handler_id, event, &__MODULE__.handle_telemetry/4, {self(), realm})

    on_exit(fn -> Telemetry.detach(handler_id) end)

    exhausted =
      start_holder(2) |> state() |> bucket(0, 3_600_000) |> Map.put(:peer_realm, realm)

    handle(exhausted, %{type: "state"})

    assert_receive {:telemetry, ^event, %{}, %{peer_realm: ^realm, side: :server, scope: :read}}
  end

  defp state(holder),
    do: %{authenticated?: true, holder: holder, peer_realm: "reader", trusted_peers: %{}}

  # A refill time in the future freezes the bucket until then.
  defp bucket(state, units, refilled_from_now_ms) do
    Map.merge(state, %{
      read_token_units: units,
      read_refilled_at_ms: System.monotonic_time(:millisecond) + refilled_from_now_ms
    })
  end

  defp handle(state, message) do
    assert {:reply, {:text, response}, state} =
             WebSocket.websocket_handle({:text, Jason.encode!(message)}, state)

    {Jason.decode!(response), state}
  end

  defp drain(state, initial, message \\ nil, pages \\ [], refusals \\ 0) do
    message = message || initial
    assert length(pages) < 20
    assert refusals < 1_000

    case handle(state, message) do
      {%{"reason" => "rate_limited"}, state} ->
        Process.sleep(10)
        drain(state, initial, message, pages, refusals + 1)

      {%{"next_cursor" => next} = page, state} ->
        drain(state, initial, Map.put(initial, :cursor, next), [page | pages], refusals)

      {%{"type" => "ops"} = page, _state} ->
        {Enum.reverse([page | pages]), refusals}
    end
  end

  defp start_holder(count) do
    author = Identity.from_seed("read-budget-author", "read-budget-author-probe")

    {log, _deps} =
      Enum.reduce(1..count, {Log.new(@replica), []}, fn index, {log, deps} ->
        body = {:post, "#{index}: #{String.duplicate("ordinary post text ", 24)}"}
        op = Op.new(author, @replica, deps, :command, body)
        {Log.append!(log, op), [op.id]}
      end)

    start_supervised!(
      Supervisor.child_spec(
        {Holder,
         name: {:global, {__MODULE__, make_ref()}},
         identity: Identity.from_seed("read-budget-server", "read-budget-server-probe"),
         source: {:log, log},
         relay_realms: []},
        id: make_ref()
      )
    )
  end
end
