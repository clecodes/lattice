defmodule LatticeCarrierServer.AbuseBoundsTest do
  @moduledoc """
  Row 703: one visitor of the public demo relay cannot use up what the others
  need. Every case shows a refusal and an ordinary member or other source below
  the limit served. Every key here is a disposable key generated for the test.
  """

  use ExUnit.Case, async: false

  alias Lattice.{Identity, Log, Op}
  alias Lattice.Carrier.{Session, WebSocket, Wire}
  alias LatticeCarrierServer.{DemoAdmission, DemoSlots, Holder, PeerBounds, RelayBudget}
  alias LatticeCarrierServer.{Runtime, Source}
  alias LatticeCarrierServer.WebSocket, as: ServerSocket

  import LatticeCarrierServer.DemoSlotFixture, only: [disposable: 0, space_genesis: 1]

  @moduletag :tmp_dir
  @moduletag timeout: 180_000

  @header "x-lattice-source"
  @env [:manifest, :operator_root, :demo_admission, :demo_slots, :source_header, :peer_limits]

  setup %{tmp_dir: tmp_dir} do
    previous = Map.new(@env, &{&1, Application.fetch_env(:lattice_carrier_server, &1)})

    on_exit(fn ->
      :ok = safe_stop()

      Enum.each(previous, fn
        {key, {:ok, value}} -> Application.put_env(:lattice_carrier_server, key, value)
        {key, :error} -> Application.delete_env(:lattice_carrier_server, key)
      end)

      {:ok, _apps} = Application.ensure_all_started(:lattice_carrier_server)
    end)

    {:ok, _inets} = Application.ensure_all_started(:inets)

    space = instance_fixture(tmp_dir, "space", "replica:treehouse:test:space")
    manifest = write_manifest(tmp_dir, [space.entry])

    %{space: space, manifest: manifest, slots_dir: Path.join(tmp_dir, "slots")}
  end

  describe "source address" do
    test "the header is ignored unless configured, and honored only from a loopback peer" do
      Application.delete_env(:lattice_carrier_server, :source_header)
      plain = Source.of(req({127, 0, 0, 1}, "203.0.113.7"))
      assert plain == Source.of(req({127, 0, 0, 1}, nil))

      Application.put_env(:lattice_carrier_server, :source_header, "X-Lattice-Source")
      named = Source.of(req({127, 0, 0, 1}, "203.0.113.7"))
      assert named != plain
      assert named == Source.of(req({0, 0, 0, 0, 0, 0, 0, 1}, "203.0.113.7"))
      assert named == Source.of(req({203, 0, 113, 7}, nil))
      assert named == Source.of(req({127, 0, 0, 1}, "::ffff:203.0.113.7"))

      # A peer that is not the local proxy is keyed by its own address.
      assert Source.of(req({198, 51, 100, 9}, "203.0.113.7")) ==
               Source.of(req({198, 51, 100, 9}, nil))

      for bad <- [nil, "", "garbage", "203.0.113.7, 203.0.113.8", "203.0.113", <<255>>] do
        assert Source.of(req({127, 0, 0, 1}, bad)) == :unknown, inspect(bad)
      end
    end

    test "two IPv6 addresses in one /64 are one source; IPv4 is the full address" do
      Application.put_env(:lattice_carrier_server, :source_header, @header)
      of = &Source.of(req({127, 0, 0, 1}, &1))

      assert of.("2001:db8:1:2::1") == of.("2001:db8:1:2:ffff::9")
      assert of.("2001:db8:1:2::1") != of.("2001:db8:1:3::1")
      assert of.("203.0.113.7") != of.("203.0.113.8")
    end
  end

  describe "admit per source" do
    setup do
      Application.put_env(:lattice_carrier_server, :source_header, @header)
    end

    test "one address gets 8 at once, then retry-after; another still admits; a live key re-posts",
         %{
           manifest: manifest
         } do
      boot!(manifest, admission(), nil)
      keys = for _ <- 1..8, do: disposable()
      for key <- keys, do: assert({200, _, _} = admit(key, "203.0.113.1"))

      assert {429, %{"error" => "rate_limited"}, headers} = admit(disposable(), "203.0.113.1")
      assert String.to_integer(headers["retry-after"]) in 1..8
      assert {200, _, _} = admit(disposable(), "203.0.113.2")
      assert {200, _, _} = admit(hd(keys), "203.0.113.1")
    end

    test "one address holds no more than its live keys; another still admits", %{
      manifest: manifest
    } do
      boot!(manifest, admission(source_live_keys: 2), nil)
      first = disposable()
      assert {200, _, _} = admit(first, "203.0.113.1")
      assert {200, _, _} = admit(disposable(), "203.0.113.1")

      assert {429, _, headers} = admit(disposable(), "203.0.113.1")
      assert String.to_integer(headers["retry-after"]) in 86_000..86_400
      assert {200, _, _} = admit(disposable(), "203.0.113.2")
      assert {200, _, _} = admit(first, "203.0.113.1")
    end

    test "per-source limits are configurable up to the global default" do
      base = [instances: ["space"], port: 0]

      assert {:ok, %{limits: limits}} = DemoAdmission.parse_config(base)
      assert %{source_admits_burst: 8, source_admits_per_minute: 8, source_live_keys: 48} = limits

      high = [source_admits_burst: 999, source_admits_per_minute: 999, source_live_keys: 99_999]
      assert {:ok, %{limits: limits}} = DemoAdmission.parse_config(base ++ high)

      assert %{source_admits_burst: 10, source_admits_per_minute: 10, source_live_keys: 1_024} =
               limits

      assert {:ok, %{limits: slots}} = DemoSlots.parse_config(dir: "x")
      assert %{source_claims_per_hour: 4, source_slots: 6} = slots

      assert {:ok, %{limits: %{source_claims_per_hour: 6, source_slots: 16}}} =
               DemoSlots.parse_config(dir: "x", source_claims_per_hour: 99, source_slots: 99)
    end
  end

  describe "claim per source" do
    setup do
      Application.put_env(:lattice_carrier_server, :source_header, @header)
    end

    test "a source past its claim rate is refused; another claims; a re-claim is free", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(manifest, admission(), slots(slots_dir, source_claims_per_hour: 1))
      [a, b, c] = admitted(["203.0.113.1", "203.0.113.1", "203.0.113.2"])
      genesis = space_genesis(a).genesis

      assert {200, first, _} = claim(genesis, "203.0.113.1")
      assert {429, _, headers} = claim(space_genesis(b).genesis, "203.0.113.1")
      assert String.to_integer(headers["retry-after"]) in 1..3_600
      assert {200, _, _} = claim(space_genesis(c).genesis, "203.0.113.2")
      assert {200, ^first, _} = claim(genesis, "203.0.113.1")
    end

    test "a source holds no more than its slots, across a restart; an old claims.json boots", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      config = slots(slots_dir, source_slots: 1)
      boot!(manifest, admission(), config)
      [a, b, c] = admitted(["203.0.113.1", "203.0.113.1", "203.0.113.2"])
      genesis = space_genesis(a).genesis

      assert {200, _, _} = claim(genesis, "203.0.113.1")
      assert {503, %{"error" => "full"}, _} = claim(space_genesis(b).genesis, "203.0.113.1")
      assert {200, _, _} = claim(space_genesis(c).genesis, "203.0.113.2")
      assert {200, _, _} = claim(genesis, "203.0.113.1")

      boot!(manifest, admission(), config)
      [d] = admitted(["203.0.113.1"])
      assert {503, _, _} = claim(space_genesis(d).genesis, "203.0.113.1")

      # A claims.json written before this change names no source and counts for nobody.
      :ok = safe_stop()
      path = Path.join(slots_dir, "claims.json")
      %{"claims" => entries} = json = Jason.decode!(File.read!(path))
      assert Enum.all?(entries, &match?(%{"source" => _}, &1))
      old = %{json | "claims" => Enum.map(entries, &Map.delete(&1, "source"))}
      File.write!(path, Jason.encode!(old))

      boot!(manifest, admission(), config)
      assert {2, 16} = DemoSlots.status()
      [e] = admitted(["203.0.113.1"])
      assert {200, _, _} = claim(space_genesis(e).genesis, "203.0.113.1")
    end
  end

  describe "a per-source refusal spends nothing from the global bucket" do
    setup do
      Application.put_env(:lattice_carrier_server, :source_header, @header)
    end

    test "admit", %{manifest: manifest} do
      config = admission(admits_per_minute: 2, source_admits_burst: 1)
      boot!(manifest, config, nil)

      assert {200, _, _} = admit(disposable(), "203.0.113.1")
      for _ <- 1..3, do: assert({429, _, _} = admit(disposable(), "203.0.113.1"))
      assert {200, _, _} = admit(disposable(), "203.0.113.2")
    end

    test "claim", %{manifest: manifest, slots_dir: slots_dir} do
      config = slots(slots_dir, claims_per_hour: 2, source_claims_per_hour: 1)
      boot!(manifest, admission(), config)
      [a, b, c] = admitted(["203.0.113.1", "203.0.113.1", "203.0.113.2"])

      assert {200, _, _} = claim(space_genesis(a).genesis, "203.0.113.1")

      for _ <- 1..3,
          do: assert({429, _, _} = claim(space_genesis(b).genesis, "203.0.113.1"))

      assert {200, _, _} = claim(space_genesis(c).genesis, "203.0.113.2")
    end
  end

  describe "connections per peer" do
    test "a third socket of one demo key is refused; another key connects; closing frees a place",
         %{space: space, manifest: manifest} do
      Application.put_env(:lattice_carrier_server, :peer_limits, connections: 2)
      boot!(manifest, admission(), nil)
      key = disposable()

      assert {:ok, first} = connect_demo(space, key)
      assert {:ok, _second} = connect_demo(space, key)
      assert {:error, {:peer_error, "unavailable"}} = connect_demo(space, key)
      assert {:ok, _other} = connect_demo(space, disposable())

      :ok = WebSocket.close(first)
      await(fn -> match?({:ok, _}, connect_demo(space, key)) end)
    end

    test "one demo key is counted across instances, for connections and reads",
         %{space: space, tmp_dir: tmp_dir} do
      group = instance_fixture(tmp_dir, "group", "replica:treehouse:test:group")
      manifest = write_manifest(tmp_dir, [space.entry, group.entry])

      Application.put_env(:lattice_carrier_server, :peer_limits,
        connections: 2,
        read_burst: 30,
        read_per_second: 1
      )

      boot!(manifest, admission(instances: ["space", "group"]), nil)
      key = disposable()
      assert {:ok, _} = DemoAdmission.admit(key.pub)

      {one, "carrier_hello"} = socket(space, key, nil, :demo)
      {two, "carrier_hello"} = socket(group, key, nil, :demo)
      {_third, "unavailable"} = socket(group, key, nil, :demo)

      {_one, replies} = reads(one, 20)
      refute "rate_limited" in replies
      {_two, replies} = reads(two, 11)
      assert Enum.count(replies, &(&1 == "rate_limited")) == 1
    end

    test "a manifest realm is counted per source, and a re-challenge keeps its own place",
         %{space: space, manifest: manifest} do
      Application.put_env(:lattice_carrier_server, :source_header, @header)
      Application.put_env(:lattice_carrier_server, :peer_limits, connections: 2)
      boot!(manifest, nil, nil)

      {first, "carrier_hello"} = socket(space, space.founder, "203.0.113.1")
      {_second, "carrier_hello"} = socket(space, space.founder, "203.0.113.1")
      {refused, "unavailable"} = socket(space, space.founder, "203.0.113.1")
      refute refused.authenticated?
      {_other, "carrier_hello"} = socket(space, space.founder, "203.0.113.2")

      assert {%{authenticated?: true}, "carrier_hello"} =
               challenge(first, space, space.founder)
    end

    test "with a source header, one source is bounded across keys; without it, it is not",
         %{space: space, manifest: manifest} do
      Application.put_env(:lattice_carrier_server, :peer_limits, source_connections: 2)
      boot!(manifest, admission(), nil)
      keys = for _ <- 1..3, do: disposable()
      for key <- keys, do: assert({:ok, _} = DemoAdmission.admit(key.pub))
      [a, b, c] = keys

      for key <- keys, do: assert({_, "carrier_hello"} = socket(space, key, nil, :demo))

      Application.put_env(:lattice_carrier_server, :source_header, @header)
      {_, "carrier_hello"} = socket(space, a, "203.0.113.1", :demo)
      {_, "carrier_hello"} = socket(space, b, "203.0.113.1", :demo)
      {_, "unavailable"} = socket(space, c, "203.0.113.1", :demo)
      {_, "carrier_hello"} = socket(space, c, "203.0.113.2", :demo)
    end

    test "a real listener reads the source header of the upgrade", %{
      space: space,
      manifest: manifest
    } do
      Application.put_env(:lattice_carrier_server, :source_header, "X-Lattice-Source")
      Application.put_env(:lattice_carrier_server, :peer_limits, source_connections: 1)
      boot!(manifest, nil, nil)

      assert raw_auth(space, "203.0.113.1") == "carrier_hello"
      assert raw_auth(space, "203.0.113.1") == "unavailable"
      assert raw_auth(space, "203.0.113.2") == "carrier_hello"
    end
  end

  describe "a relay configured without these limits" do
    test "bounds neither the connections nor the reads of one persona", %{
      space: space,
      manifest: manifest
    } do
      boot!(manifest, nil, nil)

      for _ <- 1..70,
          do: assert({_state, "carrier_hello"} = socket(space, space.founder, nil))

      peer = PeerBounds.peer(false, "space", space.founder.realm_id, :local)
      for _ <- 1..40_000, do: assert(:ok = PeerBounds.read(peer))
    end

    test "gives one address the whole global admit burst and claim hour", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(manifest, admission(), slots(slots_dir, []))
      keys = admitted(List.duplicate(nil, 10))
      assert {429, _, _} = admit(disposable(), nil)

      for key <- Enum.take(keys, 6),
          do: assert({200, _, _} = claim(space_genesis(key).genesis, nil))

      assert {429, _, _} = claim(space_genesis(Enum.at(keys, 6)).genesis, nil)
    end
  end

  describe "the counting process" do
    for how <- [:crash, :normal_stop] do
      test "ends the connections it counted on a #{how}, and counts again after", %{
        space: space,
        manifest: manifest
      } do
        restarts_counter(space, manifest, unquote(how))
      end
    end
  end

  describe "reads per peer" do
    test "two sockets of one peer share a bucket; another source still reads", %{
      manifest: manifest
    } do
      Application.put_env(:lattice_carrier_server, :peer_limits,
        read_burst: 30,
        read_per_second: 1
      )

      boot!(manifest, nil, nil)
      reader = %{authenticated?: true, holder: Holder.via("space"), instance: "space"}
      one = Map.merge(reader, %{peer_realm: "shared-seed", source: "v4:203.0.113.1"})

      {one, replies} = reads(one, 20)
      refute "rate_limited" in replies
      {_two, replies} = reads(one |> Map.drop([:read_token_units, :read_refilled_at_ms]), 11)
      assert List.last(replies) == "rate_limited"
      assert Enum.count(replies, &(&1 == "rate_limited")) == 1

      {_other, replies} = reads(%{one | source: "v4:203.0.113.2"}, 1)
      assert replies == ["frontier_result"]
    end

    test "the sweep does not refill a bucket before it has refilled" do
      key = {:read, make_ref()}
      now = RelayBudget.now()
      take = &RelayBudget.take_from(key, 30, 1, &1)
      for _ <- 1..30, do: assert(:ok = take.(now))

      RelayBudget.sweep(now + 11_000)
      assert {:error, :rate_limited} = take.(now)

      RelayBudget.sweep(now + 31_000)
      assert :ok = take.(now)
    end
  end

  defp restarts_counter(space, manifest, how) do
    Application.put_env(:lattice_carrier_server, :peer_limits, connections: 1)
    boot!(manifest, admission(), nil)
    key = disposable()
    assert {:ok, first} = connect_demo(space, key)
    refute match?({:error, _closed}, WebSocket.pull(first, MapSet.new()))
    assert {:error, {:peer_error, "unavailable"}} = connect_demo(space, key)

    [{_id, counter, _type, _modules}] = Supervisor.which_children(PeerBounds.Registry)
    if how == :crash, do: Process.exit(counter, :kill), else: GenServer.stop(counter)

    await(fn -> match?({:error, _closed}, WebSocket.pull(first, MapSet.new())) end)
    await(fn -> match?({:ok, _}, connect_demo(space, key)) end)
    assert {:error, {:peer_error, "unavailable"}} = connect_demo(space, key)
  end

  # --- sockets ---------------------------------------------------------------------------

  defp connect_demo(fixture, key) do
    WebSocket.connect(
      hostname: "127.0.0.1",
      port: LatticeCarrierServer.port(fixture.name),
      identity: key,
      realm: demo_realm(admit!(key)),
      peer_realm: fixture.server.realm_id,
      peer_pubkey: fixture.server.pub,
      replica: fixture.replica
    )
  end

  defp admit!(key) do
    {:ok, _admitted} = DemoAdmission.admit(key.pub)
    key
  end

  defp demo_realm(key), do: DemoAdmission.realm_for(key.pub)

  # The listener's handler driven as Cowboy drives it, from a chosen source.
  defp socket(fixture, identity, source, kind \\ :manifest) do
    base = %{
      holder: Holder.via(fixture.name),
      instance: fixture.name,
      trusted_peers: %{fixture.founder.realm_id => fixture.founder.pub},
      authenticated?: false
    }

    headers = if source, do: %{@header => source}, else: %{}
    req = %{peer: {{127, 0, 0, 1}, 40_000}, headers: headers}
    {:cowboy_websocket, _req, state, _opts} = ServerSocket.init(req, base)
    {:reply, _nonce, state} = ServerSocket.websocket_init(state)
    challenge(state, fixture, identity, kind)
  end

  defp challenge(state, fixture, identity, kind \\ :manifest) do
    realm = if kind == :demo, do: demo_realm(identity), else: identity.realm_id
    frame = signed_challenge(fixture, identity, realm, state.server_nonce)

    {:reply, {:text, reply}, state} =
      ServerSocket.websocket_handle({:text, Jason.encode!(frame)}, state)

    {state, reply_kind(Jason.decode!(reply))}
  end

  defp reply_kind(%{"type" => "error", "reason" => reason}), do: reason
  defp reply_kind(%{"type" => type}), do: type

  defp signed_challenge(fixture, identity, realm, server_nonce) do
    realm
    |> Session.challenge(fixture.replica,
      server_nonce: server_nonce,
      wire_version: Wire.version()
    )
    |> Session.sign_challenge(identity)
  end

  defp reads(state, count) do
    Enum.map_reduce(1..count, state, fn _n, state ->
      {:reply, {:text, reply}, state} =
        ServerSocket.websocket_handle({:text, ~s({"type":"frontier"})}, state)

      {reply_kind(Jason.decode!(reply)), state}
    end)
    |> then(fn {replies, state} -> {state, replies} end)
  end

  # A hand-written upgrade, as the Elixir client sends no header of ours. A zero
  # mask key leaves the client frame's payload unchanged.
  defp raw_auth(fixture, source) do
    port = LatticeCarrierServer.port(fixture.name)
    {:ok, tcp} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])

    :ok =
      :gen_tcp.send(tcp, [
        "GET /carrier HTTP/1.1\r\nhost: relay\r\nupgrade: websocket\r\nconnection: Upgrade\r\n",
        "sec-websocket-version: 13\r\nsec-websocket-key: #{Base.encode64("0123456789abcdef")}\r\n",
        "x-lattice-source: #{source}\r\n\r\n"
      ])

    {head, rest} = read_until(tcp, "", "\r\n\r\n")
    assert head =~ "101"
    {%{"nonce" => nonce}, rest} = read_frame(tcp, rest)

    payload =
      Jason.encode!(signed_challenge(fixture, fixture.founder, fixture.founder.realm_id, nonce))

    frame = <<0x81, 1::1, 126::7, byte_size(payload)::16, 0::32, payload::binary>>
    :ok = :gen_tcp.send(tcp, frame)
    {reply, _rest} = read_frame(tcp, rest)
    # Left open: the next upgrade must still find this one counted.
    reply_kind(reply)
  end

  defp read_until(tcp, buffer, mark) do
    case String.split(buffer, mark, parts: 2) do
      [head, rest] ->
        {head, rest}

      [_partial] ->
        {:ok, more} = :gen_tcp.recv(tcp, 0, 5_000)
        read_until(tcp, buffer <> more, mark)
    end
  end

  defp read_frame(_tcp, <<0x81, 0::1, 126::7, size::16, json::binary-size(size), rest::binary>>),
    do: {Jason.decode!(json), rest}

  defp read_frame(_tcp, <<0x81, 0::1, size::7, json::binary-size(size), rest::binary>>)
       when size < 126,
       do: {Jason.decode!(json), rest}

  defp read_frame(tcp, buffer) do
    {:ok, more} = :gen_tcp.recv(tcp, 0, 5_000)
    read_frame(tcp, buffer <> more)
  end

  defp await(fun, attempts \\ 200) do
    cond do
      fun.() ->
        :ok

      attempts == 0 ->
        flunk("condition never held")

      true ->
        Process.sleep(25)
        await(fun, attempts - 1)
    end
  end

  # --- requests --------------------------------------------------------------------------

  defp req(ip, header) do
    headers = if header, do: %{@header => header}, else: %{}
    %{peer: {ip, 40_000}, headers: headers}
  end

  defp admit(key, source), do: post("/demo/admit", %{pubkey: Base.encode64(key.pub)}, source)

  defp admitted(sources) do
    for source <- sources do
      key = disposable()
      assert {200, _, _} = admit(key, source)
      key
    end
  end

  defp claim(%Op{} = op, source),
    do: post("/demo/slots/claim", %{genesis: Wire.encode_op(op)}, source)

  defp post(path, body, source) do
    url = ~c"http://127.0.0.1:#{DemoAdmission.port()}#{path}"

    headers =
      if source, do: [{String.to_charlist(@header), String.to_charlist(source)}], else: []

    request = {url, headers, ~c"application/json", Jason.encode!(body)}

    {:ok, {{_http, status, _reason}, headers, response}} =
      :httpc.request(:post, request, [timeout: 60_000], body_format: :binary)

    headers = Map.new(headers, fn {k, v} -> {List.to_string(k), List.to_string(v)} end)
    {status, Jason.decode!(response), headers}
  end

  # --- deployment fixture ----------------------------------------------------------------

  defp admission(overrides \\ []), do: Keyword.merge([instances: ["space"], port: 0], overrides)
  defp slots(dir, overrides), do: [dir: dir, base_port: 0] ++ overrides

  defp instance_fixture(tmp_dir, name, replica) do
    founder = Identity.from_seed("founder-#{name}", "abuse-founder-#{name}")
    base = Op.new(founder, replica, [], :command, {:post, ["base #{name}"]})

    dir = Path.join(tmp_dir, name)
    File.mkdir_p!(dir)
    log_path = Path.join(dir, "#{name}.log")
    :ok = replica |> Log.new() |> Log.append!(base) |> Log.dump(log_path)

    seed = :crypto.hash(:sha256, "abuse-server-#{name}-#{Path.basename(tmp_dir)}")
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    server = %Identity{realm_id: "relay-#{name}", pub: pub, priv: priv}

    identity_path = Path.join(dir, "identity")
    File.write!(identity_path, Base.encode16(seed, case: :lower))
    File.chmod!(identity_path, 0o600)

    entry = %{
      "name" => name,
      "realm" => server.realm_id,
      "identity_file" => identity_path,
      "log_file" => log_path,
      "listener" => %{"ip" => "127.0.0.1", "port" => 0},
      "trusted_peers" => [
        %{"realm" => founder.realm_id, "pubkey" => Base.encode64(founder.pub)}
      ],
      "relay_realms" => [founder.realm_id]
    }

    %{name: name, replica: replica, founder: founder, server: server, entry: entry}
  end

  defp write_manifest(tmp_dir, entries) do
    path = Path.join(tmp_dir, "manifest.json")
    File.write!(path, Jason.encode!(%{"version" => 1, "instances" => entries}))
    path
  end

  defp boot!(manifest_path, admission, slots) do
    :ok = safe_stop()
    Application.put_env(:lattice_carrier_server, :manifest, manifest_path)
    Application.put_env(:lattice_carrier_server, :demo_admission, admission)

    if slots,
      do: Application.put_env(:lattice_carrier_server, :demo_slots, slots),
      else: Application.delete_env(:lattice_carrier_server, :demo_slots)

    {:ok, _apps} = Application.ensure_all_started(:lattice_carrier_server)
    assert %{} = Runtime.deployment()
    :ok
  end

  defp safe_stop do
    case Application.stop(:lattice_carrier_server) do
      :ok -> :ok
      {:error, {:not_started, :lattice_carrier_server}} -> :ok
    end
  end
end
