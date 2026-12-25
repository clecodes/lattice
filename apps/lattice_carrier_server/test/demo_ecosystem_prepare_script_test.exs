defmodule LatticeCarrierServer.DemoEcosystemPrepareScriptTest do
  @moduledoc """
  Row 763: `scripts/demo_ecosystem_prepare.exs` run as a person runs it, in a separate BEAM OS
  process, into disposable directories. Demo scaffolding only. Assertions compare public keys and
  booleans; a seed value never appears in an assertion or a message.
  """

  use ExUnit.Case, async: false

  alias Lattice.{Authority, Identity, Log, Op, Sync}
  alias Lattice.Authority.Delegation
  alias Lattice.Carrier.WebSocket
  alias LatticeCarrierServer.DemoSlotFixture, as: Slots

  @moduletag :tmp_dir
  @moduletag timeout: 240_000

  @prepare Path.expand("../../../scripts/demo_ecosystem_prepare.exs", __DIR__)
  @pilot Path.expand("../priv/pilot_node.exs", __DIR__)

  @key_fields ["pubkey", "peer_pubkey", "expectedPeerPubkey"]

  @logs [
    {"treehouse_space", Treehouse.Space},
    {"treehouse_thread", Treehouse.Thread},
    {"township_matter", Township.Matter},
    {"toolshed_shed", Toolshed.Shed},
    {"toolshed_tool", Toolshed.Tool}
  ]

  setup do
    for {_, mod} <- @logs, do: Code.ensure_loaded!(mod)
    :ok
  end

  test "two fresh prepares give different server keys and different genesis authors", %{
    tmp_dir: dir
  } do
    a = prepare!(Path.join(dir, "a"))
    b = prepare!(Path.join(dir, "b"))

    assert peer_pubkeys(a) != [] and length(peer_pubkeys(a)) == 5
    assert Enum.all?(Enum.zip(peer_pubkeys(a), peer_pubkeys(b)), fn {x, y} -> x != y end)
    assert Enum.all?(Enum.zip(roots(a), roots(b)), fn {x, y} -> x != y end)
  end

  test "no published seed is the root of any replica", %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "export"), ["--export-demo-seeds"])
    roots = roots(fixture)
    published = Path.wildcard(Path.join([fixture, "public_seeds", "*.json"]))

    assert published != []
    assert Enum.all?(roots, &is_binary/1)

    leaked? =
      Enum.any?(published, fn file ->
        seed =
          file
          |> File.read!()
          |> Jason.decode!()
          |> Map.fetch!("seedHex")
          |> Base.decode16!(case: :mixed)

        {pub, _priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
        pub in roots
      end)

    refute leaked?
  end

  test "the endpoint summary holds no filesystem path", %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "paths"))
    summary = fixture |> Path.join("demo-endpoints.json") |> File.read!() |> Jason.decode!()

    # A base64 key can begin with "/", so the public key fields are exempt by name.
    refute Enum.any?(keys_and_strings(summary), fn
             {:key, k} -> k in ["manifest_path", "seed_file"]
             {:string, k, s} -> k not in @key_fields and path_like?(s, fixture)
           end)
  end

  test "a genesis self-issued by a disposable key is quarantined on all five logs", %{
    tmp_dir: dir
  } do
    fixture = prepare!(Path.join(dir, "unbound"))

    honored =
      for {name, mod} <- @logs, intruder_honored?(fixture, name, mod), do: name

    assert honored == [], "intruder genesis was honored on #{inspect(honored)}"
  end

  test "the fixture has no founder seed and the root is in no export and no peer list", %{
    tmp_dir: dir
  } do
    fixture = prepare!(Path.join(dir, "rootless"), ["--export-demo-seeds"])
    root_pub = pub_of(Path.join([fixture, "identities", "root.seed"]))

    refute File.exists?(Path.join([fixture, "identities", "participant_founder.seed"]))
    refute File.exists?(Path.join([fixture, "public_seeds", "founder.json"]))

    assert Enum.sort(
             Enum.map(
               Path.wildcard(Path.join([fixture, "public_seeds", "*.json"])),
               &Path.basename/1
             )
           ) ==
             ["neighbor.json", "observer.json", "steward.json"]

    assert Enum.all?(roots(fixture), &(&1 == root_pub))

    manifest = fixture |> Path.join("manifest.json") |> File.read!() |> Jason.decode!()

    listed =
      for inst <- manifest["instances"],
          peer <- inst["trusted_peers"],
          do: Base.decode64!(peer["pubkey"])

    refute root_pub in listed
    refute Enum.any?(manifest["instances"], &("demo-root" in &1["relay_realms"]))

    summary = fixture |> Path.join("demo-endpoints.json") |> File.read!() |> Jason.decode!()
    assert Base.decode64!(summary["participants"]["root"]["pubkey"]) == root_pub

    assert Enum.sort(Map.keys(summary["participants"])) == [
             "neighbor",
             "observer",
             "root",
             "steward"
           ]
  end

  test "every seeded op is honored and each persona holds the designed ops and roles", %{
    tmp_dir: dir
  } do
    fixture = prepare!(Path.join(dir, "grants"))
    steward = pub_of(Path.join([fixture, "identities", "participant_steward.seed"]))
    neighbor = pub_of(Path.join([fixture, "identities", "participant_neighbor.seed"]))
    observer = pub_of(Path.join([fixture, "identities", "participant_observer.seed"]))

    table = %{
      "treehouse_space" =>
        {[:admin, :moderator],
         ~w(admit_member create_thread issue_invitation remove_member revoke_invitation), []},
      "treehouse_thread" =>
        {[:moderator], ~w(archive_thread author_edit author_tombstone post),
         ~w(author_edit author_tombstone post)},
      "township_matter" => {[:clerk], ~w(close_matter post reopen_matter set_summary), ~w(post)},
      "toolshed_shed" =>
        {[:steward], ~w(list_tool post_bulletin vouch_in), ~w(list_tool vouch_in)},
      "toolshed_tool" =>
        {[:custody], ~w(custody_transfer describe note_condition), ~w(describe note_condition)}
    }

    for {name, mod} <- @logs do
      {:ok, log} = Log.restore(Path.join([fixture, "logs", "#{name}.log"]))
      analysis = Authority.analyze(mod, log)
      {roles, steward_ops, neighbor_ops} = Map.fetch!(table, name)

      assert MapSet.size(analysis.quarantine) == 0, "#{name} quarantined a seeded op"
      assert Authority.root(log) != steward

      for role <- roles do
        assert analysis.holders[role] == steward, "#{name} #{role} is not held by the steward"
      end

      assert live_ops(log, steward) == steward_ops, "#{name} steward ops"
      assert live_ops(log, neighbor) == neighbor_ops, "#{name} neighbor ops"
      assert live_ops(log, observer) == [], "#{name} observer ops"
    end
  end

  test "the tool opens out on loan to the neighbor and overdue, and the lapsed lease refuses a late note",
       %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "loan"))
    neighbor = identity_of(fixture, "participant_neighbor", "demo-neighbor")
    {:ok, log} = Log.restore(Path.join([fixture, "logs", "toolshed_tool.log"]))

    model = Toolshed.ReadModel.observe(log)
    assert model.custody.holder == neighbor.pub
    refute model.custody.available?
    assert %{due_epoch: 1, overdue?: true} = model.loan
    assert [%{resolved?: true}] = model.requests
    assert model.evidence.quarantine == []

    lease = Enum.find(delegations_of(log, neighbor.pub), &(&1.expires_epoch != nil))
    assert lease

    late =
      Op.new(
        neighbor,
        log.replica,
        Enum.sort(Log.frontier(log)),
        :command,
        {:note_condition, ["late"]},
        cap: lease.id
      )

    judged = Authority.analyze(Toolshed.Tool, Log.append!(log, late))
    assert judged.reasons[late.id] == :lease_expired
  end

  test "--derive-keys repeats keys and is refused with export or a public origin", %{tmp_dir: dir} do
    a = prepare!(Path.join(dir, "da"), ["--derive-keys"])
    b = prepare!(Path.join(dir, "db"), ["--derive-keys"])
    assert peer_pubkeys(a) == peer_pubkeys(b)
    assert roots(a) == roots(b)
    assert marker(a)["keys"] == "derived"

    refusals = [
      {"flag-export", ["--derive-keys", "--export-demo-seeds"], []},
      {"flag-origin", ["--derive-keys", "--public-origin", "https://demo.example"], []},
      {"env-export", ["--derive-keys"], [{"DEMO_EXPORT_SEEDS", "1"}]},
      {"env-origin", ["--derive-keys"], [{"DEMO_PUBLIC_ORIGIN", "https://demo.example"}]}
    ]

    for {label, args, env} <- refusals do
      target = Path.join(dir, "refused-#{label}")
      {_out, status} = run(["--dir", target, "--base-port", "#{free_port()}"] ++ args, env)
      assert status != 0, label
      refute File.exists?(target), "#{label} wrote files"
    end
  end

  test "a prepare refuses a directory whose lock exists, whoever left it, and never removes it",
       %{
         tmp_dir: dir
       } do
    target = Path.join(dir, "locked")
    lock = target <> ".prepare.lock"
    File.mkdir_p!(lock)

    # A live holder, a holder that no longer exists, and a lock that records no holder.
    for holder <- [System.pid(), "2147483646", nil] do
      if holder,
        do: File.write!(Path.join(lock, "pid"), holder),
        else: File.rm!(Path.join(lock, "pid"))

      {out, status} = run(["--dir", target, "--base-port", "#{free_port()}"], [])
      assert status != 0, inspect(holder)
      assert out =~ lock
      refute File.exists?(target), "a refused prepare wrote files"
      assert File.dir?(lock), "a refused prepare removed a lock it did not take"
    end

    File.rm_rf!(lock)
    fixture = prepare!(target)
    assert marker(fixture)["keys"] == "random"
    refute File.exists?(lock), "the lock outlived the prepare"
  end

  test "a fixture directory named through a symbolic link is refused", %{tmp_dir: dir} do
    real = Path.join(dir, "real")
    link = Path.join(dir, "link")
    File.mkdir_p!(real)
    File.ln_s!(real, link)

    {_out, status} = run(["--dir", link, "--base-port", "#{free_port()}"], [])
    assert status != 0
    assert File.ls!(real) == []
    refute File.exists?(link <> ".prepare.lock")

    # A directory named like another directory's lock is refused too.
    lock_named = Path.join(dir, "other.prepare.lock")
    {_out, status} = run(["--dir", lock_named, "--base-port", "#{free_port()}"], [])
    assert status != 0
    refute File.exists?(lock_named)
  end

  test "prepares racing for one directory leave keys that agree with the marker", %{tmp_dir: dir} do
    reference = prepare!(Path.join(dir, "reference"), ["--derive-keys"])
    raced = Path.join(dir, "raced")
    port = free_port()

    results =
      [["--derive-keys"], [], ["--derive-keys"], []]
      |> Enum.map(fn extra ->
        Task.async(fn -> run(["--dir", raced, "--base-port", "#{port}"] ++ extra, []) end)
      end)
      |> Enum.map(&Task.await(&1, 300_000))

    assert Enum.any?(results, fn {_out, status} -> status == 0 end)
    refute File.exists?(raced <> ".prepare.lock"), "the lock outlived the prepares"

    # Derived keys repeat from one fixture to the next, so the reference tells the two kinds apart.
    derived = MapSet.new(peer_pubkeys(reference) ++ roots(reference))
    on_disk = MapSet.new(peer_pubkeys(raced) ++ roots(raced))

    case marker(raced)["keys"] do
      "derived" -> assert on_disk == derived
      "random" -> assert MapSet.disjoint?(on_disk, derived)
    end
  end

  test "export and a public origin are refused on a fixture not tagged random or holding derived keys",
       %{tmp_dir: dir} do
    derived = prepare!(Path.join(dir, "derived"), ["--derive-keys"])
    before_bytes = snapshot(derived)

    for extra <- [["--export-demo-seeds"], ["--public-origin", "https://demo.example"]] do
      {_out, status} = run(["--dir", derived] ++ extra, [])
      assert status != 0
    end

    assert snapshot(derived) == before_bytes
    refute File.exists?(Path.join(derived, "public_seeds"))

    # The marker is not trusted: derived keys under a marker that says random are still refused.
    port = marker(derived)["base_port"]

    File.write!(
      Path.join(derived, ".prepared.json"),
      Jason.encode!(%{"base_port" => port, "keys" => "random", "reset_token" => nil})
    )

    mislabelled = snapshot(derived)

    for extra <- [["--export-demo-seeds"], ["--public-origin", "https://demo.example"]] do
      {out, status} = run(["--dir", derived] ++ extra, [])
      assert status != 0
      assert out =~ "derived from public constants"
    end

    assert snapshot(derived) == mislabelled
    refute File.exists?(Path.join(derived, "public_seeds"))

    # A derived seed is recognized under another identity's file name in a random fixture.
    mixed = prepare!(Path.join(dir, "mixed"))

    File.cp!(
      Path.join([derived, "identities", "participant_neighbor.seed"]),
      Path.join([mixed, "identities", "participant_observer.seed"])
    )

    {out, status} = run(["--dir", mixed, "--export-demo-seeds"], [])
    assert status != 0
    assert out =~ "participant_observer.seed"
    refute File.exists?(Path.join(mixed, "public_seeds"))

    # A fixture without the current personas is refused on any rerun, published or not.
    stale = prepare!(Path.join(dir, "stale"))
    File.rm!(Path.join([stale, "identities", "participant_steward.seed"]))
    stale_bytes = snapshot(stale)
    {out, status} = run(["--dir", stale], [])
    assert status != 0
    assert out =~ "predates the current personas"
    assert snapshot(stale) == stale_bytes

    old = prepare!(Path.join(dir, "old"))
    port = marker(old)["base_port"]
    File.write!(Path.join(old, ".prepared.json"), Jason.encode!(%{"base_port" => port}))
    before_old = snapshot(old)

    {_out, status} = run(["--dir", old, "--export-demo-seeds"], [])
    assert status != 0
    assert snapshot(old) == before_old
    refute File.exists?(Path.join(old, "public_seeds"))
  end

  # Row 820: `free_port/0` probes one port and closes it, and the relay binds it and the next five
  # later, so another process can take one in between.
  # The two refusals the pilot printed for a held instance port and a held health port.
  @taken ~s|node exited (1) before ready:\nPILOT_REFUSED {:lattice_carrier_server, {{:shutdown, {:failed_to_start_child, LatticeCarrierServer.RuntimeSupervisor, {:shutdown, {:failed_to_start_child, {LatticeCarrierServer, "treehouse_space"}, {:shutdown, {:failed_to_start_child, {:ranch_embedded_sup, {LatticeCarrierServer.Listener, "treehouse_space", #Reference<0.1.2.3>}}, {:shutdown, {:failed_to_start_child, {:ranch_listener_sup, {LatticeCarrierServer.Listener, "treehouse_space", #Reference<0.1.2.3>}}, {:shutdown, {:failed_to_start_child, :ranch_acceptors_sup, {:listen_error, {LatticeCarrierServer.Listener, "treehouse_space", #Reference<0.1.2.3>}, :eaddrinuse}}}}}}}}}}}, {LatticeCarrierServer.Application, :start, [:normal, []]}}}|
  @taken_health "node exited (1) before ready:\nPILOT_REFUSED {:lattice_carrier_server, {{:shutdown, {:failed_to_start_child, LatticeCarrierServer.RuntimeSupervisor, {:shutdown, {:failed_to_start_child, {:ranch_embedded_sup, {LatticeCarrierServer.Health, :listener}}, {:shutdown, {:failed_to_start_child, {:ranch_listener_sup, {LatticeCarrierServer.Health, :listener}}, {:shutdown, {:failed_to_start_child, :ranch_acceptors_sup, {:listen_error, {LatticeCarrierServer.Health, :listener}, :eaddrinuse}}}}}}}}}, {LatticeCarrierServer.Application, :start, [:normal, []]}}}"

  test "a relay boot that lost its port is prepared again in a new directory", %{tmp_dir: dir} do
    base = Path.join(dir, "relay")
    boot = fake_boot([{:error, @taken}, {:error, @taken_health}, {:ok, :node}])

    assert boot_relay!(base, port: counting_port(), boot: boot) == {base <> "-3", :node}

    assert booted() == [{base <> "-1", 4010}, {base <> "-2", 4020}, {base <> "-3", 4030}]
  end

  test "a relay boot that fails for another reason is tried once", %{tmp_dir: dir} do
    for message <- [
          "node exited (1) before ready:\nPILOT_REFUSED :bad_manifest",
          "node exited (1) before ready:\nPILOT_REFUSED :bad_manifest\nan earlier eaddrinuse",
          "node exited (1) before ready:\n** (RuntimeError) eaddrinuse",
          "node exited (1) before ready:\nPILOT_REFUSED :eaddrinuse",
          "node exited (1) before ready:\nPILOT_REFUSED {:manifest_not_found, \"/tmp/eaddrinuse/manifest.json\"}",
          "node exited (1) before ready:\nPILOT_REFUSED {:manifest_not_found, \"/tmp/{:listen_error, {A, :b}, :eaddrinuse}\"}",
          String.replace(
            @taken,
            "node exited (1) before ready",
            "node never became ready ([:pilot])"
          )
        ] do
      boot = fake_boot([{:error, message}, {:ok, :node}])

      assert_raise ExUnit.AssertionError, fn ->
        boot_relay!(Path.join(dir, "relay"), port: counting_port(), boot: boot)
      end

      assert length(booted()) == 1
    end
  end

  test "a relay boot never draws a port range it already tried", %{tmp_dir: dir} do
    base = Path.join(dir, "relay")
    boot = fake_boot([{:error, @taken}, {:ok, :node}])
    port = port_sequence([4001, 4001, 4006, 3996, 4007])

    assert boot_relay!(base, port: port, boot: boot) == {base <> "-2", :node}
    assert booted() == [{base <> "-1", 4001}, {base <> "-2", 4007}]
  end

  test "a relay boot gives up on the third taken port", %{tmp_dir: dir} do
    boot = fake_boot(List.duplicate({:error, @taken}, 3) ++ [{:ok, :node}])

    error =
      assert_raise ExUnit.AssertionError, fn ->
        boot_relay!(Path.join(dir, "relay"), port: counting_port(), boot: boot)
      end

    assert error.message == @taken
    assert length(booted()) == 3
  end

  test "only the health listener's refusal counts as a taken health port" do
    assert health_taken?(@taken_health)
    refute health_taken?(@taken)
  end

  # The relay test below holds an instance port. This holds the health port, the base itself.
  test "a relay refused for a held health port reports that the port was taken", %{tmp_dir: dir} do
    message = refused_on_held_health_port(dir, 1)
    assert port_taken?(message) and health_taken?(message), message
  end

  test "a relay booted on a fresh fixture takes one honored op per instance from steward and neighbor and refuses the observer's relay",
       %{tmp_dir: dir} do
    # Another process holds the first instance port of the first base, so the first boot is refused
    # for real and the workflow runs on a second one.
    {held, port} = hold_instance_port()
    {fixture, node} = boot_relay!(Path.join(dir, "relay"), port: taken_first(port - 1))
    refute String.ends_with?(fixture, "-1")
    :ok = :gen_tcp.close(held)
    summary = fixture |> Path.join("demo-endpoints.json") |> File.read!() |> Jason.decode!()
    steward = identity_of(fixture, "participant_steward", "demo-steward")
    neighbor = identity_of(fixture, "participant_neighbor", "demo-neighbor")
    observer = identity_of(fixture, "participant_observer", "demo-observer")

    endpoints = Map.new(summary["endpoints"], &{&1["name"], &1})
    thread_replica = endpoints["treehouse_thread"]["replica"]

    # Neighbor holds no delegation on the Space, so it has nothing to relay there.
    plan = [
      {"treehouse_space", steward, {:create_thread, [thread_replica, "Steward thread"]}},
      {"treehouse_thread", steward, {:post, ["steward post"]}},
      {"treehouse_thread", neighbor, {:post, ["neighbor post"]}},
      {"township_matter", steward, {:set_summary, ["steward summary"]}},
      {"township_matter", neighbor, {:post, ["neighbor post"]}},
      {"toolshed_shed", steward, {:post_bulletin, ["steward bulletin"]}},
      {"toolshed_shed", neighbor, {:vouch_in, ["demo-guest"]}},
      {"toolshed_tool", steward, {:note_condition, ["steward note"]}},
      {"toolshed_tool", neighbor, {:note_condition, ["neighbor note"]}}
    ]

    for {name, who, body} <- plan do
      log = pull_log(endpoints[name], who)
      cap = Enum.find(delegations_of(log, who.pub), &MapSet.member?(&1.ops, elem(body, 0)))
      assert cap, "#{name} has no delegation for #{elem(body, 0)}"

      op = Op.new(who, log.replica, Enum.sort(Log.frontier(log)), :command, body, cap: cap.id)
      conn = connect(endpoints[name], who)

      assert {:ok, %{accepted: [id], quarantined: [], rejected: [], pending: []}, conn} =
               WebSocket.relay(conn, op)

      assert id == op.id
      :ok = WebSocket.close(conn)

      {_, mod} = Enum.find(@logs, &(elem(&1, 0) == name))
      judged = Authority.analyze(mod, pull_log(endpoints[name], observer))
      refute op.id in judged.quarantine, "#{name} did not honor the op"
    end

    # The observer is a trusted peer but not a relay realm.
    for {name, _mod} <- @logs do
      log = pull_log(endpoints[name], observer)
      op = Op.new(observer, log.replica, Enum.sort(Log.frontier(log)), :command, {:post, ["x"]})
      conn = connect(endpoints[name], observer)
      assert {:error, {:peer_error, "read_only"}} = WebSocket.relay(conn, op)
    end

    Slots.stop(node)
  end

  test "a published fixture refreshes to three exports and an origin, then repeats byte for byte",
       %{
         tmp_dir: dir
       } do
    fixture = prepare!(Path.join(dir, "refresh"))
    refute File.exists?(Path.join(fixture, "public_seeds"))

    args = ["--dir", fixture, "--export-demo-seeds", "--public-origin", "https://demo.example"]
    {out, status} = run(args, [])
    assert status == 0, out

    exports = Path.wildcard(Path.join([fixture, "public_seeds", "*.json"]))

    assert Enum.map(exports, &Path.basename/1) |> Enum.sort() ==
             ["neighbor.json", "observer.json", "steward.json"]

    summary = fixture |> Path.join("demo-endpoints.json") |> File.read!() |> Jason.decode!()
    assert is_map(summary["participants"]["root"])

    assert Enum.all?(
             summary["endpoints"],
             &String.starts_with?(&1["ws_url"], "wss://demo.example/")
           )

    refute Enum.any?(keys_and_strings(summary), fn
             {:key, k} -> k in ["manifest_path", "seed_file"]
             {:string, k, s} -> k not in @key_fields and path_like?(s, fixture)
           end)

    root_pub = pub_of(Path.join([fixture, "identities", "root.seed"]))
    assert Enum.all?(roots(fixture), &(&1 == root_pub))

    settled = snapshot(fixture)
    {out, status} = run(args, [])
    assert status == 0, out
    assert snapshot(fixture) == settled

    # An export that no longer carries its identity's seed is rewritten from the identity file.
    stale = Path.join([fixture, "public_seeds", "observer.json"])
    export = stale |> File.read!() |> Jason.decode!()
    File.write!(stale, Jason.encode!(%{export | "seedHex" => String.duplicate("0", 64)}))
    {out, status} = run(args, [])
    assert status == 0, out
    assert snapshot(fixture) == settled
  end

  test "a refresh reads a log that names an atom from a core module the script does not call", %{
    tmp_dir: dir
  } do
    fixture = prepare!(Path.join(dir, "atoms"))
    path = Path.join([fixture, "logs", "township_matter.log"])
    {:ok, log} = Log.restore(path)

    # The relay loads every lattice_core module, so it stores an op whose body names any atom one
    # of them defines. `cast_vouch` is defined only by Lattice.Attestation, which the script never
    # calls: a fresh VM that has not loaded that module refuses the dump.
    op =
      Op.new(Slots.disposable(), log.replica, Log.frontier(log), :command, {:post, :cast_vouch})

    assert :ok = log |> Log.append!(op) |> Log.dump(path)

    args = ["--dir", fixture, "--export-demo-seeds", "--public-origin", "https://demo.example"]
    {out, status} = run(args, [])
    assert status == 0, out
  end

  # --- helpers ------------------------------------------------------------------------------

  # A different port on every draw, so a retry that reused one shows.
  defp counting_port do
    drawn = :counters.new(1, [])

    fn ->
      :counters.add(drawn, 1, 1)
      4000 + 10 * :counters.get(drawn, 1)
    end
  end

  @check Path.expand("../../../scripts/demo_fixture_check.exs", __DIR__)

  test "--reset regenerates a partly generated directory and refuses one holding an unknown entry",
       %{tmp_dir: dir} do
    partial = Path.join(dir, "partial")
    File.mkdir_p!(Path.join(partial, "identities"))
    File.write!(Path.join([partial, "identities", "root.seed"]), "partial")

    {out, status} =
      Slots.run_script(@prepare, ["--dir", partial, "--reset", "--base-port", "#{free_port()}"])

    assert status == 0, out
    assert File.exists?(Path.join(partial, ".prepared.json"))

    unknown = Path.join(dir, "unknown")
    File.mkdir_p!(Path.join(unknown, "identities"))
    File.write!(Path.join(unknown, "notes.txt"), "mine")

    {_out, status} =
      Slots.run_script(@prepare, ["--dir", unknown, "--reset", "--base-port", "#{free_port()}"])

    assert status != 0
    assert File.exists?(Path.join(unknown, "notes.txt"))
  end

  test "--reset-token regenerates once per token", %{tmp_dir: dir} do
    fixture = Path.join(dir, "token")
    port = "#{free_port()}"
    args = fn token -> ["--dir", fixture, "--base-port", port] ++ token end

    {out, 0} = Slots.run_script(@prepare, args.(["--reset-token", "t1"]))
    assert marker(fixture)["reset_token"] == "t1", out
    first = snapshot(fixture)
    first_keys = peer_pubkeys(fixture)

    {out, status} = Slots.run_script(@prepare, args.(["--reset-token", "t1"]))
    assert status == 0, out
    assert snapshot(fixture) == first

    {out, status} = Slots.run_script(@prepare, args.([]))
    assert status == 0, out
    assert snapshot(fixture) == first

    {out, status} = Slots.run_script(@prepare, args.(["--reset-token", "t2"]))
    assert status == 0, out
    assert marker(fixture)["reset_token"] == "t2"
    assert peer_pubkeys(fixture) != first_keys
  end

  test "the fixture check passes a fresh fixture and fails one whose export holds the root key",
       %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "check"), ["--export-demo-seeds"])

    {out, status} = Slots.run_script(@check, ["--dir", fixture, "--require-exports"])
    assert status == 0, out
    assert out =~ "DEMO_FIXTURE_CHECK OK"

    # Without exports the check still passes; with --require-exports it asks for all three.
    bare = prepare!(Path.join(dir, "check-bare"))
    {out, status} = Slots.run_script(@check, ["--dir", bare])
    assert status == 0, out
    {_out, status} = Slots.run_script(@check, ["--dir", bare, "--require-exports"])
    assert status != 0

    root_hex =
      [fixture, "identities", "root.seed"] |> Path.join() |> File.read!() |> String.trim()

    export = Path.join([fixture, "public_seeds", "observer.json"])
    doc = export |> File.read!() |> Jason.decode!()
    File.write!(export, Jason.encode!(%{doc | "seedHex" => root_hex}))

    {out, status} = Slots.run_script(@check, ["--dir", fixture])
    assert status != 0
    refute out =~ "DEMO_FIXTURE_CHECK OK"
    # Named, because the same edit also trips the export-against-identity check.
    assert out =~ "export observer.json holds the key of a replica root"
  end

  test "the fixture check compares each persona key with the logs and each export with its identity",
       %{tmp_dir: dir} do
    random_seed = fn -> Base.encode16(:crypto.strong_rand_bytes(32), case: :lower) <> "\n" end

    # An export that is not the key of its identity file, though it is no root.
    exported = prepare!(Path.join(dir, "check-export"), ["--export-demo-seeds"])
    export = Path.join([exported, "public_seeds", "neighbor.json"])
    doc = export |> File.read!() |> Jason.decode!()
    File.write!(export, Jason.encode!(%{doc | "seedHex" => String.trim(random_seed.())}))
    {_out, status} = Slots.run_script(@check, ["--dir", exported])
    assert status != 0

    # A persona identity file swapped for another random key, then republished so the summary and
    # the exports agree with the swap: the logs and the relay's trusted peers still name the old key.
    # Each failure is named: the stale trusted-peer list alone would also fail the check, and the
    # grant comparison is what ties a published persona key to the logs.
    for {role, named} <- [
          {"steward", "steward was handed no role in"},
          {"neighbor", "neighbor holds no root grant in"},
          {"observer", "are not the three persona keys"}
        ] do
      swapped = prepare!(Path.join(dir, "check-identity-#{role}"), ["--export-demo-seeds"])
      File.write!(Path.join([swapped, "identities", "participant_#{role}.seed"]), random_seed.())
      origin = ["--export-demo-seeds", "--public-origin", "https://demo.example"]
      {_out, 0} = Slots.run_script(@prepare, ["--dir", swapped] ++ origin)
      {out, status} = Slots.run_script(@check, ["--dir", swapped])
      assert status != 0, "a swapped #{role} identity passed the check"
      assert out =~ named, out
    end
  end

  test "the fixture check still passes once a visitor's ops are in a log", %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "check-traffic"), ["--export-demo-seeds"])
    path = Path.join([fixture, "logs", "treehouse_thread.log"])
    {:ok, log} = Log.restore(path)
    visitor = Slots.disposable()
    op = Op.new(visitor, log.replica, Log.frontier(log), :command, {:post, ["from a visitor"]})
    assert :ok = log |> Log.append!(op) |> Log.dump(path)

    {out, status} = Slots.run_script(@check, ["--dir", fixture, "--require-exports"])
    assert status == 0, out
    assert out =~ "DEMO_FIXTURE_CHECK OK"
  end

  test "--reset and a new token regenerate a completed fixture that holds slots", %{tmp_dir: dir} do
    fixture = prepare!(Path.join(dir, "slotted"))
    port = "#{marker(fixture)["base_port"]}"
    first = peer_pubkeys(fixture)

    add_slots = fn ->
      File.mkdir_p!(Path.join([fixture, "slots", "slot_01"]))
      File.write!(Path.join([fixture, "slots", "claims.json"]), "{}")
    end

    add_slots.()
    {out, status} = Slots.run_script(@prepare, ["--dir", fixture, "--base-port", port, "--reset"])
    assert status == 0, out
    refute File.exists?(Path.join(fixture, "slots"))
    second = peer_pubkeys(fixture)
    assert second != first

    add_slots.()

    {out, status} =
      Slots.run_script(@prepare, ["--dir", fixture, "--base-port", port, "--reset-token", "s1"])

    assert status == 0, out
    refute File.exists?(Path.join(fixture, "slots"))
    assert marker(fixture)["reset_token"] == "s1"
    assert peer_pubkeys(fixture) != second

    # A volume from the old image holds the fixture's files but no marker: refused without a token,
    # regenerated under one.
    File.rm!(Path.join(fixture, ".prepared.json"))
    before = snapshot(fixture)
    {_out, status} = Slots.run_script(@prepare, ["--dir", fixture, "--base-port", port])
    assert status != 0
    assert snapshot(fixture) == before

    {out, status} =
      Slots.run_script(@prepare, ["--dir", fixture, "--base-port", port, "--reset-token", "s2"])

    assert status == 0, out
    assert marker(fixture)["reset_token"] == "s2"

    # A directory with an unknown entry and no marker is still refused.
    unknown = Path.join(dir, "no-marker")
    File.mkdir_p!(Path.join(unknown, "identities"))
    File.write!(Path.join(unknown, "notes.txt"), "mine")

    {_out, status} =
      Slots.run_script(@prepare, ["--dir", unknown, "--base-port", port, "--reset-token", "s1"])

    assert status != 0
    assert File.exists?(Path.join(unknown, "notes.txt"))
  end

  test "a reset refuses a whole unmarked fixture holding an unknown entry, and finishes one cut short",
       %{tmp_dir: dir} do
    # Every standard output is present, the marker is not, and one entry is not the fixture's.
    whole = prepare!(Path.join(dir, "whole-unknown"))
    port = "#{marker(whole)["base_port"]}"
    File.rm!(Path.join(whole, ".prepared.json"))
    File.write!(Path.join(whole, "notes.txt"), "mine")
    before = snapshot(whole)

    for extra <- [["--reset"], ["--reset-token", "u1"]] do
      {_out, status} = Slots.run_script(@prepare, ["--dir", whole, "--base-port", port] ++ extra)
      assert status != 0
      assert snapshot(whole) == before
      assert File.read!(Path.join(whole, "notes.txt")) == "mine"
    end

    # A reset cut short after the marker went and before the relay's slots did: the same token
    # finishes it, and nothing of the discarded copy is left beside the fixture.
    cut = Path.join(dir, "cut-short")
    File.mkdir_p!(Path.join([cut, "slots", "slot_01"]))
    File.write!(Path.join([cut, "slots", "claims.json"]), "{}")
    args = ["--dir", cut, "--base-port", port]

    {out, status} = Slots.run_script(@prepare, args ++ ["--reset-token", "c1"])
    assert status == 0, out
    refute File.exists?(Path.join(cut, "slots"))
    assert marker(cut)["reset_token"] == "c1"
    refute File.exists?(cut <> ".prepare.lock")

    # The same for a directory that could not be moved aside and was being deleted in place: its
    # marker says a reset is under way. A run that asks for no reset refuses it and leaves it alone.
    in_place = Path.join(dir, "cut-short-in-place")
    File.mkdir_p!(Path.join([in_place, "slots", "slot_01"]))
    File.write!(Path.join(in_place, ".prepared.json"), ~s({"resetting":true}\n))
    in_place_args = ["--dir", in_place, "--base-port", port]

    {_out, status} = Slots.run_script(@prepare, in_place_args)
    assert status != 0
    assert File.dir?(Path.join([in_place, "slots", "slot_01"]))

    {out, status} = Slots.run_script(@prepare, in_place_args ++ ["--reset-token", "c1"])
    assert status == 0, out
    refute File.exists?(Path.join(in_place, "slots"))
    assert marker(in_place)["reset_token"] == "c1"

    # A file named like the relay's directory is not the relay's: the directory is refused.
    stray = Path.join(dir, "stray-slots-file")
    File.mkdir_p!(Path.join(stray, "identities"))
    File.write!(Path.join(stray, "slots"), "mine")
    {_out, status} = Slots.run_script(@prepare, ["--dir", stray, "--base-port", port, "--reset"])
    assert status != 0
    assert File.read!(Path.join(stray, "slots")) == "mine"

    # A token that starts with a dash resets too, passed as one word, which is how the image's
    # entrypoint passes it: as a separate word it would be read as a switch and stop the boot.
    {out, status} = Slots.run_script(@prepare, args ++ ["--reset-token=--dash"])
    assert status == 0, out
    assert marker(cut)["reset_token"] == "--dash"

    entrypoint = File.read!(Path.expand("../../../deploy/fly-demo/entrypoint.sh", __DIR__))
    assert entrypoint =~ ~s|PREP_ARGS+=("--reset-token=${DEMO_FIXTURE_RESET_TOKEN}")|
  end

  defp prepare!(dir, extra \\ [], port \\ free_port()) do
    {output, status} =
      Slots.run_script(@prepare, ["--dir", dir, "--base-port", "#{port}"] ++ extra)

    assert status == 0, output
    dir
  end

  # Prepares and boots a relay, again when a port was taken between the probe and the bind. Each
  # attempt has its own directory, since a prepared one refuses another base port, and a port range
  # that no earlier attempt used.
  defp boot_relay!(dir, opts) do
    port = Keyword.get(opts, :port, &free_port/0)
    boot = Keyword.get(opts, :boot, &boot_relay/2)
    boot_attempt(dir, port, boot, [])
  end

  defp boot_attempt(dir, port, boot, tried) do
    fixture = "#{dir}-#{length(tried) + 1}"
    base = untried_base(port, tried, 100)

    case boot.(fixture, base) do
      {:ok, node} ->
        {fixture, node}

      {:error, message} ->
        if length(tried) < 2 and port_taken?(message),
          do: boot_attempt(dir, port, boot, [base | tried]),
          else: flunk(message)
    end
  end

  # A relay listens on its base port and the next five.
  defp untried_base(_port, tried, 0), do: flunk("no port range apart from #{inspect(tried)}")

  defp untried_base(port, tried, draws) do
    base = port.()

    if Enum.all?(tried, &(abs(base - &1) > 5)),
      do: base,
      else: untried_base(port, tried, draws - 1)
  end

  defp boot_relay(fixture, port) do
    prepare!(fixture, [], port)
    Slots.try_spawn_node([@pilot, Path.join(fixture, "manifest.json")])
  end

  # Only the relay's own refusal for a port in use: Ranch's listen error, read from the refusal line
  # without its quoted strings, so a path cannot spell it. A node that never became ready is not one.
  defp port_taken?(message) do
    String.starts_with?(message, "node exited (1) before ready:\n") and
      message |> String.split("\n") |> Enum.any?(&listen_taken?/1)
  end

  defp listen_taken?("PILOT_REFUSED " <> reason) do
    String.replace(reason, ~r/"(?:[^"\\]|\\.)*"/, "") =~
      ~r/\{:listen_error, \{[^{}]*\}, :eaddrinuse\}/
  end

  defp listen_taken?(_line), do: false

  defp port_sequence(ports) do
    {:ok, left} = Agent.start_link(fn -> ports end)
    fn -> Agent.get_and_update(left, fn [next | rest] -> {next, rest} end) end
  end

  # The instances listen before the health listener, so a port above the held one that another
  # process holds is refused first; that draw shows nothing about health and is made again.
  defp refused_on_held_health_port(dir, attempt) do
    {held, port} = hold_instance_port()
    fixture = prepare!(Path.join(dir, "held-#{attempt}"), [], port)

    assert {:error, message} =
             Slots.try_spawn_node([@pilot, Path.join(fixture, "manifest.json")])

    :ok = :gen_tcp.close(held)

    if attempt < 3 and port_taken?(message) and not health_taken?(message),
      do: refused_on_held_health_port(dir, attempt + 1),
      else: message
  end

  defp health_taken?(message),
    do: message =~ "{:listen_error, {LatticeCarrierServer.Health, :listener}, :eaddrinuse}"

  # A held port low enough that it, as the base or one above it, leaves room for all six relay ports.
  defp hold_instance_port do
    {:ok, held} = :gen_tcp.listen(0, [:binary, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(held)

    if port <= 65_530 do
      {held, port}
    else
      :ok = :gen_tcp.close(held)
      hold_instance_port()
    end
  end

  defp taken_first(base) do
    {:ok, first} = Agent.start_link(fn -> base end)
    fn -> Agent.get_and_update(first, &{&1, nil}) || free_port() end
  end

  defp fake_boot(results) do
    {:ok, left} = Agent.start_link(fn -> results end)

    fn fixture, port ->
      send(self(), {:boot, fixture, port})
      Agent.get_and_update(left, fn [next | rest] -> {next, rest} end)
    end
  end

  defp booted do
    receive do
      {:boot, fixture, port} -> [{fixture, port} | booted()]
    after
      0 -> []
    end
  end

  defp intruder_honored?(fixture, name, mod) do
    {:ok, log} = Log.restore(Path.join([fixture, "logs", "#{name}.log"]))
    intruder = Slots.disposable()
    cap = Delegation.genesis(intruder, log.replica, ops: [:post], roles: [])
    op = Op.new(intruder, log.replica, [], :authority, {:genesis, cap, %{}})
    forged = Log.append!(log, op)

    before = Authority.analyze(mod, log)
    after_ = Authority.analyze(mod, forged)

    op.id not in after_.quarantine or Authority.root(forged) != Authority.root(log) or
      after_.holders != before.holders
  end

  defp peer_pubkeys(dir) do
    dir
    |> Path.join("demo-endpoints.json")
    |> File.read!()
    |> Jason.decode!()
    |> Map.fetch!("endpoints")
    |> Enum.map(& &1["peer_pubkey"])
  end

  defp roots(dir) do
    for {name, _} <- @logs do
      {:ok, log} = Log.restore(Path.join([dir, "logs", "#{name}.log"]))
      Authority.root(log)
    end
  end

  defp keys_and_strings(value, key \\ nil)

  defp keys_and_strings(map, _key) when is_map(map),
    do: Enum.flat_map(map, fn {k, v} -> [{:key, k} | keys_and_strings(v, k)] end)

  defp keys_and_strings(list, key) when is_list(list),
    do: Enum.flat_map(list, &keys_and_strings(&1, key))

  defp keys_and_strings(s, key) when is_binary(s), do: [{:string, key, s}]
  defp keys_and_strings(_, _key), do: []

  defp path_like?(s, fixture), do: String.starts_with?(s, "/") or String.contains?(s, fixture)

  defp run(args, env) do
    System.cmd(Slots.elixir_bin(), Slots.code_path_args() ++ [@prepare | args],
      cd: Slots.repo_root(),
      env: env,
      stderr_to_stdout: true
    )
  end

  defp identity_of(fixture, file, realm) do
    seed =
      [fixture, "identities", "#{file}.seed"]
      |> Path.join()
      |> File.read!()
      |> String.trim()
      |> Base.decode16!(case: :lower)

    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    %Identity{realm_id: realm, pub: pub, priv: priv}
  end

  defp connect(endpoint, who) do
    uri = URI.parse(endpoint["ws_url"])

    {:ok, conn} =
      WebSocket.connect(
        hostname: uri.host,
        port: uri.port,
        path: uri.path,
        identity: who,
        realm: who.realm_id,
        peer_realm: endpoint["peer_realm"],
        peer_pubkey: Base.decode64!(endpoint["peer_pubkey"]),
        replica: endpoint["replica"]
      )

    conn
  end

  defp pull_log(endpoint, who) do
    conn = connect(endpoint, who)
    {:ok, ops, conn} = WebSocket.pull(conn, MapSet.new())
    :ok = WebSocket.close(conn)
    {log, %{pending: []}} = Sync.deliver(Log.new(endpoint["replica"]), ops)
    log
  end

  defp delegations_of(log, pub) do
    log
    |> Log.topo_ops()
    |> Enum.flat_map(fn
      %Op{kind: :authority, body: {:genesis, %Delegation{} = d, _}} -> [d]
      %Op{kind: :authority, body: {:grant, %Delegation{} = d}} -> [d]
      %Op{kind: :authority, body: {:transfer, _role, %Delegation{} = d, _}} -> [d]
      _ -> []
    end)
    |> Enum.filter(&(&1.audience == pub))
  end

  defp marker(dir), do: dir |> Path.join(".prepared.json") |> File.read!() |> Jason.decode!()

  defp pub_of(seed_file) do
    seed = seed_file |> File.read!() |> String.trim() |> Base.decode16!(case: :lower)
    {pub, _priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    pub
  end

  # The sorted op names of every delegation in `log` whose audience is `pub`.
  defp live_ops(log, pub) do
    log
    |> Log.topo_ops()
    |> Enum.flat_map(fn
      %Op{kind: :authority, body: {:genesis, %Delegation{} = d, _}} -> [d]
      %Op{kind: :authority, body: {:grant, %Delegation{} = d}} -> [d]
      %Op{kind: :authority, body: {:transfer, _role, %Delegation{} = d, _}} -> [d]
      _ -> []
    end)
    |> Enum.filter(&(&1.audience == pub))
    |> Enum.flat_map(&MapSet.to_list(&1.ops))
    |> Enum.map(&Atom.to_string/1)
    |> Enum.uniq()
    |> Enum.sort()
  end

  defp snapshot(dir) do
    for path <- Path.wildcard(Path.join(dir, "**/*"), match_dot: true),
        File.regular?(path),
        into: %{} do
      {Path.relative_to(path, dir), File.read!(path)}
    end
  end

  # A relay needs the five ports above its base, so a base too near the top is drawn again.
  defp free_port do
    {:ok, socket} = :gen_tcp.listen(0, [:binary, active: false, reuseaddr: true])
    {:ok, {_ip, port}} = :inet.sockname(socket)
    :ok = :gen_tcp.close(socket)
    if port <= 65_530, do: port, else: free_port()
  end
end
