defmodule LatticeCarrierServer.Operator.ReleaseGate do
  @moduledoc """
  Private release-incarnation admission owner. Closing is irreversible within an
  application incarnation. Process loss invalidates observations; it is never
  evidence that an outstanding filesystem effect drained.

  The application's latch records, before the state change, that a close or an
  invalidation began. A replacement gate therefore starts invalid only after
  that point; replacing a gate that was still accepting starts a fresh
  accepting incarnation, and the rest-for-one runtime restarts every route
  under it.
  """
  use GenServer

  # Latch values: 0 never started, 1 started and accepting, 2 closing began.
  @open 1
  @closed 2

  @type owner :: {pid(), reference()}

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @spec owner() :: owner()
  def owner, do: GenServer.call(__MODULE__, :owner)

  @spec acquire(owner(), term()) :: {:ok, reference()} | {:error, atom()}
  def acquire({pid, incarnation}, key), do: call(pid, {:acquire, incarnation, key})

  @doc "Recheck an admitted write worker after it acquired its target lock."
  @spec authorize_write(owner(), reference()) :: :ok | {:error, atom()}
  def authorize_write({pid, incarnation}, lease),
    do: call(pid, {:authorize_write, incarnation, lease})

  @doc """
  Fence a holder's mutations for this release incarnation. Only `unfence_writes/2`
  lifts the fence.
  """
  @spec fence_writes(owner(), term()) :: :ok | {:error, atom()}
  def fence_writes({pid, incarnation}, key), do: call(pid, {:fence_writes, incarnation, key})

  @doc """
  Lift a key's write fence after its recorded holder proved storage again. Only
  that holder may ask, while the release is accepting, with no write or proof
  for the key still leased.
  """
  @spec unfence_writes(owner(), term()) :: :ok | {:error, atom()}
  def unfence_writes({pid, incarnation}, key),
    do: call(pid, {:unfence_writes, incarnation, key})

  @spec complete(owner(), reference(), term(), pid()) :: :ok | {:error, atom()}
  def complete({pid, incarnation}, lease, key, target),
    do: call(pid, {:complete, incarnation, lease, key, target})

  @spec finish(owner(), reference()) :: :ok | {:error, atom()}
  def finish({pid, incarnation}, lease), do: call(pid, {:finish, incarnation, lease})

  @spec abandon(owner(), reference()) :: :ok | {:error, atom()}
  def abandon({pid, incarnation}, lease), do: call(pid, {:abandon, incarnation, lease})

  @spec accepting?(owner()) :: boolean()
  def accepting?({pid, incarnation}), do: call(pid, {:accepting, incarnation}) == true

  @spec close(owner(), binary(), map()) :: {:ok, map()} | {:error, atom()}
  def close({pid, incarnation}, attempt, expected),
    do: call(pid, {:close, incarnation, attempt, expected})

  @spec snapshot(owner(), binary()) :: {:ok, map()} | {:error, atom()}
  def snapshot({pid, incarnation}, attempt), do: call(pid, {:snapshot, incarnation, attempt})

  @spec commit(owner(), binary(), map(), map(), integer()) :: {:ok, map()} | {:error, atom()}
  def commit({pid, incarnation}, attempt, snapshot, evidence, deadline),
    do: call(pid, {:commit, incarnation, attempt, snapshot, evidence, deadline})

  @spec valid?(owner(), map()) :: boolean()
  def valid?({pid, incarnation}, receipt), do: call(pid, {:valid, incarnation, receipt}) == true

  @doc "Begin an irreversible, incarnation-bound stop of an already drained release."
  @spec begin_stop(owner(), map()) :: {:ok, map()} | {:error, atom()}
  def begin_stop({pid, incarnation}, receipt), do: call(pid, {:begin_stop, incarnation, receipt})

  @doc "Record a private observation after every owned route has stopped."
  @spec seal(owner(), map(), map()) :: {:ok, map()} | {:error, atom()}
  def seal({pid, incarnation}, receipt, evidence),
    do: call(pid, {:seal, incarnation, receipt, evidence})

  @spec sealed?(owner(), map()) :: boolean()
  def sealed?({pid, incarnation}, observation),
    do: call(pid, {:sealed, incarnation, observation}) == true

  @impl true
  def init(opts) do
    latch = Keyword.fetch!(opts, :latch)

    phase =
      case :atomics.compare_exchange(latch, 1, 0, @open) do
        :ok -> :accepting
        @open -> :accepting
        _closed -> :invalid
      end

    {:ok,
     %{
       latch: latch,
       incarnation: make_ref(),
       phase: phase,
       attempt: nil,
       expected: nil,
       leases: %{},
       write_fences: MapSet.new(),
       identities: %{},
       epoch: 0,
       receipt: nil,
       stopper: nil
     }}
  end

  @impl true
  def handle_call(:owner, _from, state), do: {:reply, {self(), state.incarnation}, state}

  def handle_call({:acquire, incarnation, key}, {caller, _}, state) do
    with true <- incarnation == state.incarnation and state.phase == :accepting,
         :ok <- write_admission(state, key) do
      state = forget_dead_identities(state)
      lease = make_ref()
      monitor = Process.monitor(caller)

      {:reply, {:ok, lease},
       %{state | leases: Map.put(state.leases, lease, {caller, monitor, key})}}
    else
      {:error, reason} -> {:reply, {:error, reason}, state}
      _ -> {:reply, {:error, :release_closed}, state}
    end
  end

  def handle_call({:authorize_write, incarnation, lease}, {caller, _}, state) do
    result =
      case state.leases[lease] do
        {^caller, _, {:holder_write, key, holder}}
        when incarnation == state.incarnation and state.phase in [:accepting, :quiescing] ->
          if Process.alive?(holder) and not MapSet.member?(state.write_fences, key),
            do: :ok,
            else: {:error, :persistence_ambiguous}

        {^caller, _, {:holder_recovery, _key, holder}}
        when incarnation == state.incarnation and state.phase == :accepting ->
          if Process.alive?(holder), do: :ok, else: {:error, :persistence_ambiguous}

        _ ->
          {:error, :release_closed}
      end

    {:reply, result, state}
  end

  def handle_call({:unfence_writes, incarnation, key}, {caller, _}, state) do
    with true <- incarnation == state.incarnation and state.phase == :accepting,
         {^caller, _} <- state.identities[key],
         false <- leased?(state, key, [:holder_write, :holder_recovery]) do
      if MapSet.member?(state.write_fences, key) do
        fences = MapSet.delete(state.write_fences, key)
        {:reply, :ok, %{state | write_fences: fences, epoch: state.epoch + 1}}
      else
        {:reply, :ok, state}
      end
    else
      # A refusal leaves the gate as it was: the key simply stays fenced.
      _ -> {:reply, {:error, :persistence_ambiguous}, state}
    end
  end

  def handle_call({:fence_writes, incarnation, key}, _from, state) do
    if incarnation == state.incarnation do
      {:reply, :ok, fence_key(state, key)}
    else
      {:reply, {:error, :release_closed}, state}
    end
  end

  def handle_call({:complete, incarnation, lease, key, target}, {caller, _}, state) do
    case state.leases[lease] do
      {^caller, monitor, ^key} when incarnation == state.incarnation ->
        Process.demonitor(monitor, [:flush])
        state = %{state | leases: Map.delete(state.leases, lease)}

        if Process.alive?(target) and not Map.has_key?(state.identities, key) do
          ref = Process.monitor(target)
          identities = Map.put(state.identities, key, {target, ref})
          {:reply, :ok, %{state | identities: identities, epoch: state.epoch + 1}}
        else
          {:reply, {:error, :release_identity_changed}, invalidate(state)}
        end

      _ ->
        {:reply, {:error, :release_closed}, invalidate(state)}
    end
  end

  def handle_call({:finish, incarnation, lease}, {caller, _}, state) do
    case state.leases[lease] do
      {^caller, monitor, _} when incarnation == state.incarnation and state.phase != :invalid ->
        Process.demonitor(monitor, [:flush])
        {:reply, :ok, %{state | leases: Map.delete(state.leases, lease)}}

      _ ->
        {:reply, {:error, :release_closed}, invalidate(state)}
    end
  end

  def handle_call({:abandon, incarnation, lease}, {caller, _}, state) do
    case state.leases[lease] do
      {^caller, monitor, _} when incarnation == state.incarnation and state.phase == :accepting ->
        Process.demonitor(monitor, [:flush])
        {:reply, :ok, %{state | leases: Map.delete(state.leases, lease)}}

      _ ->
        {:reply, {:error, :release_closed}, invalidate(state)}
    end
  end

  def handle_call({:accepting, incarnation}, _from, state),
    do: {:reply, incarnation == state.incarnation and state.phase == :accepting, state}

  def handle_call({:close, incarnation, attempt, expected}, _from, state) do
    cond do
      incarnation != state.incarnation or state.phase == :invalid ->
        {:reply, {:error, :release_closed}, state}

      state.attempt != nil and (state.attempt != attempt or state.expected != expected) ->
        {:reply, {:error, :release_attempt_changed}, state}

      state.phase in [:stopping, :sealed] ->
        {:reply, {:error, :release_closed}, state}

      true ->
        # Written ahead of the phase change: a crash from here on can never
        # hand the application a replacement gate that accepts again.
        :atomics.put(state.latch, 1, @closed)

        next = %{
          state
          | attempt: attempt,
            expected: expected,
            phase: if(state.phase == :drained, do: :drained, else: :quiescing)
        }

        {:reply, {:ok, view(next)}, next}
    end
  end

  def handle_call({:snapshot, incarnation, attempt}, _from, state) do
    if matches?(state, incarnation, attempt) and live?(state),
      do: {:reply, {:ok, view(state)}, state},
      else: {:reply, {:error, :release_closed}, invalidate(state)}
  end

  def handle_call({:commit, incarnation, attempt, snapshot, evidence, deadline}, _from, state) do
    if matches?(state, incarnation, attempt) and live?(state) and
         map_size(state.leases) == 0 and snapshot == view(state) and
         System.monotonic_time(:millisecond) < deadline do
      receipt = %{
        incarnation: incarnation,
        attempt: attempt,
        epoch: state.epoch,
        evidence: evidence
      }

      {:reply, {:ok, receipt}, %{state | phase: :drained, receipt: receipt}}
    else
      {:reply, {:error, :release_changed}, invalidate(state)}
    end
  end

  def handle_call({:valid, incarnation, receipt}, _from, state),
    do:
      {:reply,
       incarnation == state.incarnation and state.phase == :drained and
         state.receipt == receipt and live?(state), state}

  def handle_call({:begin_stop, incarnation, receipt}, {caller, _}, state) do
    if incarnation == state.incarnation and state.phase in [:drained, :stopping] and
         state.receipt == receipt and live?(state) and
         (state.phase == :drained or elem(state.stopper, 0) == caller) do
      stopper = state.stopper || {caller, Process.monitor(caller)}
      {:reply, {:ok, view(state)}, %{state | phase: :stopping, stopper: stopper}}
    else
      {:reply, {:error, :release_closed}, state}
    end
  end

  def handle_call({:seal, incarnation, receipt, evidence}, {caller, _}, state) do
    deadline = Map.get(evidence, :deadline)

    if incarnation == state.incarnation and state.phase == :stopping and
         state.stopper != nil and elem(state.stopper, 0) == caller and
         Process.alive?(caller) and is_integer(deadline) and
         System.monotonic_time(:millisecond) < deadline and
         state.receipt == receipt and map_size(state.leases) == 0 and
         Map.keys(state.identities) == [:preflight] and live?(state) do
      Process.demonitor(elem(state.stopper, 1), [:flush])

      observation = %{
        incarnation: incarnation,
        receipt: receipt,
        stopped: Map.delete(evidence, :deadline)
      }

      {:reply, {:ok, observation}, %{state | phase: :sealed, receipt: observation, stopper: nil}}
    else
      {:reply, {:error, :release_closed}, state}
    end
  end

  def handle_call({:sealed, incarnation, observation}, _from, state),
    do:
      {:reply,
       incarnation == state.incarnation and state.phase == :sealed and
         state.receipt == observation and live?(state), state}

  @impl true
  def handle_info({:DOWN, ref, :process, pid, reason}, state) do
    state = fence_lost_writer_owner(state, pid)

    owned? =
      Enum.any?(state.leases, fn {_, {_, monitor, _}} -> monitor == ref end) or
        Enum.any?(state.identities, fn {_, {_, monitor}} -> monitor == ref end) or
        (state.stopper != nil and elem(state.stopper, 1) == ref)

    next =
      cond do
        not owned? ->
          state

        state.phase == :stopping and planned_route_down?(state, ref, reason) ->
          %{
            state
            | identities: Map.reject(state.identities, fn {_, {_, monitor}} -> monitor == ref end)
          }

        state.phase != :accepting ->
          invalidate(state)

        true ->
          %{
            state
            | leases: Map.reject(state.leases, fn {_, {_, monitor, _}} -> monitor == ref end),
              identities:
                Map.reject(state.identities, fn {_, {_, monitor}} -> monitor == ref end),
              epoch: state.epoch + 1
          }
      end

    {:noreply, next}
  end

  # Anything else is not addressed to this gate; crashing on it would restart
  # every route for no reason.
  def handle_info(_message, state), do: {:noreply, state}

  defp write_admission(state, {:holder_write, key, holder}) do
    if MapSet.member?(state.write_fences, key),
      do: {:error, :persistence_ambiguous},
      else: recorded_holder(state, key, holder)
  end

  # Storage proof by a fenced holder: admitted only through a fence, and alone.
  defp write_admission(state, {:holder_recovery, key, holder}) do
    if MapSet.member?(state.write_fences, key) and
         not leased?(state, key, [:holder_write, :holder_recovery]),
       do: recorded_holder(state, key, holder),
       else: {:error, :persistence_ambiguous}
  end

  defp write_admission(state, {:holder, _} = key) do
    pending = leased?(state, key, [:holder_write])

    if MapSet.member?(state.write_fences, key) or pending,
      do: {:error, :persistence_ambiguous},
      else: :ok
  end

  defp write_admission(_state, _key), do: :ok

  defp recorded_holder(state, key, holder) do
    with true <- Process.alive?(holder),
         {^holder, _} <- state.identities[key] do
      :ok
    else
      _ -> {:error, :release_identity_changed}
    end
  end

  defp leased?(state, key, kinds) do
    Enum.any?(state.leases, fn
      {_, {_, _, {kind, ^key, _}}} -> kind in kinds
      _ -> false
    end)
  end

  defp fence_key(state, key) do
    if MapSet.member?(state.write_fences, key),
      do: state,
      else: %{state | write_fences: MapSet.put(state.write_fences, key), epoch: state.epoch + 1}
  end

  defp fence_lost_writer_owner(state, pid) do
    Enum.reduce(state.leases, state, fn
      {_, {worker, _, {:holder_write, key, holder}}}, current when pid in [worker, holder] ->
        fence_key(current, key)

      _, current ->
        current
    end)
  end

  defp forget_dead_identities(state) do
    identities =
      Enum.reduce(state.identities, %{}, fn {key, {pid, monitor} = identity}, kept ->
        if Process.alive?(pid) do
          Map.put(kept, key, identity)
        else
          Process.demonitor(monitor, [:flush])
          kept
        end
      end)

    if identities == state.identities,
      do: state,
      else: %{state | identities: identities, epoch: state.epoch + 1}
  end

  defp matches?(state, incarnation, attempt),
    do:
      state.incarnation == incarnation and state.attempt == attempt and
        state.phase in [:quiescing, :drained]

  defp live?(state), do: Enum.all?(state.identities, fn {_, {pid, _}} -> Process.alive?(pid) end)

  # A normal process exit is insufficient: its owning supervisor child must
  # already have been explicitly terminated, rather than restarted after a
  # crash while the coordinator was preparing its stop.
  defp planned_route_down?(state, ref, reason) when reason in [:normal, :shutdown] do
    Enum.any?(state.identities, fn
      {{kind, name}, {_, ^ref}} when kind in [:route, :holder, :listener] ->
        Enum.any?(Supervisor.which_children(LatticeCarrierServer.RuntimeSupervisor), fn
          {{LatticeCarrierServer, ^name}, :undefined, _, _} -> true
          _ -> false
        end)

      _ ->
        false
    end)
  catch
    :exit, _ -> false
  end

  defp planned_route_down?(_, _, _), do: false

  defp invalidate(state) do
    :atomics.put(state.latch, 1, @closed)
    %{state | phase: :invalid, receipt: nil}
  end

  # Public snapshots describe startup/identity stability. In-flight writes are
  # serialized by Holder's drain call, and commit separately requires ALL leases
  # empty. Keeping volatile write and proof leases out of this view preserves that barrier.
  defp view(state) do
    state
    |> Map.take([
      :incarnation,
      :phase,
      :attempt,
      :expected,
      :leases,
      :identities,
      :epoch,
      :receipt
    ])
    |> Map.update!(:leases, fn leases ->
      Map.reject(leases, fn
        {_, {_, _, {kind, _, _}}} -> kind in [:holder_write, :holder_recovery]
        _ -> false
      end)
    end)
  end

  defp call(pid, message) do
    GenServer.call(pid, message)
  catch
    :exit, _ -> {:error, :release_closed}
  end
end
