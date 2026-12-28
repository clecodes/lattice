defmodule LatticeCarrierServer.Runtime do
  @moduledoc """
  Manifest-driven boot for the pilot carrier release.

  `prepare/1` loads the deployment manifest fail-closed and returns the child
  specifications for one isolated `LatticeCarrierServer` per manifest instance.
  Instance options (including the `Secret`-wrapped identity) are held in
  `:persistent_term`, so supervisor child specifications carry only the
  instance name — never key material.

  This runtime performs transport and durable custody of signed bytes only.
  It makes no high-availability, multiplexed-protocol, E2EE, server-push, or
  semantic-authority claim.

  Preflight is all or nothing: one refused instance, such as a relay log that
  would not re-serialize to its own bytes, stops every route and the boot.
  """

  alias Lattice.Log
  alias LatticeCarrierServer.{Durability, Health, Holder, Manifest}

  alias LatticeCarrierServer.Operator.{CatalogStore, Lock, ReleaseGate}

  @deployment_key {__MODULE__, :deployment}
  @instance_names_key {__MODULE__, :instance_names}
  @boot_busy_attempts 12
  @boot_busy_sleep 750

  @spec prepare(nil | Path.t()) :: {:ok, [Supervisor.child_spec()]} | {:error, term()}
  def prepare(path) do
    case deployment() do
      %{owner: _owner} -> {:error, :controlled_release_owned}
      _ -> with {:ok, children, _digest} <- do_prepare(path), do: {:ok, children}
    end
  end

  defp do_prepare(nil) do
    clear_stale_instances([])
    :persistent_term.erase(@deployment_key)
    {:ok, [], nil}
  end

  defp do_prepare(manifest_path) when is_binary(manifest_path) do
    case Manifest.load(manifest_path) do
      {:ok, manifest} ->
        with :ok <- preflight_instances(manifest.instances) do
          :ok = Health.reset_storage_cache(Enum.map(manifest.instances, & &1.log_file))
          clear_stale_instances(manifest.instances)

          Enum.each(manifest.instances, fn instance ->
            :persistent_term.put(instance_key(instance.name), instance)
            :persistent_term.erase(route_started_key(instance.name))
          end)

          :persistent_term.put(@deployment_key, %{
            health: manifest.health,
            instances:
              Enum.map(manifest.instances, fn instance ->
                %{
                  name: instance.name,
                  realm: instance.realm,
                  identity_file: instance.identity_file,
                  pub: instance.pub,
                  log_file: instance.log_file,
                  relay_enabled?: instance.relay_realms != []
                }
              end)
          })

          {:ok,
           Enum.map(manifest.instances, &instance_child_spec/1) ++
             health_children(manifest.health), manifest.sha256}
        end

      {:error, _reason} = error ->
        clear()
        error
    end
  end

  @doc false
  @spec prepare_owned(nil | Path.t(), ReleaseGate.owner() | nil, boolean(), Path.t() | nil) ::
          {:ok, list()} | {:error, term()}
  def prepare_owned(path, owner, extras? \\ false, operator_root \\ nil)
  def prepare_owned(path, nil, _extras?, _operator_root), do: prepare(path)

  def prepare_owned(path, owner, extras?, operator_root) do
    with {:ok, lease} <- ReleaseGate.acquire(owner, :preflight),
         {:ok, children, digest} <- do_prepare(path),
         {:ok, guard} <- boot_guard(operator_root, path, digest),
         :ok <- ReleaseGate.complete(owner, lease, :preflight, self()) do
      deployment = deployment()

      # The digest of the manifest bytes these routes were built from, never
      # a second read that could describe a later file.
      :persistent_term.put(
        @deployment_key,
        deployment
        |> Map.merge(%{
          owner: owner,
          uncontrolled_routes?: extras?,
          manifest_path: Path.expand(path),
          manifest_digest: digest
        })
        |> Map.merge(guard)
      )

      {:ok, children}
    end
  end

  # With an operator root, the mutation owner confirms under its lock that the
  # loaded bytes are still active and agree with the journal, and returns the
  # incarnation marker an activation of this boot must present. Without one,
  # this boot carries no marker and can never be activated.
  defp boot_guard(nil, _path, _digest), do: {:ok, %{}}

  defp boot_guard(root, path, digest) do
    root = Path.expand(root)

    loaded = Base.encode16(digest, case: :lower)

    with :ok <- apart_from_operator(root, path),
         {:ok, incarnation} <- boot_lock(root, Path.expand(path), loaded, @boot_busy_attempts),
         :ok <- catalog_guard(root) do
      {:ok, %{operator_root: root, incarnation: incarnation}}
    end
  end

  # Every controlled boot verifies the store, journal and history receipts
  # before routes start, so a lost journal or envelope refuses rather than
  # hiding a receipt. Signatures are not checked here: boot has no catalog
  # binding key until the ceremony directory is threaded (plan 224 PR 2).
  # Store errors pass through.
  defp catalog_guard(root) do
    with {:ok, _} <- CatalogStore.verify(root, nil), do: :ok
  end

  # The boot replaces the incarnation marker, so no deployment file may be, or
  # alias, one of the operator's own files: by expanded path, or by the inode
  # of an existing one (a symlink or hard link to it).
  defp apart_from_operator(root, path) do
    reserved =
      ~w(operator.lock operator-journal.json operator-journal-history.jsonl operator-incarnation)
      |> Enum.map(&Path.join(root, &1))

    store = CatalogStore.path(root)
    store_files = for name <- list_store(store), do: Path.join(store, name)
    reserved_inodes = for file <- reserved ++ store_files, inode = inode(file), do: inode

    deployed =
      [path | Enum.flat_map(deployment().instances, &[&1.identity_file, &1.log_file])]
      |> Enum.map(&Path.expand/1)

    if Enum.any?(
         deployed,
         &(&1 in reserved or in_store?(&1, store) or inode(&1) in reserved_inodes)
       ),
       do: {:error, :operator_path_collision},
       else: :ok
  end

  defp in_store?(path, store), do: path == store or String.starts_with?(path, store <> "/")

  defp list_store(store) do
    case File.ls(store) do
      {:ok, names} -> names
      {:error, _} -> []
    end
  end

  defp inode(path) do
    case File.stat(path) do
      {:ok, %File.Stat{major_device: device, inode: inode}} -> {device, inode}
      {:error, _} -> nil
    end
  end

  # A short operator command (stage, journal commit) briefly holds the lock;
  # retry only that refusal for a bounded time, then fail as any refusal does.
  defp boot_lock(root, path, loaded, attempts) do
    case Lock.boot(root, path, loaded) do
      {:error, {:operator_refused, "operator_busy"}} when attempts > 1 ->
        Process.sleep(@boot_busy_sleep)
        boot_lock(root, path, loaded, attempts - 1)

      other ->
        other
    end
  end

  @doc "Public (non-secret) view of the prepared deployment, or nil."
  @spec deployment() :: %{health: keyword() | nil, instances: [map()]} | nil
  def deployment, do: :persistent_term.get(@deployment_key, nil)

  @doc false
  @spec instance_views() :: [
          %{name: String.t(), realm: String.t(), pub: binary(), trusted_peers: map()}
        ]
  def instance_views do
    for name <- :persistent_term.get(@instance_names_key, MapSet.new()),
        instance = :persistent_term.get(instance_key(name), nil),
        do: Map.take(instance, [:name, :realm, :pub, :trusted_peers])
  end

  @doc false
  @spec start_instance(String.t()) :: Supervisor.on_start()
  def start_instance(name) do
    instance = :persistent_term.get(instance_key(name))

    owner =
      case deployment() do
        %{owner: owner} -> owner
        _ -> nil
      end

    start_owned_instance(instance, owner)
  end

  defp start_owned_instance(instance, nil), do: start_route(instance, nil)

  defp start_owned_instance(instance, owner) do
    with {:ok, lease} <- ReleaseGate.acquire(owner, {:route, instance.name}) do
      case start_route(instance, owner) do
        {:ok, route} ->
          case ReleaseGate.complete(owner, lease, {:route, instance.name}, route) do
            :ok ->
              {:ok, route}

            error ->
              Supervisor.stop(route)
              error
          end

        error ->
          ReleaseGate.abandon(owner, lease)
          error
      end
    end
  end

  defp start_route(instance, owner) do
    LatticeCarrierServer.start_link(
      release_owner: owner,
      instance: instance.name,
      identity: instance.identity,
      trusted_peers: instance.trusted_peers,
      relay_realms: instance.relay_realms,
      state_reporter: instance.state_reporter,
      source: {:path, instance.log_file},
      listener: instance.listener
    )
  end

  @doc false
  @spec startup_allowed?() :: boolean()
  def startup_allowed? do
    case deployment() do
      %{owner: owner} -> ReleaseGate.accepting?(owner)
      _ -> true
    end
  end

  @doc false
  @spec route_started?(String.t()) :: boolean()
  def route_started?(name), do: :persistent_term.get(route_started_key(name), false)

  @doc false
  @spec mark_route_started(String.t()) :: :ok
  def mark_route_started(name) do
    :persistent_term.put(route_started_key(name), true)
    :ok
  end

  @doc false
  @spec clear() :: :ok
  def clear do
    :persistent_term.get(@instance_names_key, MapSet.new())
    |> Enum.each(fn name ->
      :persistent_term.erase(instance_key(name))
      :persistent_term.erase(route_started_key(name))
    end)

    :persistent_term.erase(@instance_names_key)
    :persistent_term.erase(@deployment_key)
    :ok
  end

  defp instance_child_spec(instance) do
    %{
      id: {LatticeCarrierServer, instance.name},
      start: {__MODULE__.RouteOwner, :start_link, [instance.name]},
      restart: :permanent,
      type: :worker
    }
  end

  # The health listener starts after every instance, so readiness can only
  # be probed once the instances it reports on exist.
  defp health_children(nil), do: []
  defp health_children(health), do: [Health.child_spec(health)]

  defp instance_key(name), do: {__MODULE__, {:instance, name}}
  defp route_started_key(name), do: {__MODULE__, {:route_started, name}}

  defp clear_stale_instances(instances) do
    current_names = MapSet.new(instances, & &1.name)
    previous_names = :persistent_term.get(@instance_names_key, MapSet.new())

    previous_names
    |> MapSet.difference(current_names)
    |> Enum.each(fn name ->
      :persistent_term.erase(instance_key(name))
      :persistent_term.erase(route_started_key(name))
    end)

    :persistent_term.put(@instance_names_key, current_names)
    :ok
  end

  defp preflight_instances(instances) do
    Enum.reduce_while(instances, :ok, fn instance, :ok ->
      case preflight_instance(instance) do
        :ok -> {:cont, :ok}
        {:error, _reason} = error -> {:halt, error}
      end
    end)
  end

  defp preflight_instance(instance) do
    case Holder.restore_path(instance.log_file) do
      {:ok, %Log{}} when instance.relay_realms == [] ->
        :ok

      {:ok, %Log{} = log} ->
        case Holder.rehearse_path(instance.log_file, log, Durability.Posix) do
          :ok ->
            :ok

          {:error, {:durability_unsupported, _}} ->
            {:error, {:durability_unsupported, instance.ref}}

          {:error, reason} ->
            {:error, {reason, instance.ref}}
        end

      {:error, :target_lock_unavailable} ->
        {:error, {:target_lock_unavailable, instance.ref}}

      {:error, :orphan_cleanup_failed} ->
        {:error, {:source_cleanup_failed, instance.ref}}

      {:error, _reason} ->
        {:error, {:source_restore_failed, instance.ref}}
    end
  end
end

defmodule LatticeCarrierServer.Runtime.RouteOwner do
  @moduledoc false

  use GenServer

  require Logger

  alias LatticeCarrierServer.Runtime

  @initial_backoff_ms 100
  @max_backoff_ms 5_000

  @spec start_link(String.t()) :: GenServer.on_start()
  def start_link(name), do: GenServer.start_link(__MODULE__, name)

  @impl GenServer
  def init(name) do
    Process.flag(:trap_exit, true)
    {:links, [parent]} = Process.info(self(), :links)

    case Runtime.start_instance(name) do
      {:ok, route} ->
        :ok = Runtime.mark_route_started(name)
        Logger.info("carrier pilot instance route started name=#{inspect(name)}")
        {:ok, %{name: name, route: route, parent: parent, backoff_ms: @initial_backoff_ms}}

      {:error, reason} ->
        if Runtime.route_started?(name) do
          state = %{name: name, route: nil, parent: parent, backoff_ms: @initial_backoff_ms}
          {:ok, schedule_restart(state)}
        else
          {:stop, reason}
        end
    end
  end

  @impl GenServer
  def handle_info(:start_route, state) do
    case Runtime.start_instance(state.name) do
      {:ok, route} ->
        :ok = Runtime.mark_route_started(state.name)
        Logger.info("carrier pilot instance route started name=#{inspect(state.name)}")
        {:noreply, %{state | route: route, backoff_ms: @initial_backoff_ms}}

      {:error, _reason} ->
        {:noreply, schedule_restart(state)}
    end
  end

  def handle_info({:EXIT, route, _reason}, %{route: route} = state) do
    {:noreply, state |> Map.put(:route, nil) |> schedule_restart()}
  end

  def handle_info({:EXIT, parent, :shutdown}, %{parent: parent} = state),
    do: {:stop, :shutdown, state}

  def handle_info({:EXIT, _other, _reason}, state), do: {:noreply, state}

  defp schedule_restart(state) do
    if Runtime.startup_allowed?() do
      Process.send_after(self(), :start_route, state.backoff_ms)
      %{state | backoff_ms: min(state.backoff_ms * 2, @max_backoff_ms)}
    else
      state
    end
  end
end
