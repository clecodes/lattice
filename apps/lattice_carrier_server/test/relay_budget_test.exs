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

    first = authenticated_client(instance, server_identity, relay_identity)
    assert length(burst(first, 240)) == 240
    assert :ok = Client.close(first)

    second = authenticated_client(instance, server_identity, relay_identity)
    reasons = burst(second, 60)
    assert :ok = Client.close(second)

    assert Enum.count(reasons, &(&1 == "rate_limited")) >= 30
  end

  test "two realms on one instance have separate budgets" do
    instance = {:budget, System.unique_integer([:positive])}
    drain(instance, "realm-a")
    assert {:error, :rate_limited} = RelayBudget.take(instance, "realm-a")
    assert :ok = RelayBudget.take(instance, "realm-b")
  end

  test "one realm on two instances has separate budgets" do
    suffix = System.unique_integer([:positive])
    drain({:budget, suffix, 1}, "realm-a")
    assert {:error, :rate_limited} = RelayBudget.take({:budget, suffix, 1}, "realm-a")
    assert :ok = RelayBudget.take({:budget, suffix, 2}, "realm-a")
  end

  test "concurrent takes never grant more than the burst" do
    instance = {:budget, System.unique_integer([:positive])}

    granted =
      1..400
      |> Enum.map(fn _ -> Task.async(fn -> RelayBudget.take(instance, "realm-a") end) end)
      |> Task.await_many(10_000)
      |> Enum.count(&(&1 == :ok))

    # 120 burst plus whatever refills while the tasks run.
    assert granted >= 100
    assert granted <= 125
  end

  test "a drained budget refills" do
    instance = {:budget, System.unique_integer([:positive])}
    drain(instance, "realm-a")
    assert :ok = eventually(fn -> RelayBudget.take(instance, "realm-a") end, 40)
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

      error when attempts > 0 ->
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
