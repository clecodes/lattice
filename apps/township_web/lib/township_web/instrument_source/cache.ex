defmodule TownshipWeb.InstrumentSource.Cache do
  @moduledoc """
  Holds the verified instrument payload so a page request does no bundle read and no signature check.

  The configured source is called once when the process starts, and again only on `refresh/0`.
  The result, success or error, is stored in `:persistent_term`; it is never written on a request
  path.
  """

  use GenServer

  @key {__MODULE__, :result}

  @doc false
  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "The stored result, or `:unavailable` when the cache process is not running."
  @spec fetch() :: {:ok, term()} | {:error, term()} | :unavailable
  def fetch do
    if Process.whereis(__MODULE__) do
      :persistent_term.get(@key, :unavailable)
    else
      :unavailable
    end
  end

  @doc "Reload from the configured source and replace the stored result."
  @spec refresh() :: {:ok, term()} | {:error, term()}
  def refresh do
    if Process.whereis(__MODULE__) do
      GenServer.call(__MODULE__, :refresh, :infinity)
    else
      load()
    end
  end

  @impl true
  def init(_opts) do
    store(load())
    {:ok, %{}}
  end

  @impl true
  def handle_call(:refresh, _from, state) do
    result = load()
    store(result)
    {:reply, result, state}
  end

  @impl true
  def terminate(_reason, _state) do
    :persistent_term.erase(@key)
    :ok
  end

  defp store(result), do: :persistent_term.put(@key, result)

  defp load do
    TownshipWeb.InstrumentSource.load_uncached([])
  rescue
    exception -> {:error, {:bundle_unverified, [Exception.message(exception)]}}
  end
end
