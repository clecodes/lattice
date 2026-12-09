defmodule LatticeCarrierServerTest do
  use ExUnit.Case, async: false

  alias Lattice.Carrier.{Session, Telemetry, WebSocket, Wire}
  alias Lattice.{Identity, Log, Op, Sim}
  alias Lattice.Transport.WebSocket.Client
  alias LatticeCarrierServer.Holder
  alias LatticeCarrierServer.WebSocket, as: ServerWebSocket
  alias Township.{CarrierStateReport, Matter}

  @replica "replica:carrier-server:test"

  test "a trusted production client pulls the configured log" do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server")
    client_identity = Identity.from_seed("instrument", "carrier-client")
    op = Op.new(author, @replica, [], :command, {:post, "served"})
    log = @replica |> Log.new() |> Log.append!(op)
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, log},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert port = LatticeCarrierServer.port(instance)

    assert {:ok, connection} =
             WebSocket.connect(
               hostname: "127.0.0.1",
               port: port,
               identity: client_identity,
               realm: client_identity.realm_id,
               peer_realm: server_identity.realm_id,
               peer_pubkey: server_identity.pub,
               replica: @replica
             )

    assert {:ok, ids, connection} = WebSocket.advertise(connection, Log.new(@replica))
    assert ids == MapSet.new([op.id])

    assert {:ok, [pulled], connection} = WebSocket.pull(connection, MapSet.new())
    assert pulled == op
    assert :ok = WebSocket.close(connection)
  end

  test "an authenticated client reads an opt-in Township state report" do
    server_identity = Identity.from_seed("town-node", "carrier-server-state-report")
    client_identity = Identity.from_seed("instrument", "carrier-state-report-client")

    sim =
      Sim.new(Matter, "replica:matter:stable-state-report", ["clerk"],
        seed: "stable-state-report"
      )

    {sim, _genesis} = Sim.create_replica(sim, "clerk")
    log = Sim.log(sim, "clerk")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       state_reporter: CarrierStateReport,
       source: {:log, log},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, connection} =
             WebSocket.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               identity: client_identity,
               realm: client_identity.realm_id,
               peer_realm: server_identity.realm_id,
               peer_pubkey: server_identity.pub,
               replica: log.replica
             )

    assert {:ok, report} = WebSocket.state_report(connection)
    assert report["op_ids"] == log |> Log.op_ids() |> Enum.sort()
    assert report["log_size"] == Log.size(log)
    assert report["authority_quarantine"] == []
    expected_state_b64 = CarrierStateReport.report(log).state_b64
    assert Base.decode64!(report["state_b64"]) == Base.decode64!(expected_state_b64)
    assert :ok = WebSocket.close(connection)
  end

  test "authentication failures stay coarse while telemetry retains the reason" do
    server_identity = Identity.from_seed("town-node", "carrier-server")
    trusted_identity = Identity.from_seed("instrument", "carrier-client")
    wrong_identity = Identity.from_seed("instrument", "wrong-carrier-client")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    handler_id = {__MODULE__, make_ref()}
    parent = self()

    assert :ok =
             Telemetry.attach(
               handler_id,
               [:lattice, :carrier, :auth_failure],
               &__MODULE__.handle_telemetry/4,
               parent
             )

    on_exit(fn -> Telemetry.detach(handler_id) end)

    assert {:error, {:peer_error, "unauthenticated"}} =
             WebSocket.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               identity: wrong_identity,
               realm: wrong_identity.realm_id,
               peer_realm: server_identity.realm_id,
               peer_pubkey: server_identity.pub,
               replica: @replica
             )

    assert_receive {:telemetry, [:lattice, :carrier, :auth_failure], %{},
                    %{side: :server} = metadata}

    assert metadata.reason == :bad_signature
    assert metadata.expected_realm == trusted_identity.realm_id
    assert metadata.peer_realm == wrong_identity.realm_id
    assert metadata.side == :server
  end

  defmodule SlowHolder do
    @moduledoc false
    use GenServer

    def start_link(delay_ms), do: GenServer.start_link(__MODULE__, delay_ms)

    @impl GenServer
    def init(delay_ms), do: {:ok, delay_ms}

    @impl GenServer
    def handle_call(_request, _from, delay_ms) do
      Process.sleep(delay_ms)
      {:reply, :late, delay_ms}
    end
  end

  test "one failed challenge is answered coarsely and then the socket closes" do
    server_identity = Identity.from_seed("town-node", "carrier-server-close-after-failure")
    trusted_identity = Identity.from_seed("instrument", "carrier-close-trusted")
    wrong_identity = Identity.from_seed("instrument", "carrier-close-wrong")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, client} =
             Client.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               path: "/carrier"
             )

    server_nonce = assert_server_nonce(client)
    bad = signed_challenge(wrong_identity, server_nonce: server_nonce)
    assert :ok = Client.send_envelope(client, bad)

    assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
             Client.recv_envelope(client, 1_000)

    assert {:error, :closed} = Client.recv_envelope(client, 1_000)

    good = signed_challenge(trusted_identity, server_nonce: server_nonce)
    assert match?({:error, _}, Client.send_envelope(client, good))
  end

  test "a stopped holder answers unavailable to reads and to a challenge without closing" do
    {:ok, holder} = SlowHolder.start_link(0)
    GenServer.stop(holder)

    trusted_identity = Identity.from_seed("instrument", "carrier-noproc-trusted")
    server_nonce = Base.url_encode64(:binary.copy(<<31>>, 32), padding: false)

    for message <- [%{type: "frontier"}, %{type: "pull", have: []}, %{type: "state"}] do
      state = %{authenticated?: true, holder: holder}

      assert {:reply, {:text, response}, ^state} =
               ServerWebSocket.websocket_handle({:text, Jason.encode!(message)}, state)

      assert %{"type" => "error", "reason" => "unavailable"} = Jason.decode!(response)
    end

    state = %{
      authenticated?: false,
      holder: holder,
      trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
      server_nonce: server_nonce
    }

    challenge = signed_challenge(trusted_identity, server_nonce: server_nonce)

    assert {:reply, {:text, response}, ^state} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, state)

    assert %{"type" => "error", "reason" => "unavailable"} = Jason.decode!(response)
  end

  defmodule StoppingHolder do
    @moduledoc false
    use GenServer

    def start(reason), do: GenServer.start(__MODULE__, reason)

    @impl GenServer
    def init(reason), do: {:ok, reason}

    # The Holder stops while the caller waits, so the call exits with this
    # reason rather than :timeout or :noproc.
    @impl GenServer
    def handle_call(_request, _from, reason), do: {:stop, reason, reason}
  end

  defmodule ContextHolder do
    @moduledoc false
    use GenServer

    def start_link(context, delay_ms \\ 0),
      do: GenServer.start_link(__MODULE__, {context, delay_ms})

    @impl GenServer
    def init(state), do: {:ok, state}

    @impl GenServer
    def handle_call(:session_context, _from, {context, delay_ms} = state) do
      Process.sleep(delay_ms)
      {:reply, context, state}
    end
  end

  # Reports every request it receives to the owner; the first state_report or
  # read_page outlasts the GenServer.call default, later ones return at once.
  defmodule BacklogHolder do
    @moduledoc false
    use GenServer

    def start_link(owner), do: GenServer.start_link(__MODULE__, owner)

    @impl GenServer
    def init(owner), do: {:ok, %{owner: owner, slow?: true}}

    @impl GenServer
    def handle_call(request, _from, state) do
      send(state.owner, {:holder_request, request_kind(request)})

      case request do
        :session_context ->
          {:reply, :context, state}

        _expensive ->
          if state.slow?, do: Process.sleep(6_000)
          {:reply, expensive_reply(request), %{state | slow?: false}}
      end
    end

    defp request_kind({:read_page, kind, _have, _cursor}), do: {:read_page, kind}
    defp request_kind(request), do: request

    defp expensive_reply(:state_report), do: {:ok, %{report: true}}
    defp expensive_reply(_read_page), do: {:ok, %{type: "pull_result"}}
  end

  # Unsubscribes take delay_ms, as a busy Holder would.
  defmodule SlowUnsubscribeHolder do
    @moduledoc false
    use GenServer

    def start_link(delay_ms), do: GenServer.start_link(__MODULE__, delay_ms)

    @impl GenServer
    def init(delay_ms), do: {:ok, delay_ms}

    @impl GenServer
    def handle_call({:unsubscribe, _subscriber}, _from, delay_ms) do
      Process.sleep(delay_ms)
      {:reply, :ok, delay_ms}
    end
  end

  test "a holder that stops during a read or a challenge answers unavailable" do
    trusted_identity = Identity.from_seed("instrument", "carrier-inflight-stop-trusted")
    server_nonce = Base.url_encode64(:binary.copy(<<37>>, 32), padding: false)
    challenge = signed_challenge(trusted_identity, server_nonce: server_nonce)

    for reason <- [:normal, :shutdown, {:shutdown, :replaced}] do
      for message <- [%{type: "frontier"}, %{type: "pull", have: []}, %{type: "state"}] do
        {:ok, holder} = StoppingHolder.start(reason)
        state = %{authenticated?: true, holder: holder}

        assert {:reply, {:text, response}, ^state} =
                 ServerWebSocket.websocket_handle({:text, Jason.encode!(message)}, state)

        assert %{"type" => "error", "reason" => "unavailable"} = Jason.decode!(response)
      end

      {:ok, holder} = StoppingHolder.start(reason)

      state = %{
        authenticated?: false,
        holder: holder,
        trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
        server_nonce: server_nonce
      }

      assert {:reply, {:text, response}, ^state} =
               ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, state)

      assert %{"type" => "error", "reason" => "unavailable"} = Jason.decode!(response)
    end
  end

  test "a valid challenge handled after the authentication deadline stops the socket" do
    server_identity = Identity.from_seed("town-node", "carrier-late-challenge-server")
    trusted_identity = Identity.from_seed("instrument", "carrier-late-challenge-trusted")
    server_nonce = Base.url_encode64(:binary.copy(<<41>>, 32), padding: false)
    {:ok, holder} = ContextHolder.start_link({server_identity, @replica})
    challenge = signed_challenge(trusted_identity, server_nonce: server_nonce)
    now_ms = System.monotonic_time(:millisecond)

    state = %{
      authenticated?: false,
      holder: holder,
      trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
      server_nonce: server_nonce
    }

    # Within the window the same challenge authenticates, so only the elapsed
    # deadline refuses it below.
    open = Map.put(state, :authentication_deadline_ms, now_ms + 60_000)

    assert {:reply, {:text, response}, %{authenticated?: true}} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, open)

    assert %{"type" => "carrier_hello"} = Jason.decode!(response)

    expired = Map.put(state, :authentication_deadline_ms, now_ms - 1)

    assert {:stop, %{authenticated?: false}} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, expired)
  end

  test "a valid challenge whose holder context returns past the deadline stops the socket" do
    server_identity = Identity.from_seed("town-node", "carrier-slow-context-server")
    trusted_identity = Identity.from_seed("instrument", "carrier-slow-context-trusted")
    server_nonce = Base.url_encode64(:binary.copy(<<43>>, 32), padding: false)
    {:ok, holder} = ContextHolder.start_link({server_identity, @replica}, 1_000)
    challenge = signed_challenge(trusted_identity, server_nonce: server_nonce)

    # Open when the challenge arrives; closed by the time the Holder answers.
    state = %{
      authenticated?: false,
      holder: holder,
      trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
      server_nonce: server_nonce,
      authentication_deadline_ms: System.monotonic_time(:millisecond) + 500
    }

    assert {:stop, %{authenticated?: false}} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, state)
  end

  test "a lapsed demo session's new deadline counts from the lapse, not after cleanup" do
    unsubscribe_ms = 500
    {:ok, holder} = SlowUnsubscribeHolder.start_link(unsubscribe_ms)

    # An unscoped instance has no live admission row, so the session has lapsed.
    state = %{
      authenticated?: true,
      demo?: true,
      probe?: false,
      subscribed?: true,
      holder: holder,
      instance: {:test, System.unique_integer([:positive])},
      peer_realm: "demo-key-lapsed",
      demo_admission: make_ref()
    }

    started_ms = System.monotonic_time(:millisecond)

    assert {:reply, {:text, response}, expired} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(%{type: "frontier"})}, state)

    assert %{"type" => "error", "reason" => "unauthenticated"} = Jason.decode!(response)
    assert System.monotonic_time(:millisecond) - started_ms >= unsubscribe_ms
    assert %{authenticated?: false, authentication_deadline_ms: deadline_ms} = expired
    assert deadline_ms < started_ms + ServerWebSocket.authentication_timeout_ms() + unsubscribe_ms
    Process.cancel_timer(expired.authentication_timer)
  end

  @tag timeout: 30_000
  test "a read that outlasts the real holder call timeout answers unavailable" do
    {:ok, holder} = SlowHolder.start_link(6_000)
    state = %{authenticated?: true, holder: holder}

    assert {:reply, {:text, response}, %{authenticated?: true}} =
             ServerWebSocket.websocket_handle(
               {:text, Jason.encode!(%{type: "pull", have: []})},
               state
             )

    assert %{"type" => "error", "reason" => "unavailable"} = Jason.decode!(response)
  end

  # A timed-out call still runs in the Holder later. The next read on that
  # socket must not queue a second expensive request behind it; it waits on a
  # cheap context call first, as a reconnecting socket did before.
  @tag timeout: 30_000
  test "after a timed-out read the next read waits for the holder before queueing more work" do
    {:ok, holder} = BacklogHolder.start_link(self())
    state = %{authenticated?: true, holder: holder}

    assert {:reply, {:text, response}, state} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(%{type: "state"})}, state)

    assert %{"type" => "error", "reason" => "unavailable"} = Jason.decode!(response)
    assert_received {:holder_request, :state_report}

    second =
      Task.async(fn ->
        ServerWebSocket.websocket_handle({:text, Jason.encode!(%{type: "state"})}, state)
      end)

    # The first report is still running: nothing more expensive is queued.
    Process.sleep(300)
    {:messages, queued} = Process.info(holder, :messages)
    refute Enum.any?(queued, &match?({:"$gen_call", _from, :state_report}, &1))

    assert {:reply, {:text, response}, recovered} = Task.await(second, 10_000)
    assert %{"type" => "state_result", "report" => true} = Jason.decode!(response)
    assert_received {:holder_request, :session_context}
    assert_received {:holder_request, :state_report}

    # Recovered: the next read goes straight to the Holder with no context call.
    assert {:reply, {:text, response}, _state} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(%{type: "state"})}, recovered)

    assert %{"type" => "state_result"} = Jason.decode!(response)
    assert_received {:holder_request, :state_report}
    refute_received {:holder_request, :session_context}
  end

  @tag timeout: 30_000
  test "while the holder is still busy the backlog probe times out without queueing a read" do
    {:ok, holder} = SlowHolder.start_link(6_000)
    state = %{authenticated?: true, holder: holder, holder_backlog?: true}

    assert {:reply, {:text, response}, %{holder_backlog?: true}} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(%{type: "state"})}, state)

    assert %{"type" => "error", "reason" => "unavailable"} = Jason.decode!(response)
    {:messages, queued} = Process.info(holder, :messages)
    refute Enum.any?(queued, &match?({:"$gen_call", _from, :state_report}, &1))
  end

  test "a request answered without the holder keeps its reply while a backlog is pending" do
    {:ok, holder} = BacklogHolder.start_link(self())
    state = %{authenticated?: true, holder: holder, holder_backlog?: true}

    for {message, reason} <- [
          {%{type: "frontier", cursor: nil}, "malformed_cursor"},
          {%{type: "pull", have: [], cursor: nil}, "malformed_cursor"},
          {%{type: "pull", have: false}, "read_only"}
        ] do
      assert {:reply, {:text, response}, ^state} =
               ServerWebSocket.websocket_handle({:text, Jason.encode!(message)}, state)

      assert %{"type" => "error", "reason" => ^reason} = Jason.decode!(response)
    end

    refute_received {:holder_request, _request}
  end

  test "a failed challenge closes with policy-violation code 1008" do
    trusted_identity = Identity.from_seed("instrument", "carrier-close-code-trusted")
    wrong_identity = Identity.from_seed("instrument", "carrier-close-code-wrong")
    server_nonce = Base.url_encode64(:binary.copy(<<47>>, 32), padding: false)
    server_identity = Identity.from_seed("town-node", "carrier-close-code-server")
    {:ok, holder} = ContextHolder.start_link({server_identity, @replica})

    # Same realm name, wrong key: the signature check fails.
    state = %{
      authenticated?: false,
      holder: holder,
      trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
      server_nonce: server_nonce
    }

    challenge = signed_challenge(wrong_identity, server_nonce: server_nonce)

    assert {:reply, [{:text, response}, {:close, 1008, "unauthenticated"}], _state} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, state)

    assert %{"type" => "error", "reason" => "unauthenticated"} = Jason.decode!(response)
  end

  # Answers the context at once; an unsubscribe takes delay_ms.
  defmodule SlowSetupHolder do
    @moduledoc false
    use GenServer

    def start_link(context, delay_ms), do: GenServer.start_link(__MODULE__, {context, delay_ms})

    @impl GenServer
    def init(state), do: {:ok, state}

    @impl GenServer
    def handle_call(:session_context, _from, {context, _delay_ms} = state),
      do: {:reply, context, state}

    def handle_call({:unsubscribe, _subscriber}, _from, {_context, delay_ms} = state) do
      Process.sleep(delay_ms)
      {:reply, :ok, state}
    end
  end

  test "a valid challenge whose session setup runs past the deadline stops the socket" do
    server_identity = Identity.from_seed("town-node", "carrier-slow-setup-server")
    trusted_identity = Identity.from_seed("instrument", "carrier-slow-setup-trusted")
    server_nonce = Base.url_encode64(:binary.copy(<<53>>, 32), padding: false)
    {:ok, holder} = SlowSetupHolder.start_link({server_identity, @replica}, 600)
    challenge = signed_challenge(trusted_identity, server_nonce: server_nonce)

    # Every check before setup passes; the setup's unsubscribe then outlasts
    # the window, so the socket must not come out authenticated.
    state = %{
      authenticated?: false,
      subscribed?: true,
      holder: holder,
      trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
      server_nonce: server_nonce,
      authentication_deadline_ms: System.monotonic_time(:millisecond) + 300
    }

    assert {:stop, %{authenticated?: false}} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, state)
  end

  @tag timeout: 30_000
  test "a subscribe that times out exits the handler instead of answering unavailable" do
    {:ok, holder} = SlowHolder.start_link(6_000)
    state = %{authenticated?: true, holder: holder, subscribed?: false}

    assert {:timeout, _call} =
             catch_exit(
               ServerWebSocket.websocket_handle(
                 {:text, Jason.encode!(%{type: "subscribe"})},
                 state
               )
             )
  end

  test "a captured signed challenge cannot authenticate a new connection" do
    server_identity = Identity.from_seed("town-node", "carrier-server-replay")
    client_identity = Identity.from_seed("instrument", "carrier-replay-client")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    port = LatticeCarrierServer.port(instance)
    assert {:ok, first} = Client.connect(hostname: "127.0.0.1", port: port, path: "/carrier")
    first_server_nonce = assert_server_nonce(first)

    challenge =
      client_identity.realm_id
      |> Session.challenge(@replica,
        wire_version: Wire.version(),
        session_version: 2,
        server_nonce: first_server_nonce
      )
      |> Session.sign_challenge(client_identity)

    captured_challenge = Jason.encode!(challenge)
    assert :ok = Client.send_raw_text(first, captured_challenge)
    assert {:ok, %{"type" => "carrier_hello"}} = Client.recv_envelope(first)
    assert :ok = Client.close(first)

    assert {:ok, replay} = Client.connect(hostname: "127.0.0.1", port: port, path: "/carrier")
    replay_server_nonce = assert_server_nonce(replay)
    refute replay_server_nonce == first_server_nonce
    assert :ok = Client.send_raw_text(replay, captured_challenge)

    assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
             Client.recv_envelope(replay)

    assert :ok = Client.close(replay)
  end

  test "an oversized authenticated pull frame is closed before dispatch" do
    server_identity = Identity.from_seed("town-node", "carrier-server")
    client_identity = Identity.from_seed("instrument", "carrier-client")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, connection} =
             WebSocket.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               identity: client_identity,
               realm: client_identity.realm_id,
               peer_realm: server_identity.realm_id,
               peer_pubkey: server_identity.pub,
               replica: @replica
             )

    oversized_have =
      1..5_000
      |> Map.new(fn index -> {"#{index}:#{String.duplicate("x", 24)}", true} end)
      |> Map.keys()
      |> MapSet.new()

    assert {:error, :closed} =
             Client.request_envelope(connection.client, %{
               type: "pull",
               have: Enum.sort(oversized_have)
             })
  end

  @tag :tmp_dir
  test "an oversized relay frame closes before persistence", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-relay")
    relay_identity = Identity.from_seed("resident", "carrier-relay-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})

    oversized =
      Op.new(
        relay_identity,
        @replica,
        [base.id],
        :command,
        {:post, String.duplicate("x", 70_000)}
      )

    path = Path.join(tmp_dir, "matter.log")
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    connect_opts = connect_opts(instance, server_identity, relay_identity)
    assert {:ok, connection} = WebSocket.connect(connect_opts)
    assert {:error, :closed} = WebSocket.relay(connection, oversized)

    assert {:ok, connection} = WebSocket.connect(connect_opts)
    assert {:ok, [^base], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  test "authenticated disconnect emits telemetry without changing the served log" do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server")
    client_identity = Identity.from_seed("instrument", "carrier-client")
    op = Op.new(author, @replica, [], :command, {:post, "stable"})
    log = @replica |> Log.new() |> Log.append!(op)
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, log},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    handler_id = {__MODULE__, make_ref()}

    assert :ok =
             Telemetry.attach(
               handler_id,
               [:lattice, :carrier, :disconnect],
               &__MODULE__.handle_telemetry/4,
               self()
             )

    on_exit(fn -> Telemetry.detach(handler_id) end)
    connect_opts = connect_opts(instance, server_identity, client_identity)

    assert {:ok, connection} = WebSocket.connect(connect_opts)
    assert :ok = WebSocket.close(connection)

    assert_receive {:telemetry, [:lattice, :carrier, :disconnect], %{}, metadata}, 1_000
    assert metadata.realm == server_identity.realm_id
    assert metadata.peer_realm == client_identity.realm_id
    assert metadata.side == :server
    assert Map.has_key?(metadata, :reason)

    assert {:ok, connection} = WebSocket.connect(connect_opts)
    assert {:ok, [^op], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  test "protocol requests are refused before authentication" do
    server_identity = Identity.from_seed("town-node", "carrier-server")
    client_identity = Identity.from_seed("instrument", "carrier-client")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, client} =
             Client.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               path: "/carrier"
             )

    _server_nonce = assert_server_nonce(client)
    assert :ok = Client.send_envelope(client, %{type: "subscribe"})

    assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
             Client.recv_envelope(client)

    assert :ok = Client.send_envelope(client, %{type: "frontier"})

    assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
             Client.recv_envelope(client)

    assert :ok = Client.close(client)
  end

  test "an upgraded socket closes when authentication misses its deadline" do
    assert LatticeCarrierServer.WebSocket.authentication_timeout_ms() == 5_000
    assert LatticeCarrierServer.WebSocket.authenticated_idle_timeout_ms() == 120_000
    assert LatticeCarrierServer.WebSocket.authenticated_idle_timeout_ms() > 60_000

    server_identity = Identity.from_seed("town-node", "carrier-server-auth-deadline")
    client_identity = Identity.from_seed("instrument", "carrier-auth-deadline-client")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, client} =
             Client.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               path: "/carrier"
             )

    _server_nonce = assert_server_nonce(client)
    authenticated = authenticated_client(instance, server_identity, client_identity)
    Process.sleep(5_100)
    assert {:error, :closed} = Client.recv_envelope(client, 500)
    assert :ok = Client.send_envelope(authenticated, %{type: "frontier"})

    assert {:ok, %{"type" => "frontier_result", "ids" => []}} =
             Client.recv_envelope(authenticated)

    assert :ok = Client.close(client)
    assert :ok = Client.close(authenticated)
  end

  test "an authenticated client subscribes to a bounded availability baseline" do
    author = Identity.from_seed("author", "carrier-server-subscription-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-subscription")
    client_identity = Identity.from_seed("instrument", "carrier-subscription-client")

    log =
      Enum.reduce(1..70, Log.new(@replica), fn index, log ->
        Log.append!(log, Op.new(author, @replica, [], :command, {:post, "head #{index}"}))
      end)

    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, log},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    client = authenticated_client(instance, server_identity, client_identity)
    assert :ok = Client.send_envelope(client, %{type: "subscribe"})

    assert {:ok,
            %{
              "type" => "subscribe_result",
              "generation" => 70,
              "frontier" => frontier,
              "frontier_truncated" => true
            }} = Client.recv_envelope(client)

    assert frontier == log |> Log.frontier() |> Enum.take(64)
    assert :ok = Client.send_envelope(client, %{type: "unsubscribe"})
    assert {:ok, %{"type" => "unsubscribe_result"}} = Client.recv_envelope(client)
    assert :ok = Client.close(client)
  end

  test "successful re-authentication clears the prior subscription and queued availability" do
    server_identity = Identity.from_seed("town-node", "carrier-server-reauth")
    first_identity = Identity.from_seed("observer-a", "carrier-server-reauth-a")
    second_identity = Identity.from_seed("observer-b", "carrier-server-reauth-b")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{
         first_identity.realm_id => first_identity.pub,
         second_identity.realm_id => second_identity.pub
       },
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    holder = Holder.via(instance)
    holder_pid = GenServer.whereis(holder)
    assert {:ok, %{generation: 0}} = Holder.subscribe(holder, self())
    assert {:process, self()} in elem(Process.info(holder_pid, :monitors), 1)

    server_nonce = Base.url_encode64(:binary.copy(<<23>>, 32), padding: false)
    availability_timer = Process.send_after(self(), :stale_availability, 5_000)

    state = %{
      authenticated?: true,
      holder: holder,
      trusted_peers: %{
        first_identity.realm_id => first_identity.pub,
        second_identity.realm_id => second_identity.pub
      },
      server_nonce: server_nonce,
      subscribed?: true,
      subscription_holder: holder_pid,
      pending_availability: %{generation: 1, frontier: [], frontier_truncated: false},
      availability_timer: availability_timer,
      peer_realm: first_identity.realm_id,
      realm: server_identity.realm_id
    }

    challenge = signed_challenge(second_identity, server_nonce: server_nonce)

    assert {:reply, {:text, response}, reauthenticated_state} =
             ServerWebSocket.websocket_handle({:text, Jason.encode!(challenge)}, state)

    assert %{"type" => "carrier_hello"} = Jason.decode!(response)
    assert reauthenticated_state.peer_realm == second_identity.realm_id
    refute reauthenticated_state.subscribed?
    refute Map.has_key?(reauthenticated_state, :subscription_holder)
    refute Map.has_key?(reauthenticated_state, :pending_availability)
    refute Map.has_key?(reauthenticated_state, :availability_timer)
    refute {:process, self()} in elem(Process.info(holder_pid, :monitors), 1)
    assert :sys.get_state(holder_pid).subscribers == %{}
    assert Process.read_timer(availability_timer) == false
    refute_receive :stale_availability
  end

  @tag :tmp_dir
  test "a durable relay emits one availability frame to an authenticated subscriber", %{
    tmp_dir: tmp_dir
  } do
    author = Identity.from_seed("author", "carrier-server-feed-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-feed")
    relay_identity = Identity.from_seed("resident", "carrier-server-feed-relay")
    observer_identity = Identity.from_seed("instrument", "carrier-server-feed-observer")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    relayed = Op.new(relay_identity, @replica, [base.id], :command, {:post, "relayed"})

    after_unsubscribe =
      Op.new(relay_identity, @replica, [relayed.id], :command, {:post, "after unsubscribe"})

    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{
         relay_identity.realm_id => relay_identity.pub,
         observer_identity.realm_id => observer_identity.pub
       },
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    subscriber = authenticated_client(instance, server_identity, observer_identity)
    assert :ok = Client.send_envelope(subscriber, %{type: "subscribe"})

    assert {:ok, %{"type" => "subscribe_result", "generation" => 1}} =
             Client.recv_envelope(subscriber)

    assert {:ok, relay_connection} =
             WebSocket.connect(connect_opts(instance, server_identity, relay_identity))

    assert {:ok, %{accepted: [relayed_id]}, relay_connection} =
             WebSocket.relay(relay_connection, relayed)

    assert relayed_id == relayed.id

    assert {:ok,
            %{
              "type" => "ops_available",
              "generation" => 2,
              "frontier" => [frontier],
              "frontier_truncated" => false
            }} = Client.recv_envelope(subscriber)

    assert frontier == relayed.id
    assert {:ok, %{accepted: []}, relay_connection} = WebSocket.relay(relay_connection, relayed)
    assert {:error, :timeout} = Client.recv_envelope(subscriber, 50)

    assert :ok = Client.send_envelope(subscriber, %{type: "unsubscribe"})
    assert {:ok, %{"type" => "unsubscribe_result"}} = Client.recv_envelope(subscriber)

    assert {:ok, %{accepted: [after_id]}, relay_connection} =
             WebSocket.relay(relay_connection, after_unsubscribe)

    assert after_id == after_unsubscribe.id
    assert {:error, :timeout} = Client.recv_envelope(subscriber, 50)
    assert :ok = Client.close(subscriber)
    assert :ok = WebSocket.close(relay_connection)
  end

  @tag :tmp_dir
  test "availability frames coalesce to the latest durable generation", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-coalesce-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-coalesce")
    relay_identity = Identity.from_seed("resident", "carrier-server-coalesce-relay")
    observer_identity = Identity.from_seed("instrument", "carrier-server-coalesce-observer")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    first = Op.new(relay_identity, @replica, [base.id], :command, {:post, "first"})
    second = Op.new(relay_identity, @replica, [first.id], :command, {:post, "second"})
    path = Path.join(tmp_dir, "matter.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{
         relay_identity.realm_id => relay_identity.pub,
         observer_identity.realm_id => observer_identity.pub
       },
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    subscriber = authenticated_client(instance, server_identity, observer_identity)
    assert :ok = Client.send_envelope(subscriber, %{type: "subscribe"})

    assert {:ok, %{"type" => "subscribe_result", "generation" => 1}} =
             Client.recv_envelope(subscriber)

    assert {:ok, relay_connection} =
             WebSocket.connect(connect_opts(instance, server_identity, relay_identity))

    holder = GenServer.whereis(LatticeCarrierServer.Holder.via(instance))
    assert {:monitors, [{:process, subscriber_socket}]} = Process.info(holder, :monitors)
    assert true = :erlang.suspend_process(subscriber_socket)

    relay_connection =
      try do
        assert {:ok, %{accepted: [first_id]}, first_connection} =
                 WebSocket.relay(relay_connection, first)

        assert first_id == first.id

        assert {:ok, %{accepted: [second_id]}, second_connection} =
                 WebSocket.relay(first_connection, second)

        assert second_id == second.id
        second_connection
      after
        assert true = :erlang.resume_process(subscriber_socket)
      end

    assert {:ok,
            %{
              "type" => "ops_available",
              "generation" => 3,
              "frontier" => [frontier]
            }} = Client.recv_envelope(subscriber)

    assert frontier == second.id
    assert {:error, :timeout} = Client.recv_envelope(subscriber, 100)
    assert :ok = Client.close(subscriber)
    assert :ok = WebSocket.close(relay_connection)
  end

  test "auth refusal telemetry distinguishes realm replica version and malformed challenges" do
    server_identity = Identity.from_seed("town-node", "carrier-server")
    trusted_identity = Identity.from_seed("instrument", "carrier-client")
    unknown_identity = Identity.from_seed("unknown", "unknown-client")
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{trusted_identity.realm_id => trusted_identity.pub},
       source: {:log, Log.new(@replica)},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    handler_id = {__MODULE__, make_ref()}

    assert :ok =
             Telemetry.attach(
               handler_id,
               [:lattice, :carrier, :auth_failure],
               &__MODULE__.handle_telemetry/4,
               self()
             )

    on_exit(fn -> Telemetry.detach(handler_id) end)
    port = LatticeCarrierServer.port(instance)

    assert_auth_rejected(port, :unknown_peer, fn server_nonce ->
      signed_challenge(unknown_identity, server_nonce: server_nonce)
    end)

    assert_auth_rejected(
      port,
      :wrong_replica,
      fn server_nonce ->
        signed_challenge(trusted_identity,
          replica: "replica:wrong",
          server_nonce: server_nonce
        )
      end
    )

    assert_auth_rejected(
      port,
      :unsupported_wire_version,
      fn server_nonce ->
        signed_challenge(trusted_identity,
          wire_version: Wire.version() + 1,
          server_nonce: server_nonce
        )
      end
    )

    assert_auth_rejected(
      port,
      :unsupported_session_version,
      fn server_nonce ->
        signed_challenge(trusted_identity,
          session_version: Session.session_version() + 1,
          server_nonce: server_nonce
        )
      end
    )

    assert_auth_rejected(port, :malformed_session, fn server_nonce ->
      Session.challenge(trusted_identity.realm_id, @replica,
        server_nonce: server_nonce,
        wire_version: Wire.version()
      )
    end)
  end

  test "push and live requests are refused without changing the served log" do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server")
    client_identity = Identity.from_seed("instrument", "carrier-client")
    served = Op.new(author, @replica, [], :command, {:post, "served"})
    rejected = Op.new(client_identity, @replica, [served.id], :command, {:post, "rejected"})
    log = @replica |> Log.new() |> Log.append!(served)
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, log},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, connection} =
             WebSocket.connect(connect_opts(instance, server_identity, client_identity))

    assert {:error, {:peer_error, "read_only"}} = WebSocket.push(connection, [rejected])
    assert {:error, {:peer_error, "read_only"}} = WebSocket.live(connection, %{typing: true})
    assert {:ok, [^served], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  test "relay remains read-only unless the server explicitly enables the realm" do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server")
    client_identity = Identity.from_seed("resident", "carrier-relay-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    relayed = Op.new(client_identity, @replica, [base.id], :command, {:post, "relayed"})
    log = @replica |> Log.new() |> Log.append!(base)
    instance = {:test, System.unique_integer([:positive])}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:log, log},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, connection} =
             WebSocket.connect(connect_opts(instance, server_identity, client_identity))

    assert {:error, {:peer_error, "read_only"}} = WebSocket.relay(connection, relayed)
    assert {:ok, [^base], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  @tag :tmp_dir
  test "a relay burst is limited per connection without blocking reads or a fresh drain", %{
    tmp_dir: tmp_dir
  } do
    author = Identity.from_seed("author", "carrier-server-rate-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-rate")
    relay_identity = Identity.from_seed("resident", "carrier-rate-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    first = Op.new(relay_identity, @replica, [base.id], :command, {:post, "drain one"})
    second = Op.new(relay_identity, @replica, [first.id], :command, {:post, "drain two"})
    third = Op.new(relay_identity, @replica, [second.id], :command, {:post, "drain three"})
    path = Path.join(tmp_dir, "matter.log")
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    client = authenticated_client(instance, server_identity, relay_identity)
    handler_id = {__MODULE__, make_ref()}

    assert :ok =
             Telemetry.attach(
               handler_id,
               [:lattice, :carrier, :rate_limited],
               &__MODULE__.handle_telemetry/4,
               self()
             )

    on_exit(fn -> Telemetry.detach(handler_id) end)

    for _request <- 1..240 do
      assert :ok = Client.send_envelope(client, %{type: "relay"})
    end

    reasons =
      for _response <- 1..240 do
        assert {:ok, %{"type" => "error", "reason" => reason}} =
                 Client.recv_envelope(client)

        reason
      end

    assert Enum.take(reasons, 120) == List.duplicate("malformed", 120)
    assert Enum.any?(reasons, &(&1 == "rate_limited"))

    assert_receive {:telemetry, [:lattice, :carrier, :rate_limited], %{},
                    %{peer_realm: peer_realm, side: :server}}

    assert peer_realm == relay_identity.realm_id
    assert :ok = Client.send_envelope(client, %{type: "frontier"})

    assert {:ok, %{"type" => "frontier_result", "ids" => [base_id]}} =
             Client.recv_envelope(client)

    assert base_id == base.id
    assert :ok = Client.close(client)

    assert {:ok, connection} =
             WebSocket.connect(connect_opts(instance, server_identity, relay_identity))

    connection =
      Enum.reduce([first, second, third], connection, fn op, connection ->
        assert {:ok, %{accepted: [relayed_id]}, connection} =
                 WebSocket.relay(connection, op)

        assert relayed_id == op.id
        connection
      end)

    assert :ok = WebSocket.close(connection)
  end

  @tag :tmp_dir
  test "an authorized realm relays one persisted op for a second observer", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-relay")
    relay_identity = Identity.from_seed("resident", "carrier-relay-client")
    observer_identity = Identity.from_seed("instrument", "carrier-relay-observer")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    relayed = Op.new(relay_identity, @replica, [base.id], :command, {:post, "relayed"})
    path = Path.join(tmp_dir, "matter.log")
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{
         relay_identity.realm_id => relay_identity.pub,
         observer_identity.realm_id => observer_identity.pub
       },
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, relay_connection} =
             WebSocket.connect(connect_opts(instance, server_identity, relay_identity))

    assert {:ok, %{accepted: [relayed_id], quarantined: [], rejected: [], pending: []},
            relay_connection} = WebSocket.relay(relay_connection, relayed)

    assert relayed_id == relayed.id

    assert {:ok, observer_connection} =
             WebSocket.connect(connect_opts(instance, server_identity, observer_identity))

    observer_relay =
      Op.new(observer_identity, @replica, [relayed.id], :command, {:post, "observer write"})

    assert {:error, {:peer_error, "read_only"}} =
             WebSocket.relay(observer_connection, observer_relay)

    assert {:error, {:peer_error, "read_only"}} =
             WebSocket.push(relay_connection, [observer_relay])

    assert {:error, {:peer_error, "read_only"}} =
             WebSocket.live(relay_connection, %{typing: true})

    assert {:ok, [^base, ^relayed], observer_connection} =
             WebSocket.pull(observer_connection, MapSet.new())

    assert {:ok, persisted} = Log.restore(path)
    assert persisted |> Log.op_ids() |> Enum.sort() == [base.id, relayed.id] |> Enum.sort()
    assert :ok = WebSocket.close(observer_connection)
    assert :ok = WebSocket.close(relay_connection)
  end

  @tag :tmp_dir
  test "an authenticated malformed relay is rejected without changing the frontier", %{
    tmp_dir: tmp_dir
  } do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-relay")
    relay_identity = Identity.from_seed("resident", "carrier-relay-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    path = Path.join(tmp_dir, "matter.log")
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    client = authenticated_client(instance, server_identity, relay_identity)
    assert :ok = Client.send_envelope(client, %{type: "relay"})

    assert {:ok, %{"type" => "error", "reason" => "malformed"}} =
             Client.recv_envelope(client)

    assert :ok = Client.send_envelope(client, %{type: "frontier"})

    assert {:ok, %{"type" => "frontier_result", "ids" => [base_id]}} =
             Client.recv_envelope(client)

    assert base_id == base.id
    assert :ok = Client.close(client)
  end

  @tag :tmp_dir
  test "relay reports quarantine rejection and pending without growing the frontier", %{
    tmp_dir: tmp_dir
  } do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-relay")
    relay_identity = Identity.from_seed("resident", "carrier-relay-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    bad_signature = Op.new(relay_identity, @replica, [base.id], :command, {:post, "bad"})
    bad_signature = %{bad_signature | sig: <<0::512>>}

    wrong_replica =
      Op.new(relay_identity, "replica:wrong", [], :command, {:post, "wrong replica"})

    missing_dep =
      Op.new(relay_identity, @replica, ["missing-op"], :command, {:post, "missing dep"})

    path = Path.join(tmp_dir, "matter.log")
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, connection} =
             WebSocket.connect(connect_opts(instance, server_identity, relay_identity))

    assert {:ok,
            %{accepted: [], quarantined: [{bad_id, :bad_signature}], rejected: [], pending: []},
            connection} = WebSocket.relay(connection, bad_signature)

    assert bad_id == bad_signature.id

    assert {:ok,
            %{accepted: [], quarantined: [], rejected: [{wrong_id, :wrong_replica}], pending: []},
            connection} = WebSocket.relay(connection, wrong_replica)

    assert wrong_id == wrong_replica.id

    assert {:ok, %{accepted: [], quarantined: [], rejected: [], pending: [pending_id]},
            connection} = WebSocket.relay(connection, missing_dep)

    assert pending_id == missing_dep.id
    assert {:ok, [^base], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  @tag :tmp_dir
  test "duplicate accepted and quarantined relays do not rewrite the source", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-relay")
    relay_identity = Identity.from_seed("resident", "carrier-relay-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    accepted = Op.new(relay_identity, @replica, [base.id], :command, {:post, "accepted"})
    bad_signature = Op.new(relay_identity, @replica, [accepted.id], :command, {:post, "bad"})
    bad_signature = %{bad_signature | sig: <<0::512>>}
    path = Path.join(tmp_dir, "matter.log")
    instance = {:test, System.unique_integer([:positive])}
    unchanged_timestamp = 1_600_000_000
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, connection} =
             WebSocket.connect(connect_opts(instance, server_identity, relay_identity))

    assert {:ok, %{accepted: [accepted_id]}, connection} =
             WebSocket.relay(connection, accepted)

    assert accepted_id == accepted.id
    assert :ok = File.touch(path, unchanged_timestamp)
    assert File.stat!(path, time: :posix).mtime == unchanged_timestamp

    assert {:ok, %{accepted: [], quarantined: [], rejected: [], pending: []}, connection} =
             WebSocket.relay(connection, accepted)

    assert File.stat!(path, time: :posix).mtime == unchanged_timestamp

    assert {:ok, %{quarantined: [{bad_id, :bad_signature}]}, connection} =
             WebSocket.relay(connection, bad_signature)

    assert bad_id == bad_signature.id
    assert :ok = File.touch(path, unchanged_timestamp)

    assert {:ok, %{quarantined: [{bad_id, :already_quarantined}]}, connection} =
             WebSocket.relay(connection, bad_signature)

    assert bad_id == bad_signature.id
    assert File.stat!(path, time: :posix).mtime == unchanged_timestamp
    assert {:ok, [^base, ^accepted], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  @tag :tmp_dir
  test "failed relay persistence keeps the old log through restart", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-relay-failure")
    relay_identity = Identity.from_seed("resident", "carrier-relay-failure-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    relayed = Op.new(relay_identity, @replica, [base.id], :command, {:post, "not persisted"})
    path = Path.join(tmp_dir, "matter.log")
    port = free_port()
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)
    source_bytes = File.read!(path)

    opts = [
      instance: instance,
      identity: server_identity,
      trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
      relay_realms: [relay_identity.realm_id],
      source: {:path, path},
      listener: [ip: {127, 0, 0, 1}, port: port]
    ]

    server = start_supervised!({LatticeCarrierServer, opts})
    connect_opts = connect_opts(instance, server_identity, relay_identity)
    assert {:ok, connection} = WebSocket.connect(connect_opts)

    handler_id = {__MODULE__, make_ref()}

    assert :ok =
             Telemetry.attach(
               handler_id,
               [:lattice, :carrier, :relay_failure],
               &__MODULE__.handle_telemetry/4,
               self()
             )

    on_exit(fn -> Telemetry.detach(handler_id) end)

    assert :ok = File.rm(path)
    assert :ok = File.mkdir(path)

    assert {:error, {:peer_error, "unavailable"}} = WebSocket.relay(connection, relayed)

    assert_receive {:telemetry, [:lattice, :carrier, :relay_failure], %{}, metadata}, 1_000
    assert match?({:persistence_failed, _reason}, metadata.reason)
    assert metadata.peer_realm == relay_identity.realm_id
    assert metadata.side == :server
    refute Map.has_key?(metadata, :path)
    refute Map.has_key?(metadata, :op)

    assert {:ok, [^base], connection} = WebSocket.pull(connection, MapSet.new())
    assert Path.wildcard("#{path}.tmp.*") == []
    assert :ok = WebSocket.close(connection)

    assert :ok = File.rmdir(path)
    assert :ok = File.write(path, source_bytes)

    monitor = Process.monitor(server)
    Process.exit(server, :kill)
    assert_receive {:DOWN, ^monitor, :process, ^server, :killed}, 1_000

    assert {:ok, connection} = connect_eventually(connect_opts, 2_000)
    assert {:ok, [^base], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  @tag :tmp_dir
  test "an acknowledged relay survives supervised server restart", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-relay-restart")
    relay_identity = Identity.from_seed("resident", "carrier-relay-restart-client")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    relayed = Op.new(relay_identity, @replica, [base.id], :command, {:post, "durable"})
    path = Path.join(tmp_dir, "matter.log")
    port = free_port()
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path)

    opts = [
      instance: instance,
      identity: server_identity,
      trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
      relay_realms: [relay_identity.realm_id],
      source: {:path, path},
      listener: [ip: {127, 0, 0, 1}, port: port]
    ]

    server = start_supervised!({LatticeCarrierServer, opts})
    connect_opts = connect_opts(instance, server_identity, relay_identity)
    assert {:ok, connection} = WebSocket.connect(connect_opts)
    assert {:ok, %{accepted: [relayed_id]}, connection} = WebSocket.relay(connection, relayed)
    assert relayed_id == relayed.id
    assert :ok = WebSocket.close(connection)

    monitor = Process.monitor(server)
    Process.exit(server, :kill)
    assert_receive {:DOWN, ^monitor, :process, ^server, :killed}, 1_000

    assert {:ok, connection} = connect_eventually(connect_opts, 2_000)
    assert {:ok, [^base, ^relayed], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  @tag :tmp_dir
  test "a path source restores and serves the configured log", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server")
    client_identity = Identity.from_seed("instrument", "carrier-client")
    op = Op.new(author, @replica, [], :command, {:post, "restored"})
    log = @replica |> Log.new() |> Log.append!(op)
    path = Path.join(tmp_dir, "matter.log")
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = Log.dump(log, path)

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{client_identity.realm_id => client_identity.pub},
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    assert {:ok, connection} =
             WebSocket.connect(connect_opts(instance, server_identity, client_identity))

    assert {:ok, [^op], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  test "invalid transport identity and trusted-peer configuration refuse startup" do
    identity = Identity.from_seed("town-node", "carrier-server")
    relay_identity = Identity.from_seed("resident", "carrier-relay-client")
    log = Log.new(@replica)

    assert {:error, {:invalid_config, :identity}} =
             LatticeCarrierServer.start_link(
               instance: {:invalid_identity, make_ref()},
               identity: :not_an_identity,
               trusted_peers: %{"instrument" => Identity.from_seed("instrument", "client").pub},
               source: {:log, log},
               listener: [port: 0]
             )

    assert {:error, {:invalid_config, :trusted_peers}} =
             LatticeCarrierServer.start_link(
               instance: {:invalid_trusted_peers, make_ref()},
               identity: identity,
               trusted_peers: %{"instrument" => :not_a_public_key},
               source: {:log, log},
               listener: [port: 0]
             )

    assert {:error, {:invalid_config, :state_reporter}} =
             LatticeCarrierServer.start_link(
               instance: {:invalid_state_reporter, make_ref()},
               identity: identity,
               trusted_peers: %{"instrument" => Identity.from_seed("instrument", "client").pub},
               state_reporter: String,
               source: {:log, log},
               listener: [port: 0]
             )

    assert {:error, {:invalid_config, :relay_realms}} =
             LatticeCarrierServer.start_link(
               instance: {:relay_requires_path, make_ref()},
               identity: identity,
               trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
               relay_realms: [relay_identity.realm_id],
               source: {:log, log},
               listener: [port: 0]
             )

    assert {:error, {:invalid_config, :relay_realms}} =
             LatticeCarrierServer.start_link(
               instance: {:relay_requires_trusted_realm, make_ref()},
               identity: identity,
               trusted_peers: %{"instrument" => Identity.from_seed("instrument", "client").pub},
               relay_realms: [relay_identity.realm_id],
               source: {:path, "/unused"},
               listener: [port: 0]
             )
  end

  @tag :tmp_dir
  test "missing and corrupt path sources refuse startup", %{tmp_dir: tmp_dir} do
    server_identity = Identity.from_seed("town-node", "carrier-server-invalid-source")
    client_identity = Identity.from_seed("instrument", "carrier-client-invalid-source")
    corrupt_path = Path.join(tmp_dir, "corrupt.log")
    assert :ok = File.write(corrupt_path, "not an Erlang term")

    previous_flag = Process.flag(:trap_exit, true)

    try do
      for path <- [Path.join(tmp_dir, "missing.log"), corrupt_path] do
        instance = {:invalid_source, System.unique_integer([:positive])}

        assert {:error, reason} =
                 LatticeCarrierServer.start_link(
                   instance: instance,
                   identity: server_identity,
                   trusted_peers: %{client_identity.realm_id => client_identity.pub},
                   source: {:path, path},
                   listener: [port: 0]
                 )

        assert inspect(reason) =~ "source_error"
      end
    after
      Process.flag(:trap_exit, previous_flag)
    end
  end

  @tag :tmp_dir
  test "a supervised fixed-port restart reloads the same path source", %{tmp_dir: tmp_dir} do
    author = Identity.from_seed("author", "carrier-server-author")
    server_identity = Identity.from_seed("town-node", "carrier-server-restart")
    client_identity = Identity.from_seed("instrument", "carrier-client-restart")
    op = Op.new(author, @replica, [], :command, {:post, "restart-stable"})
    path = Path.join(tmp_dir, "matter.log")
    port = free_port()
    instance = {:test, System.unique_integer([:positive])}
    assert :ok = @replica |> Log.new() |> Log.append!(op) |> Log.dump(path)

    opts = [
      instance: instance,
      identity: server_identity,
      trusted_peers: %{client_identity.realm_id => client_identity.pub},
      source: {:path, path},
      listener: [ip: {127, 0, 0, 1}, port: port]
    ]

    server = start_supervised!({LatticeCarrierServer, opts})
    connect_opts = connect_opts(instance, server_identity, client_identity)

    assert {:ok, connection} = WebSocket.connect(connect_opts)
    assert {:ok, [^op], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)

    monitor = Process.monitor(server)
    Process.exit(server, :kill)
    assert_receive {:DOWN, ^monitor, :process, ^server, :killed}, 1_000

    assert {:ok, connection} = connect_eventually(connect_opts, 2_000)
    assert LatticeCarrierServer.port(instance) == port
    assert {:ok, [^op], connection} = WebSocket.pull(connection, MapSet.new())
    assert :ok = WebSocket.close(connection)
  end

  def handle_telemetry(event, measurements, metadata, receiver) do
    send(receiver, {:telemetry, event, measurements, metadata})
  end

  defp assert_auth_rejected(port, expected_reason, challenge_builder) do
    assert {:ok, client} = Client.connect(hostname: "127.0.0.1", port: port, path: "/carrier")
    server_nonce = assert_server_nonce(client)
    challenge = challenge_builder.(server_nonce)
    assert :ok = Client.send_envelope(client, challenge)

    assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
             Client.recv_envelope(client)

    assert_receive {:telemetry, [:lattice, :carrier, :auth_failure], %{}, metadata}
    assert metadata.reason == expected_reason
    assert metadata.side == :server
    assert :ok = Client.close(client)
  end

  defp assert_server_nonce(client) do
    assert {:ok, frame} = Client.recv_envelope(client)

    assert {:ok, server_nonce} =
             Session.verify_nonce_frame(frame, expected_wire_version: Wire.version())

    server_nonce
  end

  defp signed_challenge(identity, opts) do
    replica = Keyword.get(opts, :replica, @replica)
    wire_version = Keyword.get(opts, :wire_version, Wire.version())
    session_version = Keyword.get(opts, :session_version, Session.session_version())
    server_nonce = Keyword.fetch!(opts, :server_nonce)

    identity.realm_id
    |> Session.challenge(replica,
      server_nonce: server_nonce,
      wire_version: wire_version,
      session_version: session_version
    )
    |> Session.sign_challenge(identity)
  end

  defp authenticated_client(instance, server_identity, client_identity) do
    assert {:ok, client} =
             Client.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               path: "/carrier"
             )

    server_nonce = assert_server_nonce(client)
    challenge = signed_challenge(client_identity, server_nonce: server_nonce)
    assert :ok = Client.send_envelope(client, challenge)
    assert {:ok, %{"type" => "carrier_hello"} = response} = Client.recv_envelope(client)

    assert :ok =
             Session.verify_response(challenge, response,
               expected_realm: server_identity.realm_id,
               expected_pubkey: server_identity.pub
             )

    client
  end

  defp connect_opts(instance, server_identity, client_identity) do
    [
      hostname: "127.0.0.1",
      port: LatticeCarrierServer.port(instance),
      identity: client_identity,
      realm: client_identity.realm_id,
      peer_realm: server_identity.realm_id,
      peer_pubkey: server_identity.pub,
      replica: @replica
    ]
  end

  defp connect_eventually(opts, timeout) do
    deadline = System.monotonic_time(:millisecond) + timeout
    connect_before(opts, deadline)
  end

  defp connect_before(opts, deadline) do
    case isolated_connect(opts) do
      {:ok, _connection} = connected ->
        connected

      {:error, _reason} = error ->
        if System.monotonic_time(:millisecond) < deadline do
          Process.sleep(25)
          connect_before(opts, deadline)
        else
          error
        end
    end
  end

  defp isolated_connect(opts) do
    caller = self()
    tag = make_ref()

    {pid, monitor} =
      spawn_monitor(fn ->
        send(caller, {tag, WebSocket.connect(opts)})
      end)

    receive do
      {^tag, result} ->
        Process.demonitor(monitor, [:flush])
        result

      {:DOWN, ^monitor, :process, ^pid, reason} ->
        {:error, reason}
    end
  end

  defp free_port do
    {:ok, socket} = :gen_tcp.listen(0, [:binary, active: false, reuseaddr: true])
    {:ok, {_ip, port}} = :inet.sockname(socket)
    :ok = :gen_tcp.close(socket)
    port
  end
end
