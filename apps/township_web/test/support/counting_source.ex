defmodule TownshipWeb.CountingSource do
  @moduledoc false
  # Test source: counts load/1 calls and delegates to the real bundle source so the page renders.

  @behaviour TownshipWeb.InstrumentSource

  @key {__MODULE__, :counter}

  def reset do
    counter = :counters.new(1, [])
    :persistent_term.put(@key, counter)
    counter
  end

  def count, do: :counters.get(:persistent_term.get(@key), 1)

  def clear, do: :persistent_term.erase(@key)

  @impl true
  def load(opts) do
    :counters.add(:persistent_term.get(@key), 1, 1)
    TownshipWeb.InstrumentSource.Bundle.load(opts)
  end
end
