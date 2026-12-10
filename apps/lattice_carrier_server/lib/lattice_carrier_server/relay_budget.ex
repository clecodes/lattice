defmodule LatticeCarrierServer.RelayBudget do
  @moduledoc """
  Relay token bucket per (instance, realm), shared by every connection of that
  realm so a reconnect never restores a spent budget.

  Rows live in a public ETS table owned by `RelayBudget.Owner`. A take reads the
  row, computes the refill and swaps the exact old row with `:ets.select_replace/2`,
  so concurrent sockets never grant more than the burst. A lost swap is retried
  until the take succeeds or finds no token.
  """

  @table __MODULE__
  @burst 120
  @unit 1_000
  @capacity @burst * @unit
  @refill_units_per_ms 12
  @idle_ms 10_000
  # Only a successful take writes the row, so every lost swap means another
  # take was granted: lost races are bounded by the grants. The backstop only
  # fails closed if that reasoning is ever broken.
  @max_attempts 10_000

  @doc false
  @spec table() :: atom()
  def table, do: @table

  @spec take(term(), String.t()) :: :ok | {:error, :rate_limited}
  def take(instance, realm), do: take(instance, realm, now())

  @doc false
  @spec take(term(), term(), integer()) :: :ok | {:error, :rate_limited}
  def take(instance, realm, now_ms) do
    attempt(:erlang.term_to_binary({instance, realm}), now_ms, @max_attempts)
  rescue
    ArgumentError -> {:error, :rate_limited}
  end

  defp attempt(_key, _now, 0), do: {:error, :rate_limited}

  defp attempt(key, now_ms, attempts) do
    case :ets.lookup(@table, key) do
      [] ->
        if :ets.insert_new(@table, {key, @capacity - @unit, now_ms}),
          do: :ok,
          else: attempt(key, now_ms, attempts - 1)

      [{^key, units, refilled_at} = old] ->
        elapsed = max(now_ms - refilled_at, 0)
        available = min(@capacity, units + elapsed * @refill_units_per_ms)

        if available >= @unit do
          new = {key, available - @unit, max(now_ms, refilled_at)}
          swap(old, new, key, now_ms, attempts)
        else
          # A refused take writes nothing: the row keeps its clock, so the
          # refill stays computed from the last grant.
          {:error, :rate_limited}
        end
    end
  end

  defp swap(old, new, key, now_ms, attempts) do
    case :ets.select_replace(@table, [{old, [], [{:const, new}]}]) do
      1 -> :ok
      _lost -> attempt(key, now_ms, attempts - 1)
    end
  end

  @doc "Delete rows idle for 10 seconds; they have refilled to full."
  @spec sweep(integer()) :: non_neg_integer()
  def sweep(now_ms \\ now()) do
    :ets.select_delete(@table, [{{:_, :_, :"$1"}, [{:<, :"$1", now_ms - @idle_ms}], [true]}])
  rescue
    ArgumentError -> 0
  end

  @doc false
  @spec reset() :: :ok
  def reset do
    :ets.delete_all_objects(@table)
    :ok
  rescue
    ArgumentError -> :ok
  end

  @doc false
  @spec now() :: integer()
  def now, do: System.monotonic_time(:millisecond)

  defmodule Owner do
    @moduledoc false
    use GenServer

    @sweep_ms 60_000

    def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

    @impl GenServer
    def init(nil) do
      :ets.new(LatticeCarrierServer.RelayBudget.table(), [
        :named_table,
        :public,
        :set,
        read_concurrency: true,
        write_concurrency: true
      ])

      Process.send_after(self(), :sweep, @sweep_ms)
      {:ok, nil}
    end

    @impl GenServer
    def handle_info(:sweep, state) do
      LatticeCarrierServer.RelayBudget.sweep()
      Process.send_after(self(), :sweep, @sweep_ms)
      {:noreply, state}
    end

    def handle_info(_other, state), do: {:noreply, state}
  end
end
