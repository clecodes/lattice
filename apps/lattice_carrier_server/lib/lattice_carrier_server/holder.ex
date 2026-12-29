defmodule LatticeCarrierServer.Holder do
  @moduledoc """
  Owns the carrier's served log, durable relay path, and availability subscribers.

  A path-backed relay is acknowledged only after the complete durability
  sequence (`LatticeCarrierServer.Durability`): temporary dump written,
  file synced, atomically renamed over the source, and the containing
  directory synced. A relay-enabled path holder rehearses that sequence at
  startup and refuses to serve on a platform that cannot prove it. The
  supported pilot platform is Linux; macOS `F_FULLFSYNC` is not requested,
  so macOS remains a development-only substrate.

  A persistence effect with an unknown outcome, or a file that no longer
  matches the served log, fences the holder: reads stay served and every write
  is refused. The holder then retries, on a backing-off timer, to prove its
  storage again, and accepts writes only once the file equals the served log or
  the one unresolved write and those bytes have been durably rewritten. A
  release that is no longer accepting is never unfenced.
  """

  use GenServer

  require Logger

  alias Lattice.Carrier.Telemetry
  alias Lattice.{Identity, Log, Op, Sync}
  alias LatticeCarrierServer.{DemoAdmission, Durability, RelayBounds, Secret}

  @frontier_limit 64
  @default_persistence_timeout_ms 4_000
  @orphan_cleanup_timeout_ms 250
  @default_fence_recovery_initial_ms 1_000
  @default_fence_recovery_max_ms 60_000
  alias LatticeCarrierServer.Operator.ReleaseGate

  @relay_call_slack_ms 750
  @read_frame_budget RelayBounds.page_budget()
  @cursor_byte_budget RelayBounds.cursor_budget()

  @type courier_snapshot_token :: %{
          owner: ReleaseGate.owner(),
          holder: pid(),
          source: {:path, Path.t()},
          replica: String.t(),
          digest: binary()
        }
  @type courier_review_token :: %{
          snapshot: courier_snapshot_token(),
          op_id: Op.id(),
          candidate_digest: binary()
        }
  @type courier_receipt :: %{
          reference_id: Op.id(),
          outcome: :delivered | :present,
          frontier: [Op.id()],
          frontier_truncated: boolean(),
          generation: non_neg_integer()
        }

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.fetch!(opts, :name))
  end

  @spec via(term()) :: GenServer.name()
  def via(instance) do
    {:via, Registry, {LatticeCarrierServer.Registry, {:holder, instance}}}
  end

  @spec session_context(GenServer.server()) :: {Identity.t(), String.t()}
  def session_context(holder), do: GenServer.call(holder, :session_context)

  @doc """
  Readiness probe: a reply proves the identity is loaded and the source
  restore completed, because `init/1` refuses otherwise. A holder fenced after an
  ambiguous persistence effect, or a diverged file, refuses readiness until it
  has proven its storage again.
  """
  @spec ready?(GenServer.server(), timeout()) :: :ok | {:error, :persistence_ambiguous}
  def ready?(holder, timeout \\ 5_000), do: GenServer.call(holder, :ready?, timeout)

  @spec op_ids(GenServer.server()) :: [Lattice.Op.id()]
  def op_ids(holder), do: GenServer.call(holder, :op_ids)

  @spec missing_for(GenServer.server(), [Lattice.Op.id()]) :: [Lattice.Op.t()]
  def missing_for(holder, have_ids), do: GenServer.call(holder, {:missing_for, have_ids})

  @doc "Read one byte-budgeted page from a snapshot-bound, stateless continuation."
  @spec read_page(GenServer.server(), :frontier | :pull, [Op.id()], map() | nil) ::
          {:ok, map()} | {:error, atom()}
  def read_page(holder, kind, have_ids, cursor) when kind in [:frontier, :pull] do
    GenServer.call(holder, {:read_page, kind, have_ids, cursor})
  end

  @doc """
  Relay one signed op. `admission` is the demo admission row the caller's
  session authenticated against (row 621, demo scaffolding), or nil; a demo
  realm's relay is checked against that exact row, never a replacement.
  """
  @spec relay(GenServer.server(), String.t(), Lattice.Op.t(), integer() | nil) ::
          {:ok, Sync.report()} | {:error, term()}
  def relay(holder, peer_realm, op, admission \\ nil) do
    GenServer.call(holder, {:relay, peer_realm, op, admission}, relay_call_timeout_ms())
  end

  @doc "Prove the local courier's persistence path without replacing the served log."
  @spec prove_durability(GenServer.server()) :: :ok | {:error, atom()}
  def prove_durability(holder),
    do: GenServer.call(holder, :prove_courier_durability, relay_call_timeout_ms())

  @doc "Read a bounded local snapshot for an operator's external authority review."
  @spec courier_snapshot(GenServer.server()) ::
          {:ok, %{log: Log.t(), token: courier_snapshot_token()}} | {:error, atom()}
  def courier_snapshot(holder), do: GenServer.call(holder, :courier_snapshot)

  @doc "Read the bounded served snapshot without granting courier write permission."
  @spec served_snapshot(GenServer.server()) ::
          {:ok, %{log: Log.t(), token: courier_snapshot_token()}} | {:error, atom()}
  def served_snapshot(holder), do: GenServer.call(holder, :served_snapshot)

  @doc "Build the exact candidate outside the holder; semantic authorization remains the operator's job."
  @spec prepare_courier(map(), Op.t()) :: {:ok, map()} | {:error, atom()}
  def prepare_courier(%{log: log, token: token}, %Op{} = op) do
    with true <- Op.valid?(op) and token.replica == log.replica,
         :ok <- Log.verify_authenticity(log),
         {:ok, digest} <- courier_digest(log),
         true <- digest == token.digest,
         {:ok, candidate, _report, outcome} <- courier_candidate(log, op),
         :ok <- Log.verify_authenticity(candidate),
         {:ok, candidate_digest} <- courier_digest(candidate) do
      {:ok,
       %{
         log: candidate,
         outcome: outcome,
         token: %{snapshot: token, op_id: op.id, candidate_digest: candidate_digest}
       }}
    else
      {:error, reason} when is_atom(reason) -> {:error, reason}
      _ -> {:error, :invalid_courier_review}
    end
  rescue
    _ -> {:error, :invalid_courier_review}
  end

  def prepare_courier(_, _), do: {:error, :invalid_courier_review}

  @doc "Deliver the exact externally reviewed candidate only while its snapshot still matches."
  @spec courier(GenServer.server(), Op.t(), courier_review_token()) ::
          {:ok, courier_receipt()} | {:error, term()}
  def courier(holder, op, token),
    do: GenServer.call(holder, {:courier, op, token}, relay_call_timeout_ms() + 2_000)

  @spec state_report(GenServer.server()) :: {:ok, map()} | {:error, :read_only}
  def state_report(holder), do: GenServer.call(holder, :state_report)

  @spec subscribe(GenServer.server(), pid()) :: {:ok, map()}
  def subscribe(holder, subscriber) when is_pid(subscriber) do
    GenServer.call(holder, {:subscribe, subscriber})
  end

  @spec unsubscribe(GenServer.server(), pid()) :: :ok
  def unsubscribe(holder, subscriber) when is_pid(subscriber) do
    GenServer.call(holder, {:unsubscribe, subscriber})
  end

  @spec acknowledge(GenServer.server(), pid(), non_neg_integer()) :: {:ok, map() | nil}
  def acknowledge(holder, subscriber, generation)
      when is_pid(subscriber) and is_integer(generation) and generation >= 0 do
    GenServer.call(holder, {:acknowledge, subscriber, generation})
  end

  @impl GenServer
  def init(opts) do
    identity = opts |> Keyword.fetch!(:identity) |> unwrap_identity()
    source = Keyword.fetch!(opts, :source)
    # Direct callers may pass any enumerable; the startup proofs match on a list.
    relay_realms = opts |> Keyword.fetch!(:relay_realms) |> Enum.to_list()
    durability = Keyword.get(opts, :durability) || Durability.Posix

    owner = Keyword.get(opts, :release_owner)
    key = {:holder, Keyword.get(opts, :release_route)}

    with {:ok, lease} <- startup_lease(owner, key),
         {:ok, log} <- load_source(source),
         :ok <- rehearse_durability(source, relay_realms, log, durability),
         :ok <- startup_complete(owner, lease, key) do
      {:ok,
       %{
         release_owner: owner,
         release_key: key,
         identity: identity,
         log: log,
         source: source,
         durability: durability,
         persistence_fenced: false,
         # The one write whose outcome is unknown, and the delay before the next proof.
         unresolved: nil,
         recovery_delay_ms: nil,
         # The file as it was when it last compared equal to the served log.
         disk_stamp: nil,
         relay_blocked: stored_op_report(log, relay_realms, Keyword.get(opts, :release_route)),
         # Page orderings of one log value, built by the first paged read of it.
         snapshot: nil,
         # The running total the wire-bytes cap is checked against, measured once here.
         wire_bytes: RelayBounds.wire_bytes(log),
         courier_durability_proven: match?({:path, _}, source) and relay_realms != [],
         state_reporter: Keyword.get(opts, :state_reporter),
         relay_realms: MapSet.new(relay_realms),
         subscribers: %{}
       }}
    else
      {:error, {:durability_unsupported, _reason} = refusal} -> {:stop, refusal}
      {:error, :target_lock_unavailable} -> {:stop, :target_lock_unavailable}
      {:error, :orphan_cleanup_failed} -> {:stop, :orphan_cleanup_failed}
      {:error, reason} -> {:stop, {:source_error, reason}}
    end
  end

  defp startup_lease(nil, _key), do: {:ok, nil}
  defp startup_lease(owner, key), do: ReleaseGate.acquire(owner, key)
  defp startup_complete(nil, _lease, _key), do: :ok
  defp startup_complete(owner, lease, key), do: ReleaseGate.complete(owner, lease, key, self())

  # Crash reports and `:sys.get_status/1` must never render the private key:
  # replace the identity's priv bytes in any formatted state. The read snapshot
  # only repeats the log, so it is left out.
  @impl GenServer
  def format_status(status) do
    Map.new(status, fn
      {:state, %{identity: %Identity{} = identity} = state} ->
        state = Map.delete(state, :snapshot)
        {:state, %{state | identity: %{identity | priv: :redacted}}}

      other ->
        other
    end)
  end

  @impl GenServer
  def handle_call(:session_context, _from, state) do
    {:reply, {state.identity, state.log.replica}, state}
  end

  def handle_call(:ready?, _from, %{persistence_fenced: true} = state),
    do: {:reply, {:error, :persistence_ambiguous}, state}

  def handle_call(:ready?, _from, state) do
    {:reply, :ok, state}
  end

  def handle_call(:op_ids, _from, state) do
    {:reply, state.log |> Log.op_ids() |> Enum.sort(), state}
  end

  def handle_call({:missing_for, have_ids}, _from, state) do
    {:reply, Sync.missing(state.log, MapSet.new(have_ids)), state}
  end

  def handle_call({:read_page, kind, have_ids, cursor}, _from, state) do
    snapshot = Map.get(state, :snapshot)
    {reply, snapshot} = build_read_page(state.log, snapshot, kind, have_ids, cursor)
    {:reply, reply, Map.put(state, :snapshot, snapshot)}
  end

  def handle_call(:state_report, _from, %{state_reporter: nil} = state) do
    {:reply, {:error, :read_only}, state}
  end

  def handle_call(:state_report, _from, %{state_reporter: reporter} = state) do
    {:reply, {:ok, reporter.report(state.log)}, state}
  end

  def handle_call({:subscribe, subscriber}, _from, state) do
    subscribers =
      Map.put_new_lazy(state.subscribers, subscriber, fn ->
        %{monitor: Process.monitor(subscriber), outstanding_generation: nil}
      end)

    {:reply, {:ok, availability(state.log)}, %{state | subscribers: subscribers}}
  end

  def handle_call({:unsubscribe, subscriber}, _from, state) do
    {entry, subscribers} = Map.pop(state.subscribers, subscriber)

    if entry do
      Process.demonitor(entry.monitor, [:flush])
    end

    {:reply, :ok, %{state | subscribers: subscribers}}
  end

  def handle_call({:acknowledge, subscriber, generation}, _from, state) do
    case Map.fetch(state.subscribers, subscriber) do
      {:ok, %{outstanding_generation: ^generation} = entry} ->
        latest = availability(state.log)
        reply = if latest.generation > generation, do: latest, else: nil
        entry = %{entry | outstanding_generation: nil}
        subscribers = Map.put(state.subscribers, subscriber, entry)
        {:reply, {:ok, reply}, %{state | subscribers: subscribers}}

      _other ->
        {:reply, {:ok, nil}, state}
    end
  end

  def handle_call({:drain_release, _owner}, _from, %{persistence_fenced: true} = state),
    do: {:reply, {:error, :persistence_ambiguous}, state}

  def handle_call(:prove_courier_durability, _from, state) do
    with :ok <- courier_open(state),
         :ok <- prove_courier_path(state) do
      {:reply, :ok, %{state | courier_durability_proven: true}}
    else
      {:error, :persistence_ambiguous} ->
        {:reply, {:error, :persistence_ambiguous}, fence(state)}

      {:error, reason} ->
        {:reply, {:error, reason}, state}
    end
  end

  def handle_call(:served_snapshot, _from, state) do
    with :ok <- courier_open(state), {:ok, token} <- snapshot_token(state) do
      {:reply, {:ok, %{log: state.log, token: token}}, state}
    else
      {:error, reason} -> {:reply, {:error, reason}, state}
    end
  end

  def handle_call(:courier_snapshot, _from, state) do
    with :ok <- courier_open(state),
         true <- state.courier_durability_proven,
         {:ok, token} <- snapshot_token(state) do
      {:reply, {:ok, %{log: state.log, token: token}}, state}
    else
      false -> {:reply, {:error, :durability_not_proven}, state}
      {:error, reason} -> {:reply, {:error, reason}, state}
    end
  end

  def handle_call({:courier, op, token}, _from, state) do
    with :ok <- courier_open(state),
         {:ok, current} <- snapshot_token(state),
         :ok <- courier_shape(state.log, op),
         :ok <- match_review(token, current, op),
         {:ok, candidate, report, outcome} <- courier_candidate(state.log, op),
         :ok <- courier_write_proven(state, outcome),
         {:ok, digest} <- courier_digest(candidate),
         true <- digest == token.candidate_digest,
         :ok <- courier_bounds(state, op, outcome, candidate) do
      case persist_courier(outcome, candidate, report, state) do
        {:reply, {:ok, _}, next} ->
          receipt = Map.merge(availability(candidate), %{reference_id: op.id, outcome: outcome})
          {:reply, {:ok, receipt}, next}

        refusal ->
          refusal
      end
    else
      false -> {:reply, {:error, :invalid_courier_review}, state}
      {:error, {:relay_bounds, reason}} -> relay_refused(reason, "courier", state)
      {:error, reason} -> {:reply, {:error, reason}, state}
    end
  end

  def handle_call({:drain_release, owner}, _from, state) do
    if state.release_owner == owner and not ReleaseGate.accepting?(owner),
      do:
        {:reply,
         {:ok, %{holder: self(), source: state.source, pub: state.identity.pub, log: state.log}},
         state},
      else: {:reply, {:error, :release_closed}, state}
  end

  def handle_call({:relay, peer_realm, op, admission}, _from, %{release_owner: owner} = state)
      when owner != nil do
    if ReleaseGate.accepting?(owner),
      do: relay_owned(peer_realm, op, admission, state),
      else: {:reply, {:error, :release_closed}, state}
  end

  def handle_call({:relay, peer_realm, op, admission}, _from, state),
    do: relay_owned(peer_realm, op, admission, state)

  # Runs before the review is matched: `Op.valid?/1` and `Sync.deliver/2` can
  # raise on a malformed struct. An operation stored exactly is present and
  # answers as before; anything else must survive the socket's round trip.
  defp courier_shape(log, %Op{} = op) do
    cond do
      Map.get(log.ops, op.id) === op -> :ok
      match?({:ok, _, _}, RelayBounds.wire_round_trip(op)) -> :ok
      true -> bounds({:error, :op_unencodable})
    end
  end

  defp courier_shape(_log, _term), do: bounds({:error, :op_unencodable})

  # A present operation writes nothing and answers as before. A delivered one
  # meets the size limit on every holder and, on a relay-enabled holder, the
  # boot-time block and the same storage caps as a relay.
  defp courier_bounds(_state, _op, :present, _candidate), do: :ok

  # Only a holder with relay realms is measured at boot, so a block implies one.
  defp courier_bounds(%{relay_blocked: true}, _op, :delivered, _candidate),
    do: bounds({:error, :stored_op_too_large})

  defp courier_bounds(state, op, :delivered, candidate) do
    with :ok <- bounds(RelayBounds.admit_op(op)) do
      if relay_enabled?(state),
        do: bounds(RelayBounds.candidate_check(state.log, candidate, state.wire_bytes)),
        else: :ok
    end
  end

  defp relay_enabled?(state),
    do: MapSet.size(state.relay_realms) > 0 or DemoAdmission.scoped?(elem(state.release_key, 1))

  # A present operation is answered from the served history. Nothing is written, so
  # it neither compares the file nor fences; the operator reads the file itself.
  defp persist_courier(:present, _candidate, report, state), do: {:reply, {:ok, report}, state}

  defp persist_courier(:delivered, candidate, report, state),
    do: persist_relay(candidate, report, state)

  defp courier_write_proven(_state, :present), do: :ok
  defp courier_write_proven(%{courier_durability_proven: true}, :delivered), do: :ok
  defp courier_write_proven(_state, _outcome), do: {:error, :durability_not_proven}

  defp courier_open(%{persistence_fenced: true}), do: {:error, :persistence_ambiguous}
  defp courier_open(%{release_owner: nil}), do: {:error, :unguarded_courier}
  defp courier_open(%{source: {:log, _}}), do: {:error, :unsupported_courier_source}

  defp courier_open(state) do
    if ReleaseGate.accepting?(state.release_owner), do: :ok, else: {:error, :release_closed}
  end

  defp prove_courier_path(%{courier_durability_proven: true}), do: :ok

  defp prove_courier_path(%{source: {:path, path}, durability: durability} = state) do
    result =
      bounded_persistence(
        fn -> Durability.rehearse_target_isolated(durability, path) end,
        path,
        write_context(state)
      )

    case result do
      :ok ->
        :ok

      {:error, _, :ambiguous} ->
        {:error, :persistence_ambiguous}

      {:error, reason, :unchanged}
      when reason in [:release_closed, :release_identity_changed, :persistence_ambiguous] ->
        {:error, reason}

      _ ->
        {:error, :durability_unsupported}
    end
  end

  defp snapshot_token(state) do
    with {:ok, digest} <- courier_digest(state.log) do
      {:ok,
       %{
         owner: state.release_owner,
         holder: self(),
         source: state.source,
         replica: state.log.replica,
         digest: digest
       }}
    end
  end

  defp courier_digest(log) do
    if map_size(log.ops) + length(log.quarantine) <= 4_000 and
         :erlang.external_size(log) <= 16 * 1024 * 1024 do
      bytes = :erlang.term_to_iovec(log, [:deterministic])

      if IO.iodata_length(bytes) <= 16 * 1024 * 1024,
        do: {:ok, :crypto.hash(:sha256, bytes)},
        else: {:error, :courier_history_budget}
    else
      {:error, :courier_history_budget}
    end
  end

  defp match_review(
         %{snapshot: snapshot, op_id: id, candidate_digest: digest} = token,
         current,
         %Op{} = op
       )
       when map_size(token) == 3 do
    cond do
      snapshot != current -> {:error, :stale_served_history}
      id != op.id or not Op.valid?(op) -> {:error, :invalid_courier_review}
      not is_binary(digest) or byte_size(digest) != 32 -> {:error, :invalid_courier_review}
      true -> :ok
    end
  end

  defp match_review(_, _, _), do: {:error, :invalid_courier_review}

  defp courier_candidate(log, op) do
    {candidate, report} = Sync.deliver(log, [op])

    cond do
      Map.get(log.ops, op.id) == op ->
        {:ok, log, report, :present}

      Map.get(candidate.ops, op.id) == op and report.accepted == [op.id] ->
        {:ok, candidate, report, :delivered}

      true ->
        {:error, :courier_delivery_refused}
    end
  end

  defp relay_owned(_realm, _op, _admission, %{persistence_fenced: true} = state),
    do: {:reply, {:error, :persistence_ambiguous}, state}

  defp relay_owned(peer_realm, op, admission, state) do
    cond do
      DemoAdmission.scoped?(elem(state.release_key, 1)) ->
        relay_scoped(peer_realm, op, admission, state)

      MapSet.member?(state.relay_realms, peer_realm) ->
        with :ok <- relay_admit(op, state),
             {log, report} = Sync.deliver(state.log, [op]),
             :ok <- bounds(RelayBounds.candidate_check(state.log, log, state.wire_bytes)) do
          persist_relay(log, report, state)
        else
          {:error, {:relay_bounds, reason}} -> relay_refused(reason, peer_realm, state)
        end

      true ->
        {:reply, {:error, :read_only}, state}
    end
  end

  # Runs once the realm is known to be allowed to relay. A replay of an
  # operation stored exactly writes nothing, so it answers as it did before
  # these bounds, on a blocked holder too. Anything else is refused by a block
  # and then measured. The comparison is strict: `1` and `1.0` are different
  # operations, and the second would write quarantine evidence. A term that is
  # not an operation is refused here, before anything reads its fields.
  defp relay_admit(%Op{} = op, state) do
    cond do
      Map.get(state.log.ops, op.id) === op -> :ok
      state.relay_blocked -> bounds({:error, :stored_op_too_large})
      true -> bounds(RelayBounds.admit_op(op))
    end
  end

  defp relay_admit(_term, _state), do: bounds({:error, :op_unencodable})

  defp relay_refused(reason, peer_realm, state) do
    realm =
      if not MapSet.member?(state.relay_realms, peer_realm) and is_binary(peer_realm) and
           String.starts_with?(peer_realm, DemoAdmission.prefix()),
         do: "demo-key",
         else: peer_realm

    Telemetry.execute(
      [:lattice, :carrier, :relay_refused],
      %{},
      %{reason: reason, peer_realm: realm, side: :server}
    )

    {:reply, {:error, reason}, state}
  end

  # Measured once at start for a relay-enabled holder. An operation the wire
  # cannot encode, or too large to share a page with an emitted cursor, blocks
  # relays (reads stay served); one only over the admission limit is reported
  # and still served.
  defp stored_op_report(_log, [], _route), do: false

  defp stored_op_report(log, _relay_realms, route) do
    sizes = Enum.map(log.ops, fn {id, op} -> {id, RelayBounds.encoded_size(op)} end)

    unservable =
      Enum.reject(sizes, fn {_id, size} -> fits?(size, RelayBounds.max_served_op_bytes()) end)

    oversized = Enum.reject(sizes, fn {_id, size} -> fits?(size, RelayBounds.max_op_bytes()) end)

    cond do
      unservable != [] ->
        Logger.error(
          "relay refused: instance #{inspect(route)} stores #{length(unservable)} " <>
            "operation(s) that cannot be served in a page: #{describe_ops(unservable)}"
        )

        Telemetry.execute(
          [:lattice, :carrier, :stored_op_too_large],
          %{count: length(unservable)},
          %{instance: route}
        )

        true

      oversized != [] ->
        Logger.warning(
          "instance #{inspect(route)} stores #{length(oversized)} operation(s) over the " <>
            "relay admission limit that still fit a page: #{describe_ops(oversized)}"
        )

        false

      true ->
        false
    end
  end

  defp fits?({:ok, size}, limit), do: size <= limit
  defp fits?(:unmeasured, _limit), do: false

  defp describe_ops(ops) do
    ops |> Enum.take(5) |> Enum.map_join(", ", &describe_op/1)
  end

  defp describe_op({id, {:ok, size}}), do: "#{id} (#{size} bytes)"
  defp describe_op({id, :unmeasured}), do: "#{id} (not encodable for the wire)"

  # Demo admission (row 621, demo scaffolding) covers this instance. Every realm
  # meets the durable ceiling measured from the log itself (on a demo slot the
  # lower slot limits, row 642); an admitted demo key also needs a live row
  # with budget left, and is charged the growth of the file its relay
  # persisted. That includes a structural quarantine entry (a bad signature)
  # as well as an accepted operation: the budget is what bounds the bytes one
  # key can add, so a write that reaches the disk is never free. A duplicate
  # or a rejected frame persists nothing and costs nothing. The row must be the
  # one the caller's session authenticated against: a relay queued here while
  # that row lapsed and the key was re-admitted is refused, not charged to the
  # replacement. On a demo slot the root is also checked against the exact
  # candidate, so the slot ceiling is a hard cap. Anything
  # else stays read_only, as without admission.
  defp relay_scoped(peer_realm, op, session_admission, state) do
    instance = elem(state.release_key, 1)
    manifest? = MapSet.member?(state.relay_realms, peer_realm)

    with {:ok, before} <- log_bytes(state.source),
         {:ok, admission} <-
           DemoAdmission.relay_check(
             instance,
             peer_realm,
             manifest?,
             session_admission,
             {before, map_size(state.log.ops) + length(state.log.quarantine)}
           ),
         :ok <- relay_admit(op, state),
         {log, report} = Sync.deliver(state.log, [op]),
         :ok <-
           admitted_candidate(instance, manifest?, peer_realm, admission, before, log, state.log),
         :ok <- bounds(RelayBounds.candidate_check(state.log, log, state.wire_bytes)) do
      case persist_relay(log, report, state) do
        {:reply, {:ok, report}, _next} = persisted when not manifest? ->
          charge_growth(peer_realm, admission, before, state.source)
          DemoAdmission.telemetry(:relay, relay_outcome(report))
          persisted

        {:reply, reply, %{unresolved: %{} = unresolved} = next} when not manifest? ->
          charge = {peer_realm, admission, before}
          {:reply, reply, %{next | unresolved: %{unresolved | charge: charge}}}

        result ->
          result
      end
    else
      {:error, {:relay_bounds, reason}} ->
        relay_refused(reason, peer_realm, state)

      {:error, reason} ->
        DemoAdmission.telemetry(:relay, reason)
        {:reply, {:error, :read_only}, state}
    end
  end

  defp bounds(:ok), do: :ok
  defp bounds({:error, reason}), do: {:error, {:relay_bounds, reason}}

  # An admitted relay is also checked against the exact bytes it would persist,
  # so one op can never carry the log past the admitted cutoff or its row past
  # the key budget. A manifest realm on a demo slot (the slot root, row 642) is
  # checked against the slot ceiling the same way; on any other instance a
  # manifest realm skips this check and nothing extra is serialized. An
  # unchanged candidate (a duplicate or a rejected op) writes nothing and is
  # not serialized.
  defp admitted_candidate(_instance, _manifest?, _realm, _admission, _before, log, log), do: :ok

  defp admitted_candidate({:demo_slot, _n} = instance, true, _realm, _admission, _before, log, _) do
    DemoAdmission.root_candidate_check(instance, candidate_size(log))
  end

  defp admitted_candidate(_instance, true, _realm, _admission, _before, _log, _current), do: :ok

  defp admitted_candidate(instance, false, realm, admission, before, log, _current) do
    DemoAdmission.candidate_check(instance, realm, admission, before, candidate_size(log))
  end

  defp candidate_size(log),
    do: {byte_size(Log.dump_bytes(log)), map_size(log.ops) + length(log.quarantine)}

  defp log_bytes({:path, path}) do
    case File.stat(path) do
      {:ok, %File.Stat{size: size}} -> {:ok, size}
      {:error, _reason} -> {:error, :unmeasured}
    end
  end

  defp log_bytes(_source), do: {:error, :unmeasured}

  # The admission is the row relay_check passed; a row replaced while the
  # write was in flight is not charged.
  defp charge_growth(peer_realm, admission, before, source) do
    case log_bytes(source) do
      {:ok, size} -> DemoAdmission.charge(peer_realm, admission, max(size - before, 0))
      {:error, _reason} -> :ok
    end
  end

  # A persisted relay reply also covers duplicates and rejected, quarantined
  # or pending ops; only a non-empty accepted list reports :accepted.
  defp relay_outcome(%{accepted: [_ | _]}), do: :accepted
  defp relay_outcome(_report), do: :not_accepted

  @impl GenServer
  def handle_info({:DOWN, monitor, :process, subscriber, _reason}, state) do
    subscribers =
      case Map.fetch(state.subscribers, subscriber) do
        {:ok, %{monitor: ^monitor}} -> Map.delete(state.subscribers, subscriber)
        _other -> state.subscribers
      end

    {:noreply, %{state | subscribers: subscribers}}
  end

  def handle_info(:recover_fence, %{persistence_fenced: true, source: {:path, path}} = state) do
    # A closed or invalid release stays fenced, and the retries end with it.
    if state.release_owner == nil or ReleaseGate.accepting?(state.release_owner),
      do: {:noreply, recover(state, path)},
      else: {:noreply, state}
  end

  def handle_info(:recover_fence, state), do: {:noreply, state}

  # The only way into the fenced state, and the only place a proof is first scheduled.
  defp fence(%{persistence_fenced: true} = state), do: state

  defp fence(state) do
    _ = fence_write(write_context(state))

    Logger.error(
      "persistence fenced: instance #{inspect(elem(state.release_key, 1))} refuses writes " <>
        "until it proves its storage again"
    )

    schedule_recovery(%{state | persistence_fenced: true}, recovery_initial_ms())
  end

  defp schedule_recovery(state, delay) do
    Process.send_after(self(), :recover_fence, delay)
    %{state | recovery_delay_ms: delay}
  end

  defp recover(state, path) do
    with {:ok, held} <- prove_storage(state, path),
         :ok <- unfence_write(state) do
      recovered(state, held)
    else
      _refusal ->
        schedule_recovery(state, min(state.recovery_delay_ms * 2, recovery_max_ms()))
    end
  end

  # Orphans go first: unlinking a killed worker's temporary file means its
  # rename, if it has not run yet, can no longer replace what is compared here.
  defp prove_storage(%{log: served, unresolved: unresolved, durability: durability} = state, path) do
    candidate = unresolved && unresolved.log

    result =
      bounded_persistence(
        fn ->
          with :ok <- Durability.cleanup_orphaned_temps(path),
               {:ok, held, log} <- disk_holds(path, served, candidate),
               :ok <- Durability.rehearse_target(durability, path),
               :ok <- compare_disk(path, log) do
            {:ok, held}
          end
        end,
        path,
        %{write_context(state) | lease: :holder_recovery}
      )

    case result do
      {:ok, held} -> {:ok, held}
      _refusal -> :error
    end
  end

  defp disk_holds(path, served, candidate) do
    cond do
      compare_disk(path, served) == :ok -> {:ok, :served, served}
      candidate != nil and compare_disk(path, candidate) == :ok -> {:ok, :candidate, candidate}
      true -> {:error, :disk_history_diverged}
    end
  end

  # The gate is asked by the holder itself: only its recorded identity may unfence.
  defp unfence_write(%{release_owner: nil}), do: :ok

  defp unfence_write(state),
    do: ReleaseGate.unfence_writes(state.release_owner, state.release_key)

  defp recovered(state, held) do
    Logger.info(
      "persistence recovered: instance #{inspect(elem(state.release_key, 1))} accepts writes"
    )

    state = adopt(state, held)
    %{state | persistence_fenced: false, unresolved: nil, courier_durability_proven: true}
  end

  # The unresolved write is on disk, durably now: serve it, tell subscribers and
  # charge the admitted key that asked for it.
  defp adopt(%{unresolved: %{log: log, charge: charge}} = state, :candidate) do
    state = serve(state, log)

    case charge do
      {peer_realm, admission, before} ->
        charge_growth(peer_realm, admission, before, state.source)

      nil ->
        :ok
    end

    state
  end

  defp adopt(state, :served), do: state

  defp serve(state, log) do
    subscribers = notify_subscribers(state.subscribers, availability(log))
    wire_bytes = RelayBounds.wire_bytes_after(state.log, log, state.wire_bytes)
    # Dropping the snapshot releases the replaced log before the next read.
    %{
      state
      | log: log,
        wire_bytes: wire_bytes,
        subscribers: subscribers,
        snapshot: nil,
        disk_stamp: nil
    }
  end

  defp build_read_page(log, snapshot, kind, have_ids, cursor) do
    if is_list(have_ids) and Enum.all?(have_ids, &is_binary/1) do
      snapshot = snapshot |> read_snapshot(log) |> prepare_snapshot(kind)
      have = have_ids |> Enum.uniq() |> Enum.sort()
      token = %{"version" => 1, "snapshot" => Map.fetch!(snapshot.digests, kind)}
      token = if kind == :pull, do: Map.put(token, "have", page_digest(have)), else: token
      entries = page_entries(snapshot, kind, have)

      reply =
        with {:ok, offset} <- page_offset(cursor, token, entries, kind) do
          fill_read_page(Enum.drop(entries, offset), kind, token, offset, [], 0)
        end

      {reply, snapshot}
    else
      {{:error, :malformed}, snapshot}
    end
  end

  # Matched on the log value itself, so a snapshot never answers for another one.
  # On the unchanged term the comparison is constant time.
  defp read_snapshot(%{log: held} = snapshot, log) when held === log, do: snapshot

  defp read_snapshot(_snapshot, log) do
    %{log: log, ids: log |> Log.op_ids() |> Enum.sort(), digests: %{}, topo: nil}
  end

  # Each part is built by the first read that needs it: only a pull sorts the DAG.
  defp prepare_snapshot(%{log: log, ids: ids} = snapshot, kind) do
    digests =
      Map.put_new_lazy(snapshot.digests, kind, fn ->
        page_digest({:carrier_page_v1, kind, log.replica, ids})
      end)

    topo = if kind == :pull, do: snapshot.topo || Log.topo_ops(log), else: snapshot.topo
    %{snapshot | digests: digests, topo: topo}
  end

  defp page_entries(%{ids: ids}, :frontier, _have), do: ids
  defp page_entries(%{topo: topo}, :pull, []), do: topo

  # The same filter as `Sync.missing/2`, over the kept ordering.
  defp page_entries(%{topo: topo}, :pull, have) do
    have = MapSet.new(have)
    Enum.reject(topo, &MapSet.member?(have, &1.id))
  end

  defp page_offset(nil, _token, _entries, _kind), do: {:ok, 0}

  defp page_offset(cursor, token, entries, kind) when is_map(cursor) do
    offset = Map.get(cursor, "offset")
    after_id = Map.get(cursor, "after")

    cond do
      byte_size(Jason.encode!(cursor)) > @cursor_byte_budget or
          Enum.sort(Map.keys(cursor)) != Enum.sort(["offset", "after" | Map.keys(token)]) ->
        {:error, :malformed_cursor}

      cursor["version"] != 1 or not is_integer(offset) or offset <= 0 or
        not sized_binary?(after_id, 43) or not sized_binary?(cursor["snapshot"], 64) or
          (kind == :pull and not sized_binary?(cursor["have"], 64)) ->
        {:error, :malformed_cursor}

      Map.take(cursor, Map.keys(token)) != token ->
        {:error, :stale_cursor}

      offset > length(entries) or page_entry_id(Enum.at(entries, offset - 1), kind) != after_id ->
        {:error, :malformed_cursor}

      true ->
        {:ok, offset}
    end
  end

  defp page_offset(_cursor, _token, _entries, _kind), do: {:error, :malformed_cursor}

  defp sized_binary?(value, size), do: is_binary(value) and byte_size(value) == size

  defp fill_read_page([], kind, _token, _offset, encoded, _bytes) do
    {:ok, page_reply(kind, Enum.reverse(encoded), nil)}
  end

  defp fill_read_page([entry | remaining], kind, token, offset, encoded, bytes) do
    # A persisted op naming an atom outside the closed wire vocabulary, or one the encoder
    # raises on, is not served: no peer would admit its frame. The whole read is refused
    # rather than omitting the op, which would silently strand its descendants as pending
    # on the client.
    with {:ok, value, value_bytes} <- page_value(kind, entry) do
      count = length(encoded) + 1
      candidate_bytes = bytes + value_bytes
      cursor = page_cursor(token, offset + count, page_entry_id(entry, kind))
      next_cursor = if remaining == [], do: nil, else: cursor

      size =
        byte_size(Jason.encode!(page_reply(kind, [], next_cursor))) + candidate_bytes + count - 1

      cond do
        size <= @read_frame_budget ->
          fill_read_page(remaining, kind, token, offset, [value | encoded], candidate_bytes)

        encoded == [] ->
          # A single oversized op cannot fit any page. Emit it once rather than loop
          # on an empty continuation; clients retain their explicit frame refusal.
          {:ok, page_reply(kind, [value], next_cursor)}

        true ->
          previous_id = if kind == :pull, do: hd(encoded)["id"], else: hd(encoded)
          cursor = page_cursor(token, offset + count - 1, previous_id)
          {:ok, page_reply(kind, Enum.reverse(encoded), cursor)}
      end
    end
  end

  defp page_value(:pull, %Op{} = op), do: RelayBounds.encode_checked(op)
  defp page_value(:frontier, id), do: {:ok, id, byte_size(Jason.encode!(id))}

  defp page_reply(kind, entries, cursor) do
    reply =
      if kind == :pull,
        do: %{"type" => "ops", "ops" => entries},
        else: %{"type" => "frontier_result", "ids" => entries}

    if cursor, do: Map.put(reply, "next_cursor", cursor), else: reply
  end

  defp page_cursor(token, offset, after_id) do
    Map.merge(token, %{"offset" => offset, "after" => after_id})
  end

  defp page_entry_id(%Op{id: id}, :pull), do: id
  defp page_entry_id(id, :frontier), do: id

  defp page_digest(term) do
    :crypto.hash(:sha256, :erlang.term_to_binary(term)) |> Base.encode16(case: :lower)
  end

  defp unwrap_identity(%Secret{} = secret), do: Secret.unwrap(secret)
  defp unwrap_identity(identity), do: identity

  defp load_source({:log, %Log{} = log}), do: {:ok, log}
  defp load_source({:path, path}) when is_binary(path), do: restore_path(path)
  defp load_source(_source), do: {:error, :invalid_source}

  @doc false
  @spec restore_path(Path.t()) :: {:ok, Log.t()} | {:error, term()}
  def restore_path(path) when is_binary(path) do
    with :ok <- cleanup_startup_temps(path),
         :ok <- preload_lattice_core(),
         {:ok, %Log{} = log} <- Log.restore(path),
         :ok <- validate_log(log) do
      {:ok, log}
    end
  end

  # The startup proof of a relay-enabled path, shared with release preflight.
  @doc false
  @spec rehearse_path(Path.t(), Log.t(), module()) ::
          :ok
          | {:error,
             :disk_encoding_drift
             | :target_lock_unavailable
             | {:durability_unsupported, term()}}
  def rehearse_path(path, log, durability) do
    case Durability.with_target_lock(
           path,
           fn ->
             with :ok <- verify_round_trip(path, log) do
               Durability.rehearse_target(durability, path)
             end
           end,
           retries: 3
         ) do
      :ok -> :ok
      {:error, {__MODULE__, :disk_encoding_drift}} -> {:error, :disk_encoding_drift}
      {:error, {Durability, :target_lock_aborted}} -> {:error, :target_lock_unavailable}
      {:error, reason} -> {:error, {:durability_unsupported, reason}}
    end
  end

  defp cleanup_startup_temps(path) do
    case Durability.with_target_lock(
           path,
           fn -> Durability.cleanup_orphaned_temps(path) end,
           retries: 3
         ) do
      {:error, {Durability, :target_lock_aborted}} -> {:error, :target_lock_unavailable}
      {:error, {:orphan_cleanup_failed, _path, _reason}} -> {:error, :orphan_cleanup_failed}
      result -> result
    end
  end

  # Nothing to write, but the answer still says the served log is durable.
  defp persist_relay(log, report, %{log: log, source: {:path, path}} = state),
    do: acknowledge_present(path, report, state)

  defp persist_relay(log, report, %{log: log} = state) do
    {:reply, {:ok, report}, state}
  end

  defp persist_relay(log, report, %{source: {:path, path}} = state) do
    case bounded_atomic_dump(log, path, state) do
      :ok ->
        {:reply, {:ok, report}, %{serve(state, log) | unresolved: nil}}

      {:error, reason, disposition} ->
        persistence_refusal(reason, disposition, log, state)

      {:error, reason} ->
        persistence_refusal(reason, :ambiguous, log, state)
    end
  end

  # One full comparison after a write settles it; later answers only check that
  # the file is the one compared, so repeated duplicates stay cheap. The stamp is
  # read before the comparison, so a change after it is seen by the next answer.
  # Both reads run in the bounded worker: a stalled volume cannot hold the holder.
  defp acknowledge_present(path, report, %{log: log, disk_stamp: proven} = state) do
    holder = self()
    ref = make_ref()

    check = fn ->
      stamp = disk_stamp(path)

      with :ok <- if(stamp != nil and stamp == proven, do: :ok, else: disk_matches(path, log)) do
        send(holder, {ref, stamp})
        :ok
      end
    end

    # The worker sends the stamp before its result, so it is already here.
    result = bounded_persistence(check, path, write_context(state))

    stamp =
      receive do
        {^ref, stamp} -> stamp
      after
        0 -> nil
      end

    case result do
      :ok -> {:reply, {:ok, report}, %{state | disk_stamp: stamp}}
      {:error, reason, disposition} -> persistence_refusal(reason, disposition, log, state)
    end
  end

  # Nothing was written, but no later write can succeed: the gate has fenced this
  # key, or the file is not the served log. Health must say so, and no candidate
  # is recorded for recovery to adopt.
  defp persistence_refusal(reason, :unchanged, _log, state)
       when reason in [:persistence_ambiguous, :disk_history_diverged],
       do: {:reply, {:error, {:persistence_failed, reason}}, fence(state)}

  defp persistence_refusal({__MODULE__, :disk_unreadable}, :unchanged, _log, state),
    do: {:reply, {:error, {:persistence_failed, :durability_unsupported}}, fence(state)}

  defp persistence_refusal(reason, :unchanged, _log, state),
    do: {:reply, {:error, {:persistence_failed, reason}}, state}

  defp persistence_refusal(reason, _disposition, log, state) do
    state = fence(%{state | unresolved: %{log: log, charge: nil}})
    {:reply, {:error, {:persistence_failed, reason}}, state}
  end

  defp bounded_atomic_dump(log, path, %{durability: durability} = state) do
    bounded_persistence(
      fn ->
        with :ok <- disk_matches(path, state.log),
             {:ok, temp_path} <- Durability.secure_temp(path) do
          try do
            # The file can change after the comparison, so a failure before the
            # replacement compares it again and reports that first.
            with {:error, reason, :unchanged} <- atomic_dump(log, path, temp_path, durability),
                 :ok <- disk_matches(path, state.log),
                 do: {:error, reason}
          after
            _ = File.rm(temp_path)
          end
        end
      end,
      path,
      write_context(state)
    )
  end

  # File times have one-second resolution, so an edit in place soon after the last
  # change can leave them equal. A file changed that recently has no stamp and is
  # compared in full; once it is older, any later change moves its change time.
  defp disk_stamp(path) do
    now = System.os_time(:second)

    with {:ok, info} <- :file.read_file_info(path, [:raw, time: :posix]),
         stat = File.Stat.from_record(info),
         true <- max(stat.mtime, stat.ctime) < now - 1 do
      {stat.type, stat.major_device, stat.inode, stat.size, stat.mtime, stat.ctime}
    else
      _missing_or_recent -> nil
    end
  end

  # Compare exact deterministic dump bytes before replacement. This is linear
  # serialization/IO, not a cryptographic replay on every participant relay.
  # Read at most the expected dump length plus one byte, including corrupt files.
  # An unreadable file is not a diverged one. The tag keeps it apart from an
  # adapter error of the same name.
  defp disk_matches(path, log) do
    case compare_disk(path, log) do
      :ok -> :ok
      {:error, :mismatch} -> {:error, :disk_history_diverged}
      {:error, {:unreadable, _reason}} -> {:error, {__MODULE__, :disk_unreadable}}
    end
  end

  # `:file.open/2` takes the binary path as raw bytes, so a valid filesystem
  # path that is not UTF-8 is compared rather than raised on.
  defp compare_disk(path, log) do
    expected = Log.dump_bytes(log)

    with {:ok, file} <- :file.open(path, [:read, :binary, :raw]) do
      try do
        case :file.read(file, byte_size(expected) + 1) do
          {:ok, ^expected} -> :ok
          {:error, reason} -> {:error, {:unreadable, reason}}
          _other -> {:error, :mismatch}
        end
      after
        :file.close(file)
      end
    else
      {:error, reason} -> {:error, {:unreadable, reason}}
    end
  end

  defp bounded_persistence(fun, path, context) do
    caller = self()
    ref = make_ref()

    {pid, monitor} =
      spawn_monitor(fn ->
        worker = self()
        spawn(fn -> watch_persistence_owner(caller, worker) end)

        result = owned_persistence(fun, path, context)
        send(caller, {ref, result})
      end)

    receive do
      {^ref, result} ->
        Process.demonitor(monitor, [:flush])
        result

      {:DOWN, ^monitor, :process, ^pid, reason} ->
        {:error, {:persistence_worker_exit, reason}, :ambiguous}
    after
      persistence_timeout_ms() ->
        _ = fence_write(context)
        Process.exit(pid, :kill)

        receive do
          {:DOWN, ^monitor, :process, ^pid, _} -> :ok
        after
          250 -> :ok
        end

        receive do
          {^ref, _} -> :ok
        after
          0 -> :ok
        end

        _ = Durability.bounded_cleanup_orphaned_temps(path, @orphan_cleanup_timeout_ms)
        {:error, :persistence_timeout, :ambiguous}
    end
  end

  defp write_context(state),
    do: %{
      owner: state.release_owner,
      key: state.release_key,
      holder: self(),
      lease: :holder_write
    }

  defp fence_write(%{owner: nil}), do: :ok
  defp fence_write(context), do: ReleaseGate.fence_writes(context.owner, context.key)

  defp begin_write(%{owner: nil}), do: {:ok, nil}

  defp begin_write(context),
    do: ReleaseGate.acquire(context.owner, {context.lease, context.key, context.holder})

  defp authorize_write(context, lease) do
    cond do
      not Process.alive?(context.holder) -> {:error, :release_identity_changed}
      context.owner == nil -> :ok
      true -> ReleaseGate.authorize_write(context.owner, lease)
    end
  end

  defp finish_write(%{owner: nil}, _lease), do: :ok
  defp finish_write(context, lease), do: ReleaseGate.finish(context.owner, lease)

  defp owned_persistence(fun, path, context) do
    with {:ok, lease} <- begin_write(context) do
      result =
        try do
          result =
            Durability.with_target_lock(path, fn ->
              with :ok <- authorize_write(context, lease), do: fun.()
            end)

          case result do
            {:error, reason} -> {:error, reason, :unchanged}
            other -> other
          end
        catch
          kind, reason -> {:error, {:persistence_exception, kind, reason}, :ambiguous}
        end

      case result do
        {:error, _, :ambiguous} -> fence_write(context)
        _ -> :ok
      end

      case finish_write(context, lease) do
        :ok ->
          result

        _ ->
          _ = fence_write(context)
          {:error, :release_closed, :ambiguous}
      end
    else
      {:error, reason} -> {:error, reason, :unchanged}
    end
  end

  # The worker is unlinked so its failure cannot kill the holder. Its guardian
  # still terminates it if the holder dies during a filesystem operation.
  defp watch_persistence_owner(owner, worker) do
    owner_monitor = Process.monitor(owner)
    worker_monitor = Process.monitor(worker)

    receive do
      {:DOWN, ^owner_monitor, :process, ^owner, _} -> Process.exit(worker, :kill)
      {:DOWN, ^worker_monitor, :process, ^worker, _} -> :ok
    end
  end

  # Persist-before-ack: write, sync the file, atomically rename, then sync
  # the containing directory. Only a fully synced sequence acknowledges.
  defp atomic_dump(log, path, temp_path, durability) do
    with {:ok, %File.Stat{type: :regular, mode: mode}} <- File.stat(path),
         :ok <- Log.dump(log, temp_path),
         :ok <- File.chmod(temp_path, Bitwise.band(mode, 0o777)),
         :ok <- durability.sync_file(temp_path) do
      with :ok <- durability.rename(temp_path, path),
           :ok <- durability.sync_directory(Path.dirname(path)) do
        :ok
      else
        {:error, reason} -> {:error, reason, :ambiguous}
      end
    else
      {:error, reason} -> {:error, reason, :unchanged}
      {:ok, %File.Stat{}} -> {:error, :invalid_served_log, :unchanged}
    end
  end

  # Only relay-enabled path holders persist, so only they must prove the
  # durability sequence before serving. Every relay compares the file with
  # `Log.dump_bytes/1` of the in-memory log, so a file that does not
  # re-serialize to its own bytes would boot ready and refuse every write;
  # refuse that boot instead. The comparison runs under the same target lock
  # as the rehearsal so no writer can change the file between the two.
  defp rehearse_durability({:path, path}, [_realm | _realms], log, durability),
    do: rehearse_path(path, log, durability)

  defp rehearse_durability(_source, _relay_realms, _log, _durability), do: :ok

  # A file the service cannot read is a durability failure, not drift. Drift is
  # tagged with this module so an adapter error of the same name stays a
  # durability failure.
  defp verify_round_trip(path, log) do
    case compare_disk(path, log) do
      :ok -> :ok
      {:error, :mismatch} -> {:error, {__MODULE__, :disk_encoding_drift}}
      {:error, {:unreadable, reason}} -> {:error, reason}
    end
  end

  defp availability(log) do
    frontier = log |> Log.frontier() |> Enum.sort()

    %{
      generation: Log.size(log) + length(Log.quarantine(log)),
      frontier: Enum.take(frontier, @frontier_limit),
      frontier_truncated: length(frontier) > @frontier_limit
    }
  end

  defp notify_subscribers(subscribers, availability) do
    holder = self()

    Map.new(subscribers, fn
      {subscriber, %{outstanding_generation: nil} = entry} ->
        send(subscriber, {:lattice_carrier_ops_available, holder, availability})
        {subscriber, %{entry | outstanding_generation: availability.generation}}

      subscriber_entry ->
        subscriber_entry
    end)
  end

  defp preload_lattice_core do
    :lattice_core
    |> Application.spec(:modules)
    |> List.wrap()
    |> Enum.reduce_while(:ok, fn module, :ok ->
      case Code.ensure_loaded(module) do
        {:module, ^module} -> {:cont, :ok}
        {:error, reason} -> {:halt, {:error, {:module_load_failed, module, reason}}}
      end
    end)
  end

  defp persistence_timeout_ms do
    case Application.get_env(
           :lattice_carrier_server,
           :persistence_timeout_ms,
           @default_persistence_timeout_ms
         ) do
      timeout when is_integer(timeout) and timeout > 0 -> timeout
      _invalid -> @default_persistence_timeout_ms
    end
  end

  defp recovery_initial_ms,
    do: positive_env(:fence_recovery_initial_ms, @default_fence_recovery_initial_ms)

  defp recovery_max_ms,
    do: positive_env(:fence_recovery_max_ms, @default_fence_recovery_max_ms)

  defp positive_env(key, default) do
    case Application.get_env(:lattice_carrier_server, key, default) do
      value when is_integer(value) and value > 0 -> value
      _invalid -> default
    end
  end

  @doc false
  @spec relay_call_timeout_ms() :: pos_integer()
  def relay_call_timeout_ms do
    persistence_timeout_ms() + @orphan_cleanup_timeout_ms + @relay_call_slack_ms
  end

  @doc false
  @spec validate_log(Log.t()) :: :ok | {:error, :invalid_log_structure}
  def validate_log(%Log{
        replica: replica,
        ops: ops,
        referenced: %MapSet{} = referenced,
        quarantine: quarantine
      })
      when is_binary(replica) and byte_size(replica) > 0 and is_map(ops) and is_list(quarantine) do
    expected_referenced =
      Enum.reduce(ops, MapSet.new(), fn {_id, op}, acc ->
        MapSet.union(acc, MapSet.new(op.deps))
      end)

    valid_ops? =
      Enum.all?(ops, fn
        {id, %Op{id: op_id, replica: ^replica, deps: deps} = op} when is_binary(id) ->
          op_id == id and is_list(deps) and Enum.all?(deps, &Map.has_key?(ops, &1)) and
            Op.valid?(op)

        _invalid ->
          false
      end)

    with true <- valid_ops?,
         true <- MapSet.equal?(referenced, expected_referenced),
         {:ok, _verified} <-
           Log.verified_quarantine(%Log{
             replica: replica,
             ops: ops,
             referenced: referenced,
             quarantine: quarantine
           }) do
      :ok
    else
      _invalid -> {:error, :invalid_log_structure}
    end
  rescue
    _error -> {:error, :invalid_log_structure}
  end

  def validate_log(_invalid), do: {:error, :invalid_log_structure}
end
