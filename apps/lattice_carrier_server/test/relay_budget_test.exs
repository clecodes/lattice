defmodule LatticeCarrierServer.RelayBudgetTest do
  use ExUnit.Case, async: false

  alias Lattice.Carrier.Session
  alias Lattice.{Identity, Log, Op}
  alias Lattice.Transport.WebSocket.Client
  alias LatticeCarrierServer.RelayBudget

  @replica "replica:carrier-server:relay-budget"

  @tag :tmp_dir
  test "reconnecting does not reset a realm's relay budget", %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    author = Identity.from_seed("author", "relay-budget-author-#{suffix}")
    server_identity = Identity.from_seed("town-node", "relay-budget-server-#{suffix}")
    relay_identity = Identity.from_seed("resident", "relay-budget-client-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    path = Path.join(tmp_dir, "matter.log")
    instance = {:relay_budget, suffix}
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

    # Leave the realm one token, taken at an instant an hour ahead: no take before then is
    # credited a refill, so the counts below do not depend on how long anything takes.
    later = RelayBudget.now() + 3_600_000
    for _ <- 1..119, do: assert(:ok = RelayBudget.take(instance, relay_identity.realm_id, later))

    first = authenticated_client(instance, server_identity, relay_identity)
    reasons = burst(first, 3)
    assert :ok = Client.close(first)
    # The socket spends the realm's last token, then is refused.
    assert Enum.count(reasons, &(&1 == "rate_limited")) == 2

    second = authenticated_client(instance, server_identity, relay_identity)
    reasons = burst(second, 3)
    assert :ok = Client.close(second)
    assert reasons == ["rate_limited", "rate_limited", "rate_limited"]
  end

  @tag :tmp_dir
  test "a realm refusal keeps the socket's own debit", %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    author = Identity.from_seed("author", "relay-budget-debit-author-#{suffix}")
    server_identity = Identity.from_seed("town-node", "relay-budget-debit-server-#{suffix}")
    relay_identity = Identity.from_seed("resident", "relay-budget-debit-client-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    path = Path.join(tmp_dir, "matter.log")
    instance = {:relay_budget_debit, suffix}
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

    # Drain the realm at an instant an hour ahead, so it refuses every take below.
    later = RelayBudget.now() + 3_600_000
    for _ <- 1..120, do: assert(:ok = RelayBudget.take(instance, relay_identity.realm_id, later))

    parent = self()
    realm = relay_identity.realm_id
    handler = {__MODULE__, make_ref()}

    assert :ok =
             Lattice.Carrier.Telemetry.attach(
               handler,
               [:lattice, :carrier, :rate_limited],
               fn _event, _measurements, meta, pid ->
                 if meta.peer_realm == realm, do: send(pid, {:rate_limited, meta.scope})
               end,
               parent
             )

    on_exit(fn -> Lattice.Carrier.Telemetry.detach(handler) end)

    client = authenticated_client(instance, server_identity, relay_identity)
    count = 300
    started = System.monotonic_time(:millisecond)
    reasons = burst(client, count)
    elapsed = System.monotonic_time(:millisecond) - started
    assert :ok = Client.close(client)
    assert Enum.all?(reasons, &(&1 == "rate_limited"))

    scopes =
      Enum.frequencies(
        for _ <- 1..count do
          assert_receive {:rate_limited, scope}, 1_000
          scope
        end
      )

    # The socket burst is 120; it refills 12 tokens a second while the burst runs.
    assert Map.get(scopes, :realm, 0) <= 120 + div(elapsed * 12, 1_000) + 1
    assert Map.get(scopes, :socket, 0) >= 1
    assert Map.get(scopes, :realm, 0) + Map.get(scopes, :socket, 0) == count
  end

  test "two realms on one instance have separate budgets" do
    instance = {:budget, System.unique_integer([:positive])}
    now = drain(instance, "realm-a")
    assert {:error, :rate_limited} = RelayBudget.take(instance, "realm-a", now)
    assert :ok = RelayBudget.take(instance, "realm-b", now)
  end

  test "one realm on two instances has separate budgets" do
    suffix = System.unique_integer([:positive])
    now = drain({:budget, suffix, 1}, "realm-a")
    assert {:error, :rate_limited} = RelayBudget.take({:budget, suffix, 1}, "realm-a", now)
    assert :ok = RelayBudget.take({:budget, suffix, 2}, "realm-a", now)
  end

  test "concurrent takes grant exactly the burst and lose no token to a race" do
    instance = {:budget, System.unique_integer([:positive])}
    # One fixed instant: no refill, so the count depends only on the bucket arithmetic.
    now = RelayBudget.now()

    granted =
      1..400
      |> Enum.map(fn _ -> Task.async(fn -> RelayBudget.take(instance, "realm-a", now) end) end)
      |> Task.await_many(10_000)
      |> Enum.count(&(&1 == :ok))

    assert granted == 120
  end

  test "as many concurrent takes as tokens are all granted, however many races they lose" do
    now = RelayBudget.now()
    parent = self()

    # Released together, so each take races the others for the same row. With
    # no surplus contender, a take that gave up while tokens remained would show.
    for round <- 1..20 do
      instance = {:budget, System.unique_integer([:positive]), round}

      pids =
        for _ <- 1..120 do
          spawn_link(fn ->
            receive do
              :go -> send(parent, {:taken, RelayBudget.take(instance, "realm-a", now)})
            end
          end)
        end

      Enum.each(pids, &send(&1, :go))

      results =
        for _ <- pids do
          receive do
            {:taken, result} -> result
          after
            10_000 -> flunk("a take did not answer")
          end
        end

      assert Enum.all?(results, &(&1 == :ok)),
             "round #{round}: #{inspect(Enum.frequencies(results))}"

      assert {:error, :rate_limited} = RelayBudget.take(instance, "realm-a", now)
    end
  end

  test "a drained budget refills over wall-clock time" do
    instance = {:budget, System.unique_integer([:positive])}
    drain(instance, "realm-a")
    # One token takes about 84 ms; allow several seconds for a loaded scheduler.
    assert :ok = eventually(fn -> RelayBudget.take(instance, "realm-a") end, 200)
  end

  test "an idle row is swept and the budget is full again" do
    instance = {:budget, System.unique_integer([:positive])}
    key = :erlang.term_to_binary({instance, "realm-a"})
    now = drain(instance, "realm-a")

    # Every test in this application shares the table, so look only at this test's own row.
    RelayBudget.sweep(now)
    assert [_row] = :ets.lookup(RelayBudget.table(), key)
    assert {:error, :rate_limited} = RelayBudget.take(instance, "realm-a", now)

    RelayBudget.sweep(now + 11_000)
    assert [] = :ets.lookup(RelayBudget.table(), key)
    for _ <- 1..120, do: assert(:ok = RelayBudget.take(instance, "realm-a", now + 11_000))
  end

  defp drain(instance, realm) do
    # Take at one fixed instant so no refill is credited while draining.
    now = RelayBudget.now()
    for _ <- 1..120, do: assert(:ok = RelayBudget.take(instance, realm, now))
    assert {:error, :rate_limited} = RelayBudget.take(instance, realm, now)
    now
  end

  defp eventually(fun, attempts) do
    case fun.() do
      :ok ->
        :ok

      _error when attempts > 0 ->
        Process.sleep(25)
        eventually(fun, attempts - 1)

      error ->
        error
    end
  end

  defp burst(client, count) do
    for _request <- 1..count do
      assert :ok = Client.send_envelope(client, %{type: "relay"})
    end

    for _response <- 1..count do
      assert {:ok, %{"type" => "error", "reason" => reason}} = Client.recv_envelope(client)
      reason
    end
  end

  defp authenticated_client(instance, server_identity, client_identity) do
    assert {:ok, client} =
             Client.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               path: "/carrier"
             )

    assert {:ok, frame} = Client.recv_envelope(client)

    assert {:ok, server_nonce} =
             Session.verify_nonce_frame(frame,
               expected_wire_version: Lattice.Carrier.Wire.version()
             )

    challenge =
      client_identity.realm_id
      |> Session.challenge(@replica,
        server_nonce: server_nonce,
        wire_version: Lattice.Carrier.Wire.version(),
        session_version: Session.session_version()
      )
      |> Session.sign_challenge(client_identity)

    assert :ok = Client.send_envelope(client, challenge)
    assert {:ok, %{"type" => "carrier_hello"} = response} = Client.recv_envelope(client)

    assert :ok =
             Session.verify_response(challenge, response,
               expected_realm: server_identity.realm_id,
               expected_pubkey: server_identity.pub
             )

    client
  end
end
