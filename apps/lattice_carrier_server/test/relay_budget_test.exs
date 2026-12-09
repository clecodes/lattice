defmodule LatticeCarrierServer.RelayBudgetTest do
  use ExUnit.Case, async: false

  alias Lattice.Carrier.Session
  alias Lattice.{Identity, Log, Op}
  alias Lattice.Transport.WebSocket.Client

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
