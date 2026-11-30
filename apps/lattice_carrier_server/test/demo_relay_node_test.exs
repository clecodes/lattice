defmodule LatticeCarrierServer.DemoRelayNodeTest do
  @moduledoc """
  Row 621: `scripts/demo_relay_node.exs` spawned exactly as a person runs it, in
  a separate BEAM OS process. Demo scaffolding only.

  The joiner and the stranger are not in the manifest's trusted peers; they
  reach the Treehouse routes only through the loopback admit endpoint, with
  disposable keys. `Lattice.Sim` is the oracle for ids, frames and verdicts.
  The relay never judges authority: the stranger's post is stored and served,
  and its `no_capability` verdict is computed over the pulled log. The macOS
  run uses the dev-only directory-sync approximation, so no durable-ack claim
  is made for macOS, and the harness `kill -9` claims no controlled stop.
  """

  use ExUnit.Case, async: false

  alias Lattice.{Authority, Identity, Log, Sim, Sync}
  alias Lattice.Carrier.WebSocket
  alias Treehouse.{Space, Thread}

  @moduletag timeout: 180_000
  @moduletag :tmp_dir

  @demo_script Path.expand("../../../scripts/demo_relay_node.exs", __DIR__)
  @pilot_script Path.expand("../priv/pilot_node.exs", __DIR__)
  @space_name "replica:treehouse:space:demo-admit"
  @thread_name "replica:treehouse:thread:demo-admit"
  @seed "demo-admit-node"

  setup do
    {:ok, _inets} = Application.ensure_all_started(:inets)
    :ok
  end

  test "the demo relay script admits a fresh key that reads and submits on the Space and Thread routes to the Sim ids",
       %{tmp_dir: dir} do
    oracle = oracle()
    fixture = fixture(dir)
    server = spawn_demo(fixture.manifest_path)

    # The founder (a manifest relay realm) relays the Sim baseline, grant included.
    relay_all!(server, fixture, fixture.founder, oracle.space_ops, :space)
    relay_all!(server, fixture, fixture.founder, oracle.thread_ops, :thread)

    # The joiner is not a trusted peer: unauthenticated until admitted.
    assert {:error, {:peer_error, "unauthenticated"}} = connect(server, :thread, fixture.joiner)

    assert {200, %{"realm" => realm}} = admit(server, fixture.joiner.identity.pub)
    assert realm == fixture.joiner.realm

    assert pulled_ids(server, :space, fixture.joiner) == oracle.space_ids

    assert pulled_ids(server, :thread, fixture.joiner) ==
             Enum.sort(Enum.map(oracle.thread_ops, & &1.id))

    assert {:ok, %{accepted: [post_id], quarantined: [], rejected: [], pending: []}} =
             relay(server, :thread, fixture.joiner, oracle.post)

    assert post_id == oracle.post.id

    # An admitted stranger is stored, not judged, by the relay.
    assert {200, _} = admit(server, fixture.stranger.identity.pub)

    assert {:ok, %{accepted: [stranger_id], quarantined: [], rejected: [], pending: []}} =
             relay(server, :thread, fixture.stranger, oracle.stranger_post)

    assert stranger_id == oracle.stranger_post.id

    pulled = pull(server, :thread, fixture.observer)
    assert Enum.sort(Enum.map(pulled, & &1.id)) == oracle.thread_ids

    for op <- pulled, do: assert(op == Map.fetch!(oracle.thread_by_id, op.id))

    {log, %{pending: []}} = Sync.deliver(Log.new(thread_replica()), pulled)
    reasons = Authority.analyze(Thread, log).reasons
    assert reasons[oracle.stranger_post.id] == :no_capability
    refute Map.has_key?(reasons, oracle.post.id)
    assert oracle.sim_verdicts[oracle.stranger_post.id] == {true, :no_capability}
    assert oracle.sim_verdicts[oracle.post.id] == false

    # Admission is not persisted: after kill -9 the joiner must re-admit.
    kill(server)
    restarted = spawn_demo(fixture.manifest_path)

    assert {:error, {:peer_error, "unauthenticated"}} =
             connect(restarted, :thread, fixture.joiner)

    assert {200, _} = admit(restarted, fixture.joiner.identity.pub)
    assert pulled_ids(restarted, :space, fixture.joiner) == oracle.space_ids
    assert pulled_ids(restarted, :thread, fixture.joiner) == oracle.thread_ids

    stop(restarted)
  end

  test "pilot_node.exs alone on the same manifest leaves the joiner unauthenticated and prints no DEMO_ADMIT_READY",
       %{tmp_dir: dir} do
    oracle = oracle()
    fixture = fixture(dir)
    server = spawn_node([@pilot_script, fixture.manifest_path])

    relay_all!(server, fixture, fixture.founder, oracle.space_ops, :space)
    assert server.admit_port == nil

    assert {:error, {:peer_error, "unauthenticated"}} = connect(server, :space, fixture.joiner)
    assert {:ok, conn} = connect(server, :space, fixture.observer)

    assert {:error, {:peer_error, "read_only"}} =
             WebSocket.relay(conn, hd(oracle.thread_ops))

    :ok = WebSocket.close(conn)

    Process.sleep(500)
    refute drain(server.port) =~ "DEMO_ADMIT_READY"
    stop(server)
  end

  test "the script exits 64 on bad arguments and prints PILOT_REFUSED for an unknown admit instance",
       %{tmp_dir: dir} do
    fixture = fixture(dir)

    for args <- [
          [],
          [fixture.manifest_path],
          [fixture.manifest_path, "--admit-instances", "space"],
          [fixture.manifest_path, "--admit-port", "0"],
          [fixture.manifest_path, "--admit-instances", "space", "--admit-port", "70000"],
          [fixture.manifest_path, "--admit-instances", ",", "--admit-port", "0"],
          [
            fixture.manifest_path,
            "--admit-instances",
            "space",
            "--admit-port",
            "0",
            "--seed",
            "x"
          ],
          [fixture.manifest_path, "extra", "--admit-instances", "space", "--admit-port", "0"]
        ] do
      {output, status} = run_script(args)
      assert status == 64, "args #{inspect(args)} exited #{status}:\n#{output}"
      assert output =~ "usage: demo_relay_node.exs"
    end

    {output, status} =
      run_script([fixture.manifest_path, "--admit-instances", "space,nope", "--admit-port", "0"])

    assert status == 1
    assert output =~ "PILOT_REFUSED"
    assert output =~ ~s({:demo_admission_refused, {:unknown_instance, "nope"}}), output
    refute output =~ "DEMO_ADMIT_READY"
  end

  # --- Sim oracle ---------------------------------------------------------------------

  defp space_replica, do: Authority.bind_replica(@space_name, founder_pub())
  defp thread_replica, do: Authority.bind_replica(@thread_name, founder_pub())
  defp founder_pub, do: Identity.from_seed("founder", "#{@seed}:founder").pub

  defp oracle do
    people = ["founder", "joiner", "stranger"]
    space = Sim.new(Space, @space_name, people, seed: @seed)
    {space, space_genesis} = Sim.create_replica(space, "founder")
    {space, create_space} = Sim.command(space, "founder", :create_space, ["Canopy"])

    thread = Sim.new(Thread, @thread_name, people, seed: @seed)
    {thread, thread_genesis} = Sim.create_replica(thread, "founder")
    {thread, create_thread} = Sim.command(thread, "founder", :create_thread, ["Canopy"])

    {_space, space_thread} =
      Sim.command(space, "founder", :create_thread, [Sim.replica(thread), "Canopy"])

    thread = Sim.sync_all(thread)

    {granted, delegation} =
      Sim.grant(thread, "founder", "joiner", ops: [:post, :author_edit, :author_tombstone])

    granted = Sim.sync_all(granted)
    grant = grant_op(granted, delegation)
    {granted, post} = Sim.command(granted, "joiner", :post, ["joined"], cap: delegation.id)
    granted = Sim.sync_all(granted)

    {judged, stranger_post} =
      Sim.command(granted, "stranger", :post, ["uninvited"], cap: :none)

    judged = Sim.sync_all(judged)

    space_ops = [space_genesis, create_space, space_thread]
    thread_ops = [thread_genesis, create_thread, grant]
    thread_all = thread_ops ++ [post, stranger_post]

    %{
      space_ops: space_ops,
      thread_ops: thread_ops,
      thread_by_id: Map.new(thread_all, &{&1.id, &1}),
      space_ids: space_ops |> Enum.map(& &1.id) |> Enum.sort(),
      thread_ids: thread_all |> Enum.map(& &1.id) |> Enum.sort(),
      post: post,
      stranger_post: stranger_post,
      sim_verdicts: %{
        post.id => Sim.quarantined(judged, "founder", post.id),
        stranger_post.id => Sim.quarantined(judged, "founder", stranger_post.id)
      }
    }
  end

  defp grant_op(sim, %{id: delegation_id}) do
    sim
    |> Sim.log("founder")
    |> Log.ops()
    |> Map.values()
    |> Enum.find(&match?({:grant, %{id: ^delegation_id}}, &1.body))
  end

  # --- manifest fixture ------------------------------------------------------------

  defp fixture(dir) do
    ids = Sim.new(Space, @space_name, ["founder", "joiner", "stranger"], seed: @seed)
    founder = Sim.identity(ids, "founder")
    joiner = Sim.identity(ids, "joiner")
    stranger = Sim.identity(ids, "stranger")
    observer = Identity.from_seed("observer", "#{@seed}-observer")

    replicas = %{space: space_replica(), thread: thread_replica()}
    logs = Map.new([:space, :thread], &{&1, Path.join(dir, "#{&1}.log")})
    for {name, path} <- logs, do: assert(:ok = Log.dump(Log.new(replicas[name]), path))

    # Only the founder and the observer are trusted peers; only the founder relays.
    instances =
      for name <- [:space, :thread] do
        {seed_hex, _service} = service_identity(name)
        identity_path = Path.join(dir, "#{name}.identity")
        File.write!(identity_path, seed_hex <> "\n")
        File.chmod!(identity_path, 0o600)

        %{
          "name" => Atom.to_string(name),
          "realm" => "relay-#{name}",
          "identity_file" => identity_path,
          "log_file" => logs[name],
          "listener" => %{"ip" => "127.0.0.1", "port" => 0},
          "trusted_peers" =>
            Enum.map(
              [founder, observer],
              &%{"realm" => &1.realm_id, "pubkey" => Base.encode64(&1.pub)}
            ),
          "relay_realms" => [founder.realm_id]
        }
      end

    manifest_path = Path.join(dir, "demo-admit-manifest.json")

    File.write!(
      manifest_path,
      Jason.encode!(%{
        "version" => 1,
        "health" => %{"ip" => "127.0.0.1", "port" => 0},
        "instances" => instances
      })
    )

    File.chmod!(manifest_path, 0o600)

    %{
      manifest_path: manifest_path,
      founder: %{identity: founder, realm: founder.realm_id},
      observer: %{identity: observer, realm: observer.realm_id},
      joiner: %{identity: joiner, realm: demo_realm(joiner.pub)},
      stranger: %{identity: stranger, realm: demo_realm(stranger.pub)},
      services: Map.new([:space, :thread], &{&1, elem(service_identity(&1), 1)})
    }
  end

  # Kept literal here so a change to the server derivation fails this test.
  defp demo_realm(pub), do: "demo-key-" <> Base.url_encode64(pub, padding: false)

  defp service_identity(name) do
    seed = :crypto.hash(:sha256, "#{@seed}-relay-#{name}-identity")
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)

    {Base.encode16(seed, case: :lower),
     %Identity{realm_id: "relay-#{name}", pub: pub, priv: priv}}
  end

  # --- carrier helpers ---------------------------------------------------------------

  defp replica_for(:space), do: space_replica()
  defp replica_for(:thread), do: thread_replica()

  defp connect(server, route, who) do
    %{port: port, pubkey: pubkey} = Map.fetch!(server.instances, Atom.to_string(route))
    service = Map.fetch!(server.services, route)
    assert pubkey == Base.encode64(service.pub)

    WebSocket.connect(
      hostname: "127.0.0.1",
      port: port,
      identity: who.identity,
      realm: who.realm,
      peer_realm: service.realm_id,
      peer_pubkey: service.pub,
      replica: replica_for(route)
    )
  end

  defp relay(server, route, who, op) do
    {:ok, conn} = connect(server, route, who)
    result = WebSocket.relay(conn, op)
    _ = WebSocket.close(conn)

    case result do
      {:ok, report, _conn} -> {:ok, report}
      {:error, _reason} = error -> error
    end
  end

  defp relay_all!(server, _fixture, who, ops, route) do
    for op <- ops do
      assert {:ok, %{accepted: [id], quarantined: [], rejected: [], pending: []}} =
               relay(server, route, who, op)

      assert id == op.id
    end
  end

  defp pull(server, route, who) do
    {:ok, conn} = connect(server, route, who)
    {:ok, ops, conn} = WebSocket.pull(conn, MapSet.new())
    :ok = WebSocket.close(conn)
    ops
  end

  defp pulled_ids(server, route, who),
    do: server |> pull(route, who) |> Enum.map(& &1.id) |> Enum.sort()

  defp admit(server, pub) do
    url = ~c"http://127.0.0.1:#{server.admit_port}/demo/admit"
    body = Jason.encode!(%{pubkey: Base.encode64(pub)})

    {:ok, {{_http, status, _reason}, _headers, response}} =
      :httpc.request(:post, {url, [], ~c"application/json", body}, [timeout: 5_000],
        body_format: :binary
      )

    {status, Jason.decode!(response)}
  end

  # --- OS process helpers (as in treehouse_route_boot_test.exs) -----------------------

  defp spawn_demo(manifest_path) do
    server =
      spawn_node([
        @demo_script,
        manifest_path,
        "--admit-instances",
        "space,thread",
        "--admit-port",
        "0"
      ])

    server = if server.admit_port, do: server, else: await_admit(server)
    assert is_integer(server.admit_port)
    server
  end

  defp spawn_node(script_args) do
    port =
      Port.open({:spawn_executable, elixir_bin()}, [
        :binary,
        :exit_status,
        :stderr_to_stdout,
        {:line, 4_096},
        {:args, code_path_args() ++ script_args},
        {:cd, repo_root()}
      ])

    os_pid = port |> Port.info(:os_pid) |> elem(1)

    on_exit(fn ->
      _ = System.cmd("kill", ["-9", Integer.to_string(os_pid)], stderr_to_stdout: true)
    end)

    {instances, admit_port} = await_ready(port, %{}, nil, [])

    %{
      port: port,
      os_pid: os_pid,
      instances: instances,
      admit_port: admit_port,
      services: Map.new([:space, :thread], &{&1, elem(service_identity(&1), 1)})
    }
  end

  defp await_ready(port, instances, admit_port, seen) do
    receive do
      {^port, {:data, {:eol, "INSTANCE " <> rest}}} ->
        [name, ws_port, pubkey] = String.split(String.trim(rest), " ")
        entry = %{port: String.to_integer(ws_port), pubkey: pubkey}
        await_ready(port, Map.put(instances, name, entry), admit_port, [rest | seen])

      {^port, {:data, {:eol, "DEMO_ADMIT_READY " <> bound}}} ->
        await_ready(port, instances, String.to_integer(String.trim(bound)), seen)

      {^port, {:data, {:eol, "PILOT_READY " <> _health}}} ->
        {instances, admit_port}

      {^port, {:data, {_eol, line}}} ->
        await_ready(port, instances, admit_port, [line | seen])

      {^port, {:exit_status, status}} ->
        flunk("node exited (#{status}) before READY:\n#{format_output(seen)}")
    after
      60_000 -> flunk("node never became ready:\n#{format_output(seen)}")
    end
  end

  defp await_admit(%{port: port} = server) do
    receive do
      {^port, {:data, {:eol, "DEMO_ADMIT_READY " <> bound}}} ->
        %{server | admit_port: String.to_integer(String.trim(bound))}

      {^port, {:data, {_eol, _line}}} ->
        await_admit(server)

      {^port, {:exit_status, status}} ->
        flunk("demo node exited (#{status}) before DEMO_ADMIT_READY")
    after
      60_000 -> flunk("demo node never printed DEMO_ADMIT_READY")
    end
  end

  defp drain(port, acc \\ []) do
    receive do
      {^port, {:data, {_eol, line}}} -> drain(port, [line | acc])
    after
      0 -> acc |> Enum.reverse() |> Enum.join("\n")
    end
  end

  defp stop(%{port: port}) do
    true = Port.command(port, "stop\n")
    assert_receive {^port, {:exit_status, 0}}, 10_000
  end

  defp kill(%{port: port, os_pid: os_pid}) do
    {_output, 0} = System.cmd("kill", ["-9", Integer.to_string(os_pid)], stderr_to_stdout: true)
    assert_receive {^port, {:exit_status, _status}}, 10_000
  end

  defp run_script(args) do
    System.cmd(elixir_bin(), code_path_args() ++ [@demo_script | args],
      cd: repo_root(),
      stderr_to_stdout: true
    )
  end

  defp code_path_args do
    :code.get_path()
    |> Enum.map(&List.to_string/1)
    |> Enum.filter(&String.contains?(&1, "_build"))
    |> Enum.flat_map(&["-pa", &1])
  end

  defp elixir_bin do
    shim = Path.expand("~/.asdf/shims/elixir")

    cond do
      File.exists?(shim) -> shim
      path = System.find_executable("elixir") -> path
      true -> flunk("no elixir executable available to spawn the demo node")
    end
  end

  defp repo_root, do: Path.expand("../../..", __DIR__)
  defp format_output(lines), do: lines |> Enum.reverse() |> Enum.join("\n")
end
