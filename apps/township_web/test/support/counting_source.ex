defmodule TownshipWeb.CountingSource do
  @moduledoc false
  # Test source: counts load/1 calls and delegates to the real bundle source so the page renders.

  @behaviour TownshipWeb.InstrumentSource

  @key {__MODULE__, :counter}
  @mode_key {__MODULE__, :mode}

  def reset do
    counter = :counters.new(1, [])
    :persistent_term.put(@key, counter)
    counter
  end

  def count, do: :counters.get(:persistent_term.get(@key), 1)

  def clear do
    :persistent_term.erase(@key)
    :persistent_term.erase(@mode_key)
  end

  @doc "Make later loads return an unverified-bundle error instead of delegating."
  def fail_with(errors), do: :persistent_term.put(@mode_key, {:error, errors})

  def delegate, do: :persistent_term.erase(@mode_key)

  @impl true
  def load(opts) do
    :counters.add(:persistent_term.get(@key), 1, 1)

    case :persistent_term.get(@mode_key, :delegate) do
      {:error, errors} -> {:error, {:bundle_unverified, errors}}
      :delegate -> TownshipWeb.InstrumentSource.Bundle.load(opts)
    end
  end
end
