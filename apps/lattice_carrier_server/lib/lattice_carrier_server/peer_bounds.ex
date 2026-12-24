defmodule LatticeCarrierServer.PeerBounds do
  @moduledoc """
  Row 703: authenticated connections and Holder reads bounded across sockets.

  The peer of a demo session is its `"demo-key-"` realm, so its admission
  record, across instances. Any other realm is counted per instance, realm and
  `LatticeCarrierServer.Source`: a manifest realm's seed may be published, so a
  realm-wide bound would let one visitor lock out everyone using it.

    * 32 authenticated connections per peer; probe sessions are single-use and
      exempt. With `:source_header` configured, also 64 per source across
      instances (without it every visitor behind a proxy is one source).
    * A read budget per peer of 16,384, refilled at 800 a second, checked after
      the socket's own.

  Both bounds are off unless `:lattice_carrier_server` has `:source_header` or
  `:peer_limits` set, so a relay that asks for neither behaves as before. The
  demo entrypoint sets `:source_header`. `:peer_limits` may only lower a default.

  A connection is counted in a duplicate-key `Registry`: its process registers,
  counts, and unregisters if it is over, so it never over-admits, and a process
  that exits frees its places. If the registry itself restarts its counts are
  gone, so each holder monitors it and must end on `lost?/2`.
  """

  alias LatticeCarrierServer.RelayBudget

  @registry __MODULE__.Registry
  @defaults %{
    connections: 32,
    source_connections: 64,
    read_burst: 16_384,
    read_per_second: 800
  }

  @type peer :: term()
  @typedoc "Each place with its registered value and the monitor of the process that counts it."
  @type held :: [{term(), reference(), reference()}]

  @doc false
  @spec registry_spec() :: {module(), keyword()}
  def registry_spec, do: {Registry, keys: :duplicate, name: @registry}

  @doc "The effective limits."
  @spec limits() :: %{atom() => non_neg_integer()}
  def limits do
    configured = Application.get_env(:lattice_carrier_server, :peer_limits, [])
    configured = if Keyword.keyword?(configured), do: configured, else: []

    Map.new(@defaults, fn {key, default} ->
      case Keyword.get(configured, key, default) do
        value when is_integer(value) and value >= 0 -> {key, min(value, default)}
        _invalid -> {key, default}
      end
    end)
  end

  @doc "Whether this relay was configured to bound its peers."
  @spec enabled?() :: boolean()
  def enabled? do
    Enum.any?([:source_header, :peer_limits], fn key ->
      Application.get_env(:lattice_carrier_server, key) != nil
    end)
  end

  @doc "Whether a `:DOWN` with this monitor says the count of a held place is gone."
  @spec lost?(held(), reference()) :: boolean()
  def lost?(held, ref), do: List.keymember?(held, ref, 2)

  @doc "The peer a session is counted as."
  @spec peer(boolean(), term(), term(), term()) :: peer()
  def peer(true = _demo?, _instance, realm, _source), do: {:demo, realm}
  def peer(false, instance, realm, source), do: {instance, realm, source}

  @doc """
  Move the calling process to the places `peer` and `source` need, keeping the
  ones it already holds. `:error` when one is full; the process then holds
  exactly what it held before.
  """
  @spec connect(peer(), term(), held()) :: {:ok, held()} | :error
  def connect(peer, source, held) do
    if enabled?(), do: move(peer, source, held), else: {:ok, held}
  end

  defp move(peer, source, held) do
    limits = limits()
    source_header = Application.get_env(:lattice_carrier_server, :source_header)

    wanted =
      [{{:peer, peer}, limits.connections}] ++
        if(source_header, do: [{{:source, source}, limits.source_connections}], else: [])

    {kept, dropped} = Enum.split_with(held, fn {key, _, _} -> List.keymember?(wanted, key, 0) end)
    missing = Enum.reject(wanted, fn {key, _limit} -> List.keymember?(kept, key, 0) end)

    case take(missing, []) do
      {:ok, taken} ->
        release(dropped)
        {:ok, kept ++ taken}

      :error ->
        :error
    end
  end

  @doc "Give up the places of the calling process."
  @spec release(held()) :: :ok
  def release(held) do
    Enum.each(held, fn {key, ref, monitor} ->
      Registry.unregister_match(@registry, key, ref)
      Process.demonitor(monitor, [:flush])
    end)
  end

  @doc "Spend one Holder-backed read of `peer`."
  @spec read(peer()) :: :ok | {:error, :rate_limited}
  def read(peer) do
    if enabled?() do
      limits = limits()
      RelayBudget.take_from({:read, peer}, limits.read_burst, limits.read_per_second)
    else
      :ok
    end
  end

  defp take([], taken), do: {:ok, taken}

  defp take([{key, limit} | rest], taken) do
    ref = make_ref()
    {:ok, counter} = Registry.register(@registry, key, ref)
    taken = [{key, ref, Process.monitor(counter)} | taken]

    if length(Registry.lookup(@registry, key)) > limit do
      release(taken)
      :error
    else
      take(rest, taken)
    end
  end
end
