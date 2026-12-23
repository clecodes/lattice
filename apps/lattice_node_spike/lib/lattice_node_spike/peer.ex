defmodule LatticeNodeSpike.Peer do
  @moduledoc """
  Holds one realm's `Lattice.Log` inside the peer OS process.

  The peer starts holding only the deterministic shared prefix
  (`Scenario.base_sim/0`). When the first WebSocket connection *closes* — the
  physical partition — it authors its offline commands (`Scenario.diverge/2`),
  so divergence happens strictly while no socket exists. All op application
  goes through `Lattice.Sync.deliver/2`, i.e. the same `Lattice.Log.accept/2`
  path as everywhere else; live payloads never touch the log.
  """

  use GenServer

  alias Lattice.{Authority, Log, Op, Sync}
  alias Lattice.Carrier.Wire

  # --- Client API (called from the WebSocket handler) -----------------------

  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  @doc "Sorted list of all op ids in the peer's log (the POC frontier advert)."
  def op_ids(peer), do: GenServer.call(peer, :op_ids)

  @doc "Ops the peer holds that a caller with `have_ids` lacks, in causal order."
  def missing_for(peer, have_ids), do: GenServer.call(peer, {:missing_for, have_ids})

  @doc "Apply pushed ops through `Lattice.Sync.deliver/2`; returns the report."
  def deliver(peer, ops), do: GenServer.call(peer, {:deliver, ops})

  @doc """
  `deliver/2` for ops a connected peer pushed. Each must be an op already stored exactly, which
  answers as the duplicate it is, or have the shape a new op needs
  (`Lattice.Carrier.Wire.portable_admission?/1`); otherwise the whole push is refused.
  """
  @spec push(GenServer.server(), [Op.t()]) :: {:ok, map()} | {:error, :malformed_op}
  def push(peer, ops), do: GenServer.call(peer, {:push, ops})

  @doc "Accept an ephemeral payload. Never logged; returns the (unchanged) log size."
  def live(peer, payload), do: GenServer.call(peer, {:live, payload})

  @doc "Current phase: `:base` (pre-partition) or `:diverged`."
  def status(peer), do: GenServer.call(peer, :status)

  @doc "Reduced-state bytes + log facts for the byte-identity assertions."
  def state_report(peer), do: GenServer.call(peer, :state_report)

  @doc "Realm id and identity used to authenticate carrier sessions."
  def session_identity(peer), do: GenServer.call(peer, :session_identity)

  @doc "Socket closed: author the offline commands (once)."
  def socket_closed(peer), do: GenServer.cast(peer, :socket_closed)

  # --- GenServer -------------------------------------------------------------

  @impl GenServer
  def init(opts) do
    realm = Keyword.fetch!(opts, :realm)
    identity = Keyword.fetch!(opts, :identity)
    scenario = Keyword.get(opts, :scenario, LatticeNodeSpike.Scenario)

    sim =
      bootstrap_sim(
        scenario,
        Keyword.get(opts, :bootstrap_audience_pubkey),
        Keyword.get(opts, :replica)
      )

    {:ok,
     %{
       realm: realm,
       identity: identity,
       scenario: scenario,
       sim: sim,
       phase: :base,
       live_seen: 0
     }}
  end

  @impl GenServer
  def handle_call(:op_ids, _from, state) do
    {:reply, state |> log() |> Log.op_ids() |> Enum.sort(), state}
  end

  def handle_call({:missing_for, have_ids}, _from, state) do
    {:reply, Sync.missing(log(state), MapSet.new(have_ids)), state}
  end

  def handle_call({:deliver, ops}, _from, state) do
    {new_log, report} = Sync.deliver(log(state), ops)
    {:reply, report, put_log(state, new_log)}
  end

  # Strict, as the relay's: `1` and `1.0` are different operations.
  def handle_call({:push, ops}, _from, state) do
    stored = log(state).ops

    if Enum.all?(ops, &(Map.get(stored, &1.id) === &1 or Wire.portable_admission?(&1))) do
      {new_log, report} = Sync.deliver(log(state), ops)
      {:reply, {:ok, report}, put_log(state, new_log)}
    else
      {:reply, {:error, :malformed_op}, state}
    end
  end

  def handle_call({:live, _payload}, _from, state) do
    state = %{state | live_seen: state.live_seen + 1}
    {:reply, %{live_seen: state.live_seen, log_size: Log.size(log(state))}, state}
  end

  def handle_call(:status, _from, state) do
    {:reply, state.phase, state}
  end

  def handle_call(:state_report, _from, state) do
    log = log(state)

    report = %{
      state_b64: log |> state.scenario.state_bytes() |> Base.encode64(),
      op_ids: log |> Log.op_ids() |> Enum.sort(),
      frontier: Log.frontier(log),
      structural_quarantine:
        Enum.map(Log.quarantine(log), fn %{op: op, reason: reason} ->
          [op.id, Atom.to_string(reason)]
        end),
      authority_quarantine: authority_quarantine(state.scenario, log),
      state: materialized_state(state.scenario, log),
      log_size: Log.size(log)
    }

    {:reply, report, state}
  end

  def handle_call(:session_identity, _from, state) do
    {:reply, {state.realm, state.identity}, state}
  end

  @impl GenServer
  def handle_cast(:socket_closed, %{phase: :base} = state) do
    {:noreply, %{state | sim: state.scenario.diverge(state.sim, state.realm), phase: :diverged}}
  end

  def handle_cast(:socket_closed, state), do: {:noreply, state}

  defp log(%{sim: sim, realm: realm}), do: Lattice.Sim.log(sim, realm)

  defp bootstrap_sim(scenario, nil, replica) do
    if is_binary(replica) and function_exported?(scenario, :base_sim, 1) do
      scenario.base_sim(replica)
    else
      scenario.base_sim()
    end
  end

  defp bootstrap_sim(scenario, audience_pubkey, replica) when is_binary(audience_pubkey) do
    sim = bootstrap_sim(scenario, nil, replica)

    if function_exported?(scenario, :bootstrap_audience, 2) do
      scenario.bootstrap_audience(sim, audience_pubkey)
    else
      sim
    end
  end

  defp authority_quarantine(scenario, %Log{} = log) do
    scenario.replica_module()
    |> Authority.analyze(log)
    |> Map.fetch!(:reasons)
    |> Enum.map(fn {id, reason} -> [id, Atom.to_string(reason)] end)
    |> Enum.sort()
  end

  defp materialized_state(scenario, %Log{} = log) do
    scenario.replica_module()
    |> Lattice.state(log)
    |> Map.new(fn {key, value} -> {Atom.to_string(key), normalize_state_value(value)} end)
  end

  defp normalize_state_value(%MapSet{} = value), do: value |> MapSet.to_list() |> Enum.sort()

  defp normalize_state_value(value) when is_list(value),
    do: Enum.map(value, &normalize_state_value/1)

  defp normalize_state_value(value), do: value

  defp put_log(%{sim: sim, realm: realm} = state, new_log) do
    %{state | sim: %{sim | logs: Map.put(sim.logs, realm, new_log)}}
  end
end
