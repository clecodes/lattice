defmodule TownshipWeb.InstrumentSource.Cache do
  @moduledoc """
  Holds the verified instrument payload so a page request does no bundle read and no signature check.

  The configured source is called once when the process starts, and again only on `refresh/0`.
  The result, success or error, is stored in `:persistent_term`; it is never written on a request
  path. The stored result is deliberately not erased when the process stops, so requests that
  arrive while a crashed cache restarts keep reading the last verified result instead of each
  re-verifying the bundle; `init/1` replaces it with a fresh load.

  Every load-and-store, at start or from `refresh/0`, runs under one node-local lock. A load that
  began earlier therefore stores before a later one begins, so a slow refresh cannot overwrite the
  result of a restart or of a newer refresh. `refresh/0` runs in the caller and does not depend on
  this process being alive.
  """

  use GenServer

  @key {__MODULE__, :result}

  @doc false
  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "The stored result, or `:unavailable` when none has ever been stored."
  @spec fetch() :: {:ok, term()} | {:error, term()} | :unavailable
  def fetch, do: :persistent_term.get(@key, :unavailable)

  @doc false
  # Test hook: forget the stored result so the never-started fallback can be exercised.
  def clear, do: :persistent_term.erase(@key)

  @doc "Reload from the configured source and replace the stored result."
  @spec refresh() :: {:ok, term()} | {:error, term()}
  def refresh, do: load_and_store()

  @impl true
  def init(_opts) do
    load_and_store()
    {:ok, %{}}
  end

  defp load_and_store do
    :global.trans(
      {@key, self()},
      fn ->
        result = load()
        store(result)
        result
      end,
      [node()]
    )
  end

  defp store(result), do: :persistent_term.put(@key, result)

  defp load do
    TownshipWeb.InstrumentSource.load_uncached([])
  rescue
    exception -> {:error, {:bundle_unverified, [Exception.message(exception)]}}
  end
end
