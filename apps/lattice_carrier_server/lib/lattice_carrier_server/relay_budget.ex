defmodule LatticeCarrierServer.RelayBudget do
  @moduledoc """
  Relay token bucket per (instance, realm), shared by every connection of that
  realm so a reconnect never restores a spent budget. `take_from/4` runs the
  same bucket with other sizes, which row 703 uses for the reads of one peer.

  Rows live in a public ETS table owned by `RelayBudget.Owner`. A take reads the
  row, computes the refill and swaps the exact old row with `:ets.select_replace/2`,
  so concurrent sockets never grant more than the burst. A lost swap is retried
  until the take succeeds or finds no token.
  """

  @table __MODULE__
  @burst 120
  @refill_per_second 12
  @unit 1_000
  # A row is kept at least this long after its last take.
  @idle_ms 10_000
  @never_refills_ms 1_000_000_000_000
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
    take_from({instance, realm}, @burst, @refill_per_second, now_ms)
  end

  @doc """
  Take one token from the bucket of `key`, which holds `burst` tokens and is
  refilled at `per_second`.
  """
  @spec take_from(term(), non_neg_integer(), non_neg_integer(), integer()) ::
          :ok | {:error, :rate_limited}
  def take_from(key, burst, per_second, now_ms \\ now())

  def take_from(_key, 0, _per_second, _now_ms), do: {:error, :rate_limited}

  def take_from(key, burst, per_second, now_ms) do
    # A token is 1,000 units, so the units refilled per millisecond are the
    # tokens per second.
    bucket = {burst * @unit, per_second, idle_ms(burst, per_second)}
    attempt(:erlang.term_to_binary(key), bucket, now_ms, @max_attempts)
  rescue
    ArgumentError -> {:error, :rate_limited}
  end

  # A row may be deleted only once it would have refilled to full.
  defp idle_ms(_burst, 0), do: @never_refills_ms

  defp idle_ms(burst, per_second),
    do: max(@idle_ms, div(burst * @unit + per_second - 1, per_second))

  defp attempt(_key, _bucket, _now, 0), do: {:error, :rate_limited}

  defp attempt(key, {capacity, rate, idle} = bucket, now_ms, attempts) do
    case :ets.lookup(@table, key) do
      [] ->
        if :ets.insert_new(@table, {key, capacity - @unit, now_ms, idle}),
          do: :ok,
          else: attempt(key, bucket, now_ms, attempts - 1)

      [{^key, units, refilled_at, _idle} = old] ->
        elapsed = max(now_ms - refilled_at, 0)
        available = min(capacity, units + elapsed * rate)

        if available >= @unit do
          new = {key, available - @unit, max(now_ms, refilled_at), idle}
          swap(old, new, bucket, now_ms, attempts)
        else
          # A refused take writes nothing: the row keeps its clock, so the
          # refill stays computed from the last grant.
          {:error, :rate_limited}
        end
    end
  end

  defp swap(old, {key, _units, _at, _idle} = new, bucket, now_ms, attempts) do
    case :ets.select_replace(@table, [{old, [], [{:const, new}]}]) do
      1 -> :ok
      _lost -> attempt(key, bucket, now_ms, attempts - 1)
    end
  end

  @doc "Delete rows idle long enough to have refilled to full (at least 10 seconds)."
  @spec sweep(integer()) :: non_neg_integer()
  def sweep(now_ms \\ now()) do
    spec = [{{:_, :_, :"$1", :"$2"}, [{:<, {:+, :"$1", :"$2"}, now_ms}], [true]}]
    :ets.select_delete(@table, spec)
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
