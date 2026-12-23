defmodule TownshipWeb.InstrumentSource do
  @moduledoc """
  Boundary for loading integrity-checked data into the Township instrument.
  """

  @type payload :: %{
          read_model: Township.ReadModel.t(),
          causal_replay: map(),
          provenance: map()
        }
  @type load_error :: {:bundle_unverified, [String.t()]}

  @callback load(keyword()) :: {:ok, payload()} | {:error, load_error()}

  @doc """
  Load the configured instrument source.

  With no options, returns the result verified once at application start
  (`TownshipWeb.InstrumentSource.Cache`), or loads directly only when no result has ever been stored. Any
  explicit option (`source:`, `bundle_dir:`) bypasses the cache and loads directly.
  """
  @spec load(keyword()) :: {:ok, payload()} | {:error, load_error()}
  def load(opts \\ [])

  def load([]) do
    case TownshipWeb.InstrumentSource.Cache.fetch() do
      :unavailable -> load_uncached([])
      result -> result
    end
  end

  def load(opts), do: load_uncached(opts)

  @doc "Reload the cached result from the configured source. Not for request paths."
  @spec refresh() :: {:ok, payload()} | {:error, load_error()}
  def refresh, do: TownshipWeb.InstrumentSource.Cache.refresh()

  @doc false
  @spec load_uncached(keyword()) :: {:ok, payload()} | {:error, load_error()}
  def load_uncached(opts) do
    {source, opts} =
      Keyword.pop_lazy(opts, :source, fn ->
        Application.fetch_env!(:township_web, :instrument_source)
      end)

    opts =
      Keyword.put_new_lazy(opts, :bundle_dir, fn ->
        Application.fetch_env!(:township_web, :bundle_dir)
      end)

    source.load(opts)
  end
end
