defmodule LatticeCarrierServer.WebSocket do
  @moduledoc """
  Authenticated carrier transport with snapshot-bound, byte-budgeted read pages.

  The relay admits only an operation that fits one pull page with its envelope
  and a full-length cursor (`LatticeCarrierServer.RelayBounds.max_op_bytes/0`),
  so an accepted operation is always servable. An oversized page is emitted once
  only for an operation stored before that limit, or on a holder with no relay
  realms, and stays unsyncable to clients enforcing the 64,000-byte frame
  budget. Pagination does not raise that limit or change operation verification
  or semantic authority.

  Each connection has a read budget: a burst of 4,096 Holder-backed reads
  (`frontier`, `pull`, `state`), refilled at 200 a second. A read past it
  answers `rate_limited` without a Holder call, and the same message succeeds
  once the bucket refills.

  Where configured, row 703 bounds the authenticated connections and the reads of
  one peer across its sockets (`LatticeCarrierServer.PeerBounds`). A challenge past the
  connection bound answers `unavailable` and the socket stays as it was, so an
  unauthenticated one ends at its authentication deadline.
  """

  @behaviour :cowboy_websocket

  alias Lattice.Carrier.{Session, Telemetry, Wire}
  alias LatticeCarrierServer.{DemoAdmission, Holder, PeerBounds, ProbeRealm, RelayBudget, Source}

  @max_frame_size 64_000
  @availability_coalesce_ms 50
  @authentication_timeout_ms 5_000
  @authenticated_idle_timeout_ms 120_000
  @probe_session_ms 30_000
  @probe_types ["frontier", "pull"]
  @read_types ["frontier", "pull", "state"]
  @probe_refused_types ["carrier_challenge", "relay", "subscribe", "unsubscribe", "state"]
  # A client reads at most 1,024 pages per call, so one advertise and one pull
  # stay within half the burst.
  @read_burst_capacity 4_096
  @read_refill_tokens_per_second 200
  @read_token_units 1_000
  @read_capacity_units @read_burst_capacity * @read_token_units
  @read_refill_units_per_millisecond div(
                                       @read_refill_tokens_per_second * @read_token_units,
                                       1_000
                                     )
  # Match the existing 120-per-10-second server budget: one connection may drain a
  # 120-op outbox immediately, then is held to 12 relay frames/s. A second budget
  # of the same size is counted per (instance, realm) in `RelayBudget`, so a
  # reconnect does not restore it; neither is a peer-level or IP-level cap.
  @relay_burst_capacity 120
  @relay_refill_tokens_per_second 12
  @relay_token_units 1_000
  @relay_capacity_units @relay_burst_capacity * @relay_token_units
  @relay_refill_units_per_millisecond div(
                                        @relay_refill_tokens_per_second * @relay_token_units,
                                        1_000
                                      )

  @spec authentication_timeout_ms() :: pos_integer()
  def authentication_timeout_ms, do: @authentication_timeout_ms

  @spec authenticated_idle_timeout_ms() :: pos_integer()
  def authenticated_idle_timeout_ms, do: @authenticated_idle_timeout_ms

  @impl :cowboy_websocket
  def init(req, state) do
    {:cowboy_websocket, req, Map.put(state, :source, Source.of(req)),
     %{idle_timeout: @authenticated_idle_timeout_ms, max_frame_size: @max_frame_size}}
  end

  @impl :cowboy_websocket
  def websocket_init(state) do
    deadline = start_authentication_deadline()
    nonce_frame = Session.nonce_frame(wire_version: Wire.version())

    {:reply, {:text, Jason.encode!(nonce_frame)},
     state
     |> Map.merge(deadline)
     |> Map.put(:server_nonce, nonce_frame["nonce"])
     |> Map.put(:relay_token_units, @relay_capacity_units)
     |> Map.put(:relay_refilled_at_ms, System.monotonic_time(:millisecond))}
  end

  @impl :cowboy_websocket
  def websocket_handle({:text, text}, state) do
    result =
      case Jason.decode(text) do
        {:ok, %{"type" => "carrier_challenge"} = challenge} ->
          if Map.get(state, :probe?, false),
            do: refuse_probe("carrier_challenge", state),
            else: authenticate(challenge, state)

        {:ok, %{"type" => type} = message} ->
          authenticated_message(type, message, state)

        _other ->
          {%{type: "error", reason: "malformed"}, state}
      end

    case result do
      # A challenge handled after the authentication deadline ends the socket
      # exactly as the deadline message would, with no frame.
      {:stop, state} ->
        {:stop, state}

      # A failed challenge ends the socket after its coarse error frame, so one
      # connection cannot spend unbounded Holder calls and signature checks.
      {:close, reply, state} ->
        {:reply, [{:text, Jason.encode!(reply)}, {:close, 1008, "unauthenticated"}], state}

      {reply, state} ->
        {:reply, {:text, Jason.encode!(reply)}, state}
    end
  end

  def websocket_handle(_frame, state) do
    {:reply, {:text, Jason.encode!(%{type: "error", reason: "unsupported_frame"})}, state}
  end

  @impl :cowboy_websocket
  def websocket_info(
        {:lattice_carrier_ops_available, holder, availability},
        %{subscribed?: true, subscription_holder: holder} = state
      ) do
    if demo_session_lapsed?(state) do
      {_reply, state} = expire_demo_session(state)
      {:ok, state}
    else
      {:ok, queue_availability(state, acknowledge_availability(holder, availability))}
    end
  end

  # A demo row can lapse or be replaced inside the coalescing window, so
  # liveness is checked again at flush: a lapsed session discards the queued
  # hint together with its authentication and subscription.
  def websocket_info(:flush_ops_available, state) do
    if demo_session_lapsed?(state) do
      {_reply, state} = expire_demo_session(state)
      {:ok, state}
    else
      flush_availability(state)
    end
  end

  def websocket_info(:probe_deadline, %{probe?: true} = state), do: {:stop, state}

  # A demo session closes when the admission row it authenticated against
  # lapses or is replaced (re-admission after expiry, or an owner restart).
  def websocket_info(:demo_expiry, %{demo?: true, demo_admission: admission} = state) do
    case DemoAdmission.lookup(state.instance, state.peer_realm) do
      {:ok, _pubkey, expires_at, ^admission} ->
        {:ok, schedule_demo_expiry(state, expires_at)}

      _lapsed ->
        DemoAdmission.telemetry(:session, :expired)
        {:stop, state}
    end
  end

  def websocket_info(:demo_expiry, state), do: {:ok, state}
  def websocket_info(:probe_deadline, state), do: {:ok, state}

  def websocket_info(:authentication_deadline, %{authenticated?: false} = state) do
    {:stop, Map.delete(state, :authentication_timer)}
  end

  def websocket_info(:authentication_deadline, state) do
    {:ok, Map.delete(state, :authentication_timer)}
  end

  # The registry that counts this connection restarted without it: the socket
  # ends rather than live on uncounted, and its client reconnects.
  def websocket_info({:DOWN, ref, :process, _pid, _reason}, %{peer_slots: slots} = state) do
    if PeerBounds.lost?(slots, ref), do: {:stop, state}, else: {:ok, state}
  end

  def websocket_info(_message, state), do: {:ok, state}

  defp authenticate(challenge, state) do
    with :ok <- authentication_window_open(state),
         %{"local_realm" => peer_realm, "replica" => replica} <- challenge,
         {:ok, peer_pubkey, grant} <- peer_key(state, peer_realm),
         {identity, ^replica} <- session_context(state.holder),
         # Checked again after the Holder call, which can return past the
         # deadline while the deadline message waits behind this frame.
         :ok <- authentication_window_open(state),
         :ok <-
           Session.verify_challenge(challenge,
             expected_realm: peer_realm,
             expected_pubkey: peer_pubkey,
             expected_server_nonce: state.server_nonce,
             expected_wire_version: Wire.version()
           ),
         {:ok, peer_slots} <- take_connection(state, peer_realm, grant),
         :ok <- consume_grant(state, grant) do
      response = Session.respond(challenge, identity, identity.realm_id)

      authenticated =
        state
        |> reset_subscription()
        |> cancel_authentication_deadline()
        |> start_probe_session(grant)
        |> Map.put(:authenticated?, true)
        |> Map.put(:peer_realm, peer_realm)
        |> Map.put(:realm, identity.realm_id)
        |> Map.put(:peer_slots, peer_slots)

      # The last step before the socket counts as authenticated: signing and
      # session setup (a synchronous telemetry handler, an unsubscribe) can
      # run past the deadline. Checked against the pre-authentication state,
      # whose deadline the pipeline above dropped. A pass also means the
      # deadline timer was cancelled before it fired, since it is armed after
      # the deadline is taken.
      case authentication_window_open(state) do
        :ok -> {response, authenticated}
        :authentication_expired -> {:stop, state}
      end
    else
      # A busy or absent Holder is not an authentication failure: answer
      # unavailable and leave the existing authentication deadline in force.
      unavailable when unavailable in [:holder_timeout, :holder_unavailable] ->
        {holder_unavailable_reply(), state}

      :authentication_expired ->
        {:stop, state}

      :peer_full ->
        {holder_unavailable_reply(), state}

      reason ->
        authentication_failure(reason, challenge, state)
    end
  end

  # Probe sessions are single-use and hold no place; a socket that becomes one
  # gives up what it held.
  defp take_connection(state, peer_realm, grant) do
    held = Map.get(state, :peer_slots, [])

    case grant do
      ref when not is_nil(ref) and not is_tuple(ref) ->
        PeerBounds.release(held)
        {:ok, []}

      _peer ->
        demo? = match?({:demo, _, _}, grant)

        case PeerBounds.connect(peer(state, demo?, peer_realm), source(state), held) do
          {:ok, held} -> {:ok, held}
          :error -> :peer_full
        end
    end
  end

  defp peer(state, demo?, peer_realm),
    do: PeerBounds.peer(demo?, Map.get(state, :instance), peer_realm, source(state))

  defp source(state), do: Map.get(state, :source, :local)

  # Cowboy handles every frame already buffered before the queued
  # :authentication_deadline message, so the deadline is also checked here: an
  # unauthenticated socket past it cannot authenticate. An authenticated socket
  # carries no deadline and may re-challenge.
  defp authentication_window_open(state) do
    case Map.get(state, :authentication_deadline_ms) do
      nil ->
        :ok

      deadline_ms ->
        if System.monotonic_time(:millisecond) < deadline_ms,
          do: :ok,
          else: :authentication_expired
    end
  end

  # The monotonic deadline is taken first and the timer armed right after, so
  # the deadline is never later than the timer message. Callers take it before
  # any synchronous cleanup, so that cleanup cannot extend the window.
  defp start_authentication_deadline do
    deadline_ms = System.monotonic_time(:millisecond) + @authentication_timeout_ms
    timer = Process.send_after(self(), :authentication_deadline, @authentication_timeout_ms)
    %{authentication_timer: timer, authentication_deadline_ms: deadline_ms}
  end

  defp session_context(holder), do: holder_available(fn -> Holder.session_context(holder) end)

  # Trusted peers first and unchanged; only a miss for the reserved probe realm
  # consults the instance's live single-use grant. Only then, and only for a
  # live demo admission row on a scoped instance (row 621, demo scaffolding),
  # does a derived "demo-key-" realm name its admitted key.
  defp peer_key(state, peer_realm) do
    case Map.fetch(state.trusted_peers, peer_realm) do
      {:ok, pubkey} ->
        {:ok, pubkey, nil}

      :error ->
        with true <- peer_realm == ProbeRealm.realm(),
             {ref, pubkey} <- ProbeRealm.live_grant(Map.get(state, :instance)) do
          {:ok, pubkey, ref}
        else
          _miss -> demo_key(state, peer_realm)
        end
    end
  end

  defp demo_key(state, peer_realm) do
    case DemoAdmission.lookup(Map.get(state, :instance), peer_realm) do
      {:ok, pubkey, expires_at, admission} -> {:ok, pubkey, {:demo, expires_at, admission}}
      :error -> :error
    end
  end

  defp consume_grant(_state, nil), do: :ok
  defp consume_grant(_state, {:demo, _expires_at, _admission}), do: :ok

  defp consume_grant(state, ref) do
    case ProbeRealm.consume(Map.get(state, :instance), ref) do
      :ok -> :ok
      :error -> {:error, :probe_grant_unavailable}
    end
  end

  # Every successful authentication sets probe? and demo? explicitly.
  defp start_probe_session(state, nil) do
    state |> cancel_demo_expiry() |> Map.merge(%{probe?: false, demo?: false})
  end

  defp start_probe_session(state, {:demo, expires_at, admission}) do
    DemoAdmission.telemetry(:session, :authenticated)

    state
    |> Map.merge(%{probe?: false, demo?: true, demo_admission: admission})
    |> schedule_demo_expiry(expires_at)
  end

  defp start_probe_session(state, _ref) do
    Process.send_after(self(), :probe_deadline, @probe_session_ms)
    state |> cancel_demo_expiry() |> Map.merge(%{probe?: true, demo?: false})
  end

  defp schedule_demo_expiry(state, expires_at) do
    state = cancel_demo_expiry(state)
    delay = max(expires_at - DemoAdmission.now(), 0)
    Map.put(state, :demo_timer, Process.send_after(self(), :demo_expiry, delay))
  end

  defp cancel_demo_expiry(state) do
    if timer = Map.get(state, :demo_timer) do
      Process.cancel_timer(timer)
    end

    Map.delete(state, :demo_timer)
  end

  # Only a demo session names an admission row for the Holder to check.
  defp session_admission(%{demo?: true, demo_admission: admission}), do: admission
  defp session_admission(_state), do: nil

  defp demo_session_lapsed?(%{authenticated?: true, demo?: true} = state),
    do: not DemoAdmission.live?(state.instance, state.peer_realm, state.demo_admission)

  defp demo_session_lapsed?(_state), do: false

  # A lapsed or vanished admission row ends the session's authentication before
  # any Holder call: the request answers unauthenticated, which clients treat
  # as terminal, and the socket must authenticate again within the deadline.
  defp expire_demo_session(state) do
    DemoAdmission.telemetry(:session, :expired)

    # Taken before reset_subscription/1, whose Holder call can be slow.
    deadline = start_authentication_deadline()
    PeerBounds.release(Map.get(state, :peer_slots, []))

    {%{type: "error", reason: "unauthenticated"},
     state
     |> Map.delete(:peer_slots)
     |> reset_subscription()
     |> cancel_demo_expiry()
     |> Map.delete(:demo_admission)
     |> Map.merge(%{authenticated?: false, demo?: false})
     |> Map.merge(deadline)}
  end

  # A probe session answers read_only before any Holder call or relay token.
  defp refuse_probe(type, state) do
    # A closed vocabulary: the peer-chosen type never reaches telemetry verbatim.
    type = if type in @probe_refused_types, do: type, else: "other"

    Telemetry.execute(
      [:lattice, :carrier, :probe_refused],
      %{},
      %{type: type, probe: true, side: :server}
    )

    {%{type: "error", reason: "read_only"}, state}
  end

  defp authentication_failure(reason, challenge, state) do
    peer_realm = Map.get(challenge, "local_realm")

    Telemetry.execute(
      [:lattice, :carrier, :auth_failure],
      %{},
      %{
        reason: auth_failure_reason(reason),
        expected_realm: telemetry_realm(state, peer_realm),
        peer_realm: telemetry_realm(state, peer_realm),
        side: :server
      }
    )

    {:close, %{type: "error", reason: "unauthenticated"}, state}
  end

  defp auth_failure_reason({:error, reason}), do: reason
  defp auth_failure_reason(:error), do: :unknown_peer
  defp auth_failure_reason({_identity, _replica}), do: :wrong_replica
  defp auth_failure_reason(_reason), do: :malformed_session

  defp authenticated_message(type, _message, %{authenticated?: true, probe?: true} = state)
       when type not in @probe_types do
    refuse_probe(type, state)
  end

  defp authenticated_message(type, message, %{authenticated?: true, demo?: true} = state) do
    if demo_session_lapsed?(state),
      do: expire_demo_session(state),
      else: authenticated_request(type, message, state)
  end

  defp authenticated_message(type, message, %{authenticated?: true} = state) do
    authenticated_request(type, message, state)
  end

  defp authenticated_message(_type, _message, state) do
    {%{type: "error", reason: "unauthenticated"}, state}
  end

  defp authenticated_request("subscribe", _message, state) do
    {:ok, availability} = Holder.subscribe(state.holder, self())

    {Map.put(availability, :type, "subscribe_result"),
     state
     |> Map.put(:subscribed?, true)
     |> Map.put(:subscription_holder, GenServer.whereis(state.holder))}
  end

  defp authenticated_request("unsubscribe", _message, state) do
    :ok = Holder.unsubscribe(state.holder, self())

    {%{type: "unsubscribe_result"},
     state
     |> cancel_pending_availability()
     |> Map.put(:subscribed?, false)
     |> Map.delete(:subscription_holder)}
  end

  # A realm refusal keeps the socket's own debit, so a connection past its own
  # burst is refused by its socket and stops consulting the shared bucket.
  defp authenticated_request("relay", message, state) do
    case take_relay_token(state) do
      {:ok, state} ->
        case RelayBudget.take(Map.get(state, :instance), state.peer_realm) do
          :ok -> {handle_message("relay", message, state), state}
          {:error, :rate_limited} -> rate_limited(state, :realm)
        end

      {:error, state} ->
        rate_limited(state, :socket)
    end
  end

  defp authenticated_request(type, message, state) when type in @read_types do
    if holder_read?(type, message) do
      case take_read_token(state) do
        {:ok, state} -> peer_read(type, message, state)
        :error -> rate_limited(state, :read)
      end
    else
      {handle_message(type, message, state), state}
    end
  end

  defp authenticated_request(type, message, state) do
    {handle_message(type, message, state), state}
  end

  # The peer bucket is asked after the socket's own; its refusal keeps the
  # socket's debit.
  defp peer_read(type, message, state) do
    demo? = Map.get(state, :demo?, false)

    case PeerBounds.read(peer(state, demo?, Map.get(state, :peer_realm))) do
      :ok -> holder_request(type, message, state)
      {:error, :rate_limited} -> rate_limited(state, :read)
    end
  end

  defp holder_request(type, message, state) do
    case await_holder_backlog(state) do
      {:ok, state} -> read_request(type, message, state)
      {:unavailable, state} -> {holder_unavailable_reply(), state}
    end
  end

  defp rate_limited(state, scope) do
    Telemetry.execute(
      [:lattice, :carrier, :rate_limited],
      %{},
      %{peer_realm: telemetry_realm(state, state.peer_realm), side: :server, scope: scope}
    )

    {%{type: "error", reason: "rate_limited"}, state}
  end

  # A timed-out call still runs in the Holder later. The socket remembers it
  # and queues no further expensive read until it has seen the Holder answer.
  defp read_request(type, message, state) do
    case holder_available(fn -> handle_message(type, message, state) end) do
      :holder_timeout -> {holder_unavailable_reply(), Map.put(state, :holder_backlog?, true)}
      :holder_unavailable -> {holder_unavailable_reply(), state}
      reply -> {reply, state}
    end
  end

  # A cheap context call queues behind this socket's timed-out call, so its
  # answer means that call has finished; until then the read answers
  # unavailable without queueing more work. An absent Holder took the stale
  # call with it, so the read proceeds (and answers unavailable itself).
  defp await_holder_backlog(%{holder_backlog?: true} = state) do
    case session_context(state.holder) do
      :holder_timeout -> {:unavailable, state}
      _answered_or_gone -> {:ok, Map.delete(state, :holder_backlog?)}
    end
  end

  defp await_holder_backlog(state), do: {:ok, state}

  # Mirrors handle_message/3: a null cursor or a non-list have is answered
  # without the Holder, so it never waits on or reports the backlog.
  defp holder_read?(type, %{"cursor" => nil}) when type in ["frontier", "pull"], do: false
  defp holder_read?("pull", %{"have" => have}) when is_list(have), do: true
  defp holder_read?("pull", _message), do: false
  defp holder_read?(_type, _message), do: true

  defp holder_unavailable_reply, do: %{type: "error", reason: "unavailable"}

  # A state with no bucket yet starts full. A refusal leaves the state as it was,
  # so the refill stays computed from the last read that spent a token. The clock
  # never moves back.
  defp take_read_token(state) do
    now_ms = System.monotonic_time(:millisecond)
    refilled_at_ms = Map.get(state, :read_refilled_at_ms, now_ms)
    elapsed_ms = max(now_ms - refilled_at_ms, 0)

    available_units =
      min(
        @read_capacity_units,
        Map.get(state, :read_token_units, @read_capacity_units) +
          elapsed_ms * @read_refill_units_per_millisecond
      )

    if available_units >= @read_token_units do
      {:ok,
       state
       |> Map.put(:read_token_units, available_units - @read_token_units)
       |> Map.put(:read_refilled_at_ms, max(now_ms, refilled_at_ms))}
    else
      :error
    end
  end

  defp take_relay_token(state) do
    now_ms = System.monotonic_time(:millisecond)
    elapsed_ms = max(now_ms - state.relay_refilled_at_ms, 0)

    available_units =
      min(
        @relay_capacity_units,
        state.relay_token_units + elapsed_ms * @relay_refill_units_per_millisecond
      )

    state =
      state
      |> Map.put(:relay_token_units, available_units)
      |> Map.put(:relay_refilled_at_ms, now_ms)

    if available_units >= @relay_token_units do
      {:ok, Map.put(state, :relay_token_units, available_units - @relay_token_units)}
    else
      {:error, state}
    end
  end

  defp handle_message(type, %{"cursor" => nil}, _state) when type in ["frontier", "pull"] do
    %{type: "error", reason: "malformed_cursor"}
  end

  defp handle_message("frontier", message, state) do
    read_page(state.holder, :frontier, [], Map.get(message, "cursor"))
  end

  defp handle_message("pull", %{"have" => have} = message, state) when is_list(have) do
    read_page(state.holder, :pull, have, Map.get(message, "cursor"))
  end

  defp handle_message("state", _message, state) do
    case Holder.state_report(state.holder) do
      {:ok, report} -> Map.put(report, :type, "state_result")
      {:error, :read_only} -> %{type: "error", reason: "read_only"}
    end
  end

  defp handle_message("relay", %{"op" => encoded_op}, state) do
    with {:ok, op} <- Wire.decode_op(encoded_op),
         {:ok, report} <-
           Holder.relay(state.holder, state.peer_realm, op, session_admission(state)) do
      report |> Wire.encode_report() |> Map.put("type", "relay_result")
    else
      {:error, :read_only} ->
        %{type: "error", reason: "read_only"}

      {:error, :malformed_op} ->
        %{type: "error", reason: "malformed"}

      # Size and quarantine refusals are a verdict on this frame; the outbox
      # continues. Storage caps and an unservable stored operation stop
      # submission: a full log says so (row 803), a blocked one answers
      # read_only, as at a demo ceiling.
      {:error, reason} when reason in [:op_too_large, :op_unencodable, :quarantine_full] ->
        %{type: "error", reason: "malformed"}

      {:error, reason} when reason in [:log_entries_cap, :log_bytes_cap] ->
        %{type: "error", reason: "log_full"}

      {:error, :stored_op_too_large} ->
        %{type: "error", reason: "read_only"}

      {:error, {:persistence_failed, _reason} = reason} ->
        relay_unavailable(reason, state)

      # A fenced holder and a closed release refuse every relay; answer
      # unavailable rather than crash the socket on an unmatched error.
      {:error, reason} when reason in [:persistence_ambiguous, :release_closed] ->
        relay_unavailable(reason, state)
    end
  end

  defp handle_message("relay", _message, _state) do
    %{type: "error", reason: "malformed"}
  end

  defp handle_message(_type, _message, _state) do
    %{type: "error", reason: "read_only"}
  end

  defp relay_unavailable(reason, state) do
    Telemetry.execute(
      [:lattice, :carrier, :relay_failure],
      %{},
      %{reason: reason, peer_realm: telemetry_realm(state, state.peer_realm), side: :server}
    )

    %{type: "error", reason: "unavailable"}
  end

  defp read_page(holder, kind, have, cursor) do
    case Holder.read_page(holder, kind, have, cursor) do
      {:ok, reply} -> reply
      {:error, reason} -> %{type: "error", reason: Atom.to_string(reason)}
    end
  end

  # Reads and the challenge's context call only: a Holder call that times out,
  # finds no process, or sees the Holder stop while it waits answers
  # unavailable. Only the GenServer.call exit shape is caught. Under the real
  # supervisor a stopped Holder also restarts the listener (:rest_for_one),
  # which closes this socket, possibly before the frame is sent; that close is
  # accepted. Relay, subscribe and unsubscribe stay uncaught on purpose (a
  # timed-out subscribe can still run in the Holder, so the socket must close
  # to resubscribe clean).
  defp holder_available(call) do
    call.()
  catch
    :exit, {:timeout, {GenServer, :call, _args}} -> :holder_timeout
    :exit, {_reason, {GenServer, :call, _args}} -> :holder_unavailable
  end

  defp queue_availability(state, availability) do
    pending = Map.get(state, :pending_availability)

    latest =
      if pending == nil or availability.generation > pending.generation,
        do: availability,
        else: pending

    state = Map.put(state, :pending_availability, latest)

    if Map.has_key?(state, :availability_timer) do
      state
    else
      Map.put(
        state,
        :availability_timer,
        Process.send_after(self(), :flush_ops_available, @availability_coalesce_ms)
      )
    end
  end

  defp flush_availability(state) do
    case Map.get(state, :pending_availability) do
      nil ->
        {:ok, Map.delete(state, :availability_timer)}

      availability ->
        frame = availability |> Map.put(:type, "ops_available") |> Jason.encode!()

        {:reply, {:text, frame},
         state
         |> Map.delete(:availability_timer)
         |> Map.delete(:pending_availability)}
    end
  end

  defp acknowledge_availability(holder, availability) do
    case Holder.acknowledge(holder, self(), availability.generation) do
      {:ok, nil} -> availability
      {:ok, latest} -> latest
    end
  catch
    :exit, _reason -> availability
  end

  defp cancel_pending_availability(state) do
    if timer = Map.get(state, :availability_timer) do
      Process.cancel_timer(timer)
    end

    state
    |> Map.delete(:availability_timer)
    |> Map.delete(:pending_availability)
  end

  defp reset_subscription(state) do
    if Map.get(state, :subscribed?, false) do
      :ok = Holder.unsubscribe(state.holder, self())
    end

    state
    |> cancel_pending_availability()
    |> Map.put(:subscribed?, false)
    |> Map.delete(:subscription_holder)
  end

  defp cancel_authentication_deadline(state) do
    if timer = Map.get(state, :authentication_timer) do
      Process.cancel_timer(timer)
    end

    Map.drop(state, [:authentication_timer, :authentication_deadline_ms])
  end

  @impl :cowboy_websocket
  def terminate(reason, _req, state) do
    unsubscribe_on_terminate(state)

    if state.authenticated? do
      Telemetry.execute(
        [:lattice, :carrier, :disconnect],
        %{},
        %{
          realm: state.realm,
          peer_realm: telemetry_realm(state, state.peer_realm),
          reason: disconnect_reason(reason),
          side: :server
        }
      )
    end

    :ok
  end

  defp unsubscribe_on_terminate(%{subscribed?: true} = state) do
    Holder.unsubscribe(state.holder, self())
  catch
    :exit, _reason -> :ok
  end

  defp unsubscribe_on_terminate(_state), do: :ok

  # A derived demo realm encodes the admitted public key; server telemetry
  # names only its class. Every other realm is reported unchanged, and so is
  # a realm this route's manifest trusts even when its name has the demo
  # prefix: without demo admission nothing reserves that prefix, and such a
  # peer keeps its own identity in telemetry.
  defp telemetry_realm(state, realm) when is_binary(realm) do
    if not Map.has_key?(Map.get(state, :trusted_peers, %{}), realm) and
         String.starts_with?(realm, DemoAdmission.prefix()),
       do: "demo-key",
       else: realm
  end

  defp telemetry_realm(_state, realm), do: realm

  defp disconnect_reason({:remote, code, _payload}), do: {:remote, code}
  defp disconnect_reason({:error, reason}), do: {:error, reason}
  defp disconnect_reason(reason) when is_atom(reason), do: reason
  defp disconnect_reason(_reason), do: :other
end
