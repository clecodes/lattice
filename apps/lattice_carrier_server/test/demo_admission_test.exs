defmodule LatticeCarrierServer.DemoAdmissionTest do
  @moduledoc """
  Row 621: the demo-only runtime admit path. These tests boot a real manifest
  deployment in this BEAM and connect over loopback. Every key here is a
  disposable key generated for the test. The macOS run uses the dev-only
  directory-sync approximation, so no durable-ack claim is made for macOS.
  """

  use ExUnit.Case, async: false

  alias Lattice.Carrier.{Telemetry, WebSocket}
  alias Lattice.{Identity, Log, Op}
  alias Lattice.Transport.WebSocket.Client
  alias LatticeCarrierServer.{DemoAdmission, Durability, Holder, Runtime}

  @moduletag :tmp_dir
  @moduletag timeout: 120_000

  @scope ["space", "thread"]

  setup %{tmp_dir: tmp_dir} do
    previous = Map.new([:manifest, :operator_root], &{&1, app_env(&1)})

    on_exit(fn ->
      :ok = safe_stop()
      Application.delete_env(:lattice_carrier_server, :demo_admission)
      System.delete_env("RELEASE_ROOT")
      Enum.each(previous, fn {key, value} -> restore_env(key, value) end)
      {:ok, _apps} = Application.ensure_all_started(:lattice_carrier_server)
    end)

    {:ok, _inets} = Application.ensure_all_started(:inets)

    space = instance_fixture(tmp_dir, "space", "replica:treehouse:test:space")
    thread = instance_fixture(tmp_dir, "thread", "replica:treehouse:test:thread")
    other = instance_fixture(tmp_dir, "other", "replica:other:test")

    manifest = write_manifest(tmp_dir, [space.entry, thread.entry, other.entry])

    %{space: space, thread: thread, other: other, manifest: manifest}
  end

  describe "off by default" do
    test "without :demo_admission a demo-key realm is unauthenticated and no admit listener runs",
         %{space: space, manifest: manifest} do
      boot!(manifest, nil)
      key = disposable()

      assert DemoAdmission.port() == nil
      assert :ets.whereis(DemoAdmission.table()) == :undefined
      refute DemoAdmission.scoped?("space")
      assert DemoAdmission.lookup("space", DemoAdmission.realm_for(key.pub)) == :error
      assert {:error, :unavailable} = DemoAdmission.admit(key.pub)
      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(space, key)
    end

    test "a manifest carrying a demo_admission field does not enable it", %{
      tmp_dir: tmp_dir,
      space: space
    } do
      path = Path.join(tmp_dir, "field-manifest.json")

      File.write!(
        path,
        Jason.encode!(%{
          "version" => 1,
          "demo_admission" => %{"instances" => ["space"], "port" => 0},
          "instances" => [space.entry]
        })
      )

      boot!(path, nil)
      key = disposable()

      assert DemoAdmission.port() == nil
      refute DemoAdmission.scoped?("space")
      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(space, key)
    end
  end

  describe "config" do
    test "configuration may only lower the bounds and the admitted cutoff never exceeds half the ceiling" do
      defaults = DemoAdmission.defaults()
      base = [instances: ["space"], port: 0]

      assert defaults.admitted_cutoff_bytes == div(defaults.ceiling_bytes, 2)
      assert defaults.admitted_cutoff_ops == div(defaults.ceiling_ops, 2)

      assert {:ok, %{limits: ^defaults}} =
               DemoAdmission.parse_config(
                 base ++
                   [
                     key_budget_bytes: defaults.key_budget_bytes * 16,
                     admits_per_minute: defaults.admits_per_minute * 10,
                     admitted_cutoff_ops: defaults.ceiling_ops * 10
                   ]
               )

      assert {:ok, %{limits: %{ceiling_ops: 100, admitted_cutoff_ops: 50}}} =
               DemoAdmission.parse_config(base ++ [ceiling_ops: 100])

      assert {:ok, %{limits: %{ceiling_bytes: 1_000, admitted_cutoff_bytes: 500}}} =
               DemoAdmission.parse_config(
                 base ++ [ceiling_bytes: 1_000, admitted_cutoff_bytes: 900]
               )

      assert :error = DemoAdmission.parse_config(base ++ [admitted_reserve_ops: 10])
      assert :error = DemoAdmission.parse_config(base ++ [admitted_cutoff_ops: -1])
    end
  end

  describe "boot refusals" do
    test "RELEASE_ROOT in the OS env refuses start with :demo_admission_in_release", %{
      tmp_dir: tmp_dir,
      manifest: manifest
    } do
      System.put_env("RELEASE_ROOT", tmp_dir)
      assert refused_boot(manifest, demo_config()) =~ "demo_admission_in_release"
      assert DemoAdmission.port() == nil
    end

    test "operator_root refuses with :demo_admission_with_operator_root", %{
      tmp_dir: tmp_dir,
      manifest: manifest
    } do
      Application.put_env(:lattice_carrier_server, :operator_root, tmp_dir)
      assert refused_boot(manifest, demo_config()) =~ "demo_admission_with_operator_root"
    end

    test "no manifest refuses with :demo_admission_without_manifest" do
      assert refused_boot(nil, demo_config()) =~ "demo_admission_without_manifest"
    end

    test "unknown instance, read-only instance, non-Treehouse replica and demo-key- manifest realm each refuse start",
         %{tmp_dir: tmp_dir, space: space, other: other} do
      assert refused_boot(write_manifest(tmp_dir, [space.entry]), demo_config(["space", "nope"])) =~
               ~s({:demo_admission_refused, {:unknown_instance, "nope"}})

      read_only =
        instance_fixture(tmp_dir, "frozen", "replica:treehouse:test:frozen", relay: false)

      assert refused_boot(write_manifest(tmp_dir, [read_only.entry]), demo_config(["frozen"])) =~
               ~s({:demo_admission_refused, {:not_relay_enabled, "frozen"}})

      assert refused_boot(write_manifest(tmp_dir, [other.entry]), demo_config(["other"])) =~
               ~s({:demo_admission_refused, {:not_treehouse, "other"}})

      colliding =
        instance_fixture(tmp_dir, "collide", "replica:treehouse:test:collide",
          extra_peer_realm: "demo-key-squatter"
        )

      assert refused_boot(write_manifest(tmp_dir, [colliding.entry]), demo_config(["collide"])) =~
               "{:demo_admission_refused, :realm_collision}"

      assert refused_boot(write_manifest(tmp_dir, [space.entry]), instances: ["space"]) =~
               "{:demo_admission_refused, :invalid_config}"

      assert refused_boot(
               write_manifest(tmp_dir, [space.entry]),
               demo_config(["space"]) ++ [ttl_ms: :forever]
             ) =~ "{:demo_admission_refused, :invalid_config}"
    end
  end

  describe "admit endpoint" do
    setup %{manifest: manifest}, do: boot!(manifest, demo_config())

    test "admits a fresh key and returns its derived realm" do
      pub = :binary.copy(<<1>>, 32)

      assert DemoAdmission.realm_for(pub) ==
               "demo-key-AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"

      assert byte_size(DemoAdmission.realm_for(pub)) == byte_size("demo-key-") + 43

      assert {200, body, headers} = post_admit(pub)
      assert body["realm"] == DemoAdmission.realm_for(pub)
      assert body["scaffolding"] == "demo"
      assert body["expires_in_s"] in 86_399..86_400
      assert body["budget_left_bytes"] == 32 * 1024
      assert Map.keys(body) |> Enum.sort() == ~w(budget_left_bytes expires_in_s realm scaffolding)
      assert headers["content-type"] == "application/json"
    end

    test "re-posting a live key is idempotent and does not extend expiry or refill budget", %{
      space: space
    } do
      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, %{"realm" => ^realm}, _} = post_admit(key.pub)
      [{^realm, _, expires_at, 0, admission}] = :ets.lookup(DemoAdmission.table(), realm)

      assert {:ok, conn} = connect_demo(space, key)
      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, post_op(space, key, "spent"))
      :ok = WebSocket.close(conn)
      [{^realm, _, ^expires_at, used, ^admission}] = :ets.lookup(DemoAdmission.table(), realm)
      assert used > 0

      # Repeat admits cost no rate token: the configured bucket holds 3.
      for _ <- 1..5 do
        assert {200, body, _} = post_admit(key.pub)
        assert body["budget_left_bytes"] == 32 * 1024 - used
      end

      assert [{^realm, _, ^expires_at, ^used, ^admission}] =
               :ets.lookup(DemoAdmission.table(), realm)

      assert {200, _, _} = post_admit(disposable().pub)
    end

    test "malformed bodies answer 400, over 256 bytes 413, other paths 404, other methods 405" do
      good = Base.encode64(disposable().pub)

      for body <- [
            "not json",
            "[]",
            Jason.encode!(%{"pubkey" => good, "extra" => 1}),
            Jason.encode!(%{"pubkey" => Base.encode64(<<1, 2, 3>>)}),
            Jason.encode!(%{"pubkey" => Base.url_encode64(:binary.copy(<<251>>, 32))}),
            Jason.encode!(%{"pubkey" => 7}),
            Jason.encode!(%{"key" => good})
          ] do
        assert {400, %{"error" => "malformed"}, _} = request(:post, "/demo/admit", body)
      end

      oversized = Jason.encode!(%{"pubkey" => String.duplicate("A", 300)})
      assert {413, _, _} = request(:post, "/demo/admit", oversized)
      assert {404, _, _} = request(:post, "/demo/other", Jason.encode!(%{"pubkey" => good}))
      assert {405, _, headers} = request(:get, "/demo/admit", nil)
      assert headers["allow"] == "POST"
    end

    test "an instance key or trusted peer key answers 409", %{space: space, other: other} do
      for pub <- [space.server_identity.pub, space.observer.pub, other.relay_identity.pub] do
        assert {409, %{"error" => "key_in_use"}, _} = post_admit(pub)
      end
    end

    test "the admit bucket answers 429 after the burst" do
      for _ <- 1..3, do: assert({200, _, _} = post_admit(disposable().pub))

      assert {429, %{"error" => "rate_limited"}, headers} = post_admit(disposable().pub)
      assert String.to_integer(headers["retry-after"]) >= 1
    end
  end

  describe "admit table cap" do
    test "a full table answers 503 and an expired row frees a slot", %{manifest: manifest} do
      boot!(manifest, demo_config(@scope, max_keys: 2))
      first = disposable()
      assert {200, _, _} = post_admit(first.pub)
      assert {200, _, _} = post_admit(disposable().pub)
      assert {503, %{"error" => "full"}, _} = post_admit(disposable().pub)

      expire(DemoAdmission.realm_for(first.pub))
      assert {200, _, _} = post_admit(disposable().pub)

      # The expired key re-admits only as a fresh row once a slot frees.
      assert {503, %{"error" => "full"}, _} = post_admit(first.pub)
    end
  end

  describe "transport" do
    setup %{manifest: manifest}, do: boot!(manifest, demo_config())

    test "an admitted key authenticates on every scoped instance under its derived realm only", %{
      space: space,
      thread: thread
    } do
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)

      for fixture <- [space, thread] do
        assert {:ok, conn} = connect_demo(fixture, key)
        assert {:ok, ids, conn} = WebSocket.advertise(conn, nil)
        assert MapSet.new(ids) == MapSet.new([fixture.base.id])
        assert {:ok, [pulled], conn} = WebSocket.pull(conn, MapSet.new())
        assert pulled == fixture.base
        assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, post_op(fixture, key, "hi"))
        assert :ok = WebSocket.close(conn)
      end
    end

    test "the same key under another realm label is unauthenticated", %{space: space} do
      key = disposable()
      other_key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {200, _, _} = post_admit(other_key.pub)

      for realm <- [
            "phone",
            "demo-key-",
            "demo-key-other",
            DemoAdmission.realm_for(other_key.pub),
            space.observer.realm_id
          ] do
        assert {:error, {:peer_error, "unauthenticated"}} = connect(space, key, realm)
      end

      # A never-admitted key under its own derived realm.
      stranger = disposable()

      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(space, stranger)
    end

    test "an out-of-scope instance in the same manifest refuses the admitted key", %{
      other: other
    } do
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(other, key)
    end

    test "manifest relay realms relay exactly as before while admission is enabled", %{
      space: space,
      other: other
    } do
      for fixture <- [space, other] do
        op = post_op(fixture, fixture.relay_identity, "resident")
        assert {:ok, conn} = connect(fixture, fixture.relay_identity)
        assert {:ok, %{accepted: [id]}, conn} = WebSocket.relay(conn, op)
        assert id == op.id
        assert {:ok, %{accepted: []}, conn} = WebSocket.relay(conn, op)
        assert :ok = WebSocket.close(conn)

        assert {:ok, conn} = connect(fixture, fixture.observer)

        assert {:error, {:peer_error, "read_only"}} =
                 WebSocket.relay(conn, post_op(fixture, fixture.observer, "observer"))

        :ok = WebSocket.close(conn)
      end
    end

    test "an expired row answers the next request unauthenticated and the expiry timer closes an idle socket",
         %{space: space} do
      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)
      assert {:ok, _sub, conn} = WebSocket.subscribe(conn, self())
      assert map_size(holder_state(space).subscribers) == 1

      expire(realm)

      assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
               Client.request_envelope(conn.client, %{type: "frontier"})

      assert map_size(holder_state(space).subscribers) == 0
      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(space, key)

      # An expired key re-admits as a fresh row with a fresh window.
      assert {200, %{"expires_in_s" => fresh}, _} = post_admit(key.pub)
      assert fresh >= 86_399

      # The old socket stays unauthenticated: re-admission never revives it.
      assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
               Client.request_envelope(conn.client, %{type: "frontier"})

      # A row that lapses while its socket sits idle closes the socket.
      [{^realm, pub, _expires_at, used, id}] = :ets.lookup(DemoAdmission.table(), realm)
      :ets.insert(DemoAdmission.table(), {realm, pub, DemoAdmission.now() + 1_500, used, id})
      assert {:ok, idle} = connect_demo(space, key)
      Process.sleep(2_500)
      assert {:error, _closed} = Client.request_envelope(idle.client, %{type: "frontier"}, 1_000)
    end

    test "a lapsed subscribed demo socket loses its subscription on the next availability hint",
         %{space: space} do
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)
      assert {:ok, %{ref: ref}, conn} = WebSocket.subscribe(conn, self())
      assert map_size(holder_state(space).subscribers) == 1

      expire(DemoAdmission.realm_for(key.pub))

      assert {:ok, resident} = connect(space, space.relay_identity)

      assert {:ok, %{accepted: [_]}, resident} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "hint"))

      await(fn -> map_size(holder_state(space).subscribers) == 0 end)
      refute_receive {:lattice_carrier, ^ref, _hint}, 300

      assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
               Client.request_envelope(conn.client, %{type: "frontier"})

      :ok = WebSocket.close(resident)
    end

    test "a hint queued before the row lapses is discarded at flush with the subscription",
         %{space: space} do
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)
      assert {:ok, %{ref: ref}, conn} = WebSocket.subscribe(conn, self())
      [socket] = Map.keys(holder_state(space).subscribers)
      assert {:ok, resident} = connect(space, space.relay_identity)

      # Leave the socket suspended with the hint queued for flush while the row is live.
      resident = hold_queued_hint(space, socket, resident, ref, 20)
      assert Map.has_key?(:sys.get_state(Holder.via(space.name)).subscribers, socket)

      expire(DemoAdmission.realm_for(key.pub))
      true = :erlang.resume_process(socket)

      refute_receive {:lattice_carrier, ^ref, _hint}, 300
      await(fn -> map_size(holder_state(space).subscribers) == 0 end)

      assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
               Client.request_envelope(conn.client, %{type: "frontier"})

      :ok = WebSocket.close(resident)
    end

    test "an owner restart empties the table: live demo sockets answer unauthenticated and re-admission works",
         %{space: space} do
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)
      old_owner = Process.whereis(DemoAdmission.Owner)

      Process.exit(old_owner, :kill)
      await(fn -> owner_restarted?(old_owner) and DemoAdmission.port() != nil end)

      assert :ets.lookup(DemoAdmission.table(), DemoAdmission.realm_for(key.pub)) == []
      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(space, key)

      # Re-admitting the key before the old socket's next request does not
      # revive that socket: it is bound to the row that authenticated it.
      assert {200, _, _} = post_admit(key.pub)

      assert {:ok, %{"type" => "error", "reason" => "unauthenticated"}} =
               Client.request_envelope(conn.client, %{type: "frontier"})

      assert {:ok, again} = connect_demo(space, key)
      assert {:ok, _ids, again} = WebSocket.advertise(again, nil)
      assert :ok = WebSocket.close(again)
    end
  end

  describe "bounds" do
    test "a general cap below the demo ceiling also binds a manifest realm on a scoped instance, answering log_full, and a size refusal there is malformed",
         %{manifest: manifest, space: space} do
      previous = Application.get_env(:lattice_carrier_server, :relay_limits, :missing)
      Application.put_env(:lattice_carrier_server, :relay_limits, max_log_entries: 2)

      on_exit(fn ->
        if previous == :missing,
          do: Application.delete_env(:lattice_carrier_server, :relay_limits),
          else: Application.put_env(:lattice_carrier_server, :relay_limits, previous)
      end)

      boot!(manifest, demo_config())
      resident = space.relay_identity

      first = Op.new(resident, space.replica, [space.base.id], :command, {:post, ["first"]})
      second = Op.new(resident, space.replica, [space.base.id], :command, {:post, ["second"]})

      # Just over the admission limit, so the frame still fits the 64,000-byte socket limit.
      big =
        Enum.find_value(46_000..49_000//25, fn n ->
          op =
            Op.new(
              resident,
              space.replica,
              [space.base.id],
              :command,
              {:post, [String.duplicate("x", n)]}
            )

          {:ok, size} = LatticeCarrierServer.RelayBounds.encoded_size(op)
          if size > LatticeCarrierServer.RelayBounds.max_op_bytes() and size < 63_900, do: op
        end)

      assert big

      assert {:ok, conn} = connect(space, resident)
      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, first)
      assert :ok = WebSocket.close(conn)

      # The general entry cap binds a manifest realm although the demo ceiling is higher.
      assert {:ok, conn} = connect(space, resident)
      assert {:error, {:peer_error, "log_full"}} = WebSocket.relay(conn, second)

      # Size refusal is a verdict on that frame, not the end of submission.
      assert {:ok, conn} = connect(space, resident)
      assert {:error, {:peer_error, "malformed"}} = WebSocket.relay(conn, big)
    end

    test "the per-key budget counts persisted growth only and then refuses with read_only", %{
      manifest: manifest,
      space: space,
      thread: thread
    } do
      boot!(manifest, demo_config(@scope, key_budget_bytes: 4_000))
      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)

      before = File.stat!(space.log_path).size
      first = post_op(space, key, String.duplicate("a", 1_500))
      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, first)
      grown = File.stat!(space.log_path).size - before
      assert grown > 1_500
      assert used(realm) == grown

      # A duplicate and a structurally rejected frame cost nothing.
      assert {:ok, %{accepted: []}, conn} = WebSocket.relay(conn, first)
      wrong = post_op(thread, key, "wrong replica")
      assert {:ok, %{rejected: [_]}, conn} = WebSocket.relay(conn, wrong)
      assert used(realm) == grown

      # A structural quarantine entry is persisted, so the key that relayed it pays for it:
      # otherwise one key could fill the instance ceiling without spending its budget.
      before = File.stat!(space.log_path).size
      forged = %{post_op(space, key, "forged") | sig: <<0::512>>}
      assert {:ok, %{quarantined: [{_id, :bad_signature}]}, conn} = WebSocket.relay(conn, forged)
      quarantined = File.stat!(space.log_path).size - before
      assert quarantined > 0
      assert used(realm) == grown + quarantined

      grown = grown + quarantined

      # The check counts the candidate's own durable growth, so an op that
      # would take the row past its budget is refused before it is written.
      at_budget_check = File.stat!(space.log_path).size

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, post_op(space, key, String.duplicate("b", 3_000)))

      assert used(realm) == grown
      assert File.stat!(space.log_path).size == at_budget_check

      assert {:ok, %{accepted: [_]}, conn} =
               WebSocket.relay(conn, post_op(space, key, "small"))

      assert used(realm) <= 4_000

      # Read access and the manifest realms are untouched.
      assert {:ok, _ids, conn} = WebSocket.advertise(conn, nil)
      assert :ok = WebSocket.close(conn)
      assert {:ok, resident} = connect(space, space.relay_identity)

      assert {:ok, %{accepted: [_]}, resident} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "still open"))

      :ok = WebSocket.close(resident)
    end

    test "growth is charged only to the admission a relay was checked against", %{
      manifest: manifest,
      space: space
    } do
      boot!(manifest, demo_config())
      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)

      [{^realm, _pub, _expires_at, 0, first}] = :ets.lookup(DemoAdmission.table(), realm)
      assert {:ok, ^first} = DemoAdmission.relay_check(space.name, realm, false, first, {0, 0})
      assert {:error, :expired} = DemoAdmission.relay_check(space.name, realm, false, nil, {0, 0})
      assert {:ok, nil} = DemoAdmission.relay_check(space.name, realm, true, nil, {0, 0})

      :ok = DemoAdmission.charge(realm, first, 100)
      assert used(realm) == 100

      # The write was in flight when the owner restarted and the key was
      # re-admitted: its growth must not land on the replacement row.
      old_owner = Process.whereis(DemoAdmission.Owner)
      Process.exit(old_owner, :kill)
      await(fn -> owner_restarted?(old_owner) and DemoAdmission.port() != nil end)
      assert {200, _, _} = post_admit(key.pub)
      [{^realm, _pub, _expires_at, 0, second}] = :ets.lookup(DemoAdmission.table(), realm)
      assert second != first

      assert {:error, :expired} =
               DemoAdmission.relay_check(space.name, realm, false, first, {0, 0})

      assert {:ok, ^second} = DemoAdmission.relay_check(space.name, realm, false, second, {0, 0})

      :ok = DemoAdmission.charge(realm, first, 40_000)
      assert used(realm) == 0

      :ok = DemoAdmission.charge(realm, second, 7)
      assert used(realm) == 7
    end

    test "a relay queued at the Holder is checked against the admission its socket authenticated",
         %{manifest: manifest, space: space} do
      boot!(manifest, demo_config())
      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)
      holder = GenServer.whereis(Holder.via(space.name))
      before = File.stat!(space.log_path).size

      # The socket passes its own liveness check while the row is live, then
      # blocks in the Holder call, so its expiry timer cannot run.
      :ok = :sys.suspend(holder)
      relay = Task.async(fn -> WebSocket.relay(conn, post_op(space, key, "queued")) end)

      await(fn ->
        match?({:message_queue_len, n} when n >= 1, Process.info(holder, :message_queue_len))
      end)

      expire(realm)
      assert {200, _, _} = post_admit(key.pub)
      :ok = :sys.resume(holder)

      assert {:error, {:peer_error, "read_only"}} =
               Task.await(relay, Holder.relay_call_timeout_ms() + 5_000)

      assert used(realm) == 0
      assert File.stat!(space.log_path).size == before
    end

    test "relay telemetry reports :accepted only when an op was accepted", %{
      manifest: manifest,
      space: space,
      thread: thread
    } do
      boot!(manifest, demo_config())
      handler = {__MODULE__, make_ref()}

      :ok =
        Telemetry.attach_many(
          handler,
          [[:lattice, :carrier, :demo_admission]],
          &__MODULE__.handle_telemetry/4,
          self()
        )

      on_exit(fn -> Telemetry.detach(handler) end)

      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)
      assert {:ok, %{rejected: [_]}, conn} = WebSocket.relay(conn, post_op(thread, key, "wrong"))
      assert_receive {:carrier_telemetry, _event, _m, %{stage: :relay, outcome: :not_accepted}}

      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, post_op(space, key, "ok"))
      assert_receive {:carrier_telemetry, _event, _m, %{stage: :relay, outcome: :accepted}}
      :ok = WebSocket.close(conn)
    end

    test "the scoped ceiling refuses every realm with read_only, holds across restart, and a relay at the ceiling does not fence",
         %{manifest: manifest, space: space, other: other} do
      # The ceiling is 4 entries, so the admitted cutoff is 2; the base log holds 1.
      config = demo_config(@scope, ceiling_ops: 4)
      boot!(manifest, config)
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)

      assert {:ok, demo} = connect_demo(space, key)
      assert {:ok, %{accepted: [_]}, demo} = WebSocket.relay(demo, post_op(space, key, "one"))
      assert {:ok, resident} = connect(space, space.relay_identity)

      assert {:ok, %{accepted: [_]}, resident} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "two"))

      assert map_size(holder_state(space).log.ops) == 3

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(demo, post_op(space, key, "x"))

      assert {:ok, %{accepted: [_]}, resident} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "three"))

      assert map_size(holder_state(space).log.ops) == 4
      refute holder_state(space).persistence_fenced
      assert :ok = Holder.ready?(Holder.via("space"))

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "four"))

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(demo, post_op(space, key, "five"))

      :ok = WebSocket.close(demo)
      :ok = WebSocket.close(resident)

      # The out-of-scope instance is not bounded by the ceiling.
      assert {:ok, outside} = connect(other, other.relay_identity)

      for text <- ~w(a b c) do
        assert {:ok, %{accepted: [_]}, ^outside} =
                 WebSocket.relay(outside, post_op(other, other.relay_identity, text))
      end

      :ok = WebSocket.close(outside)

      boot!(manifest, config)
      assert {:ok, resident} = connect(space, space.relay_identity)

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "after restart"))

      :ok = WebSocket.close(resident)
    end

    test "structurally quarantined entries count toward the admitted cutoff", %{
      manifest: manifest,
      space: space
    } do
      # The ceiling is 6 entries, so the admitted cutoff is 3.
      boot!(manifest, demo_config(@scope, ceiling_ops: 6))
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)

      for text <- ~w(forged-1 forged-2) do
        forged = %{post_op(space, key, text) | sig: <<0::512>>}

        assert {:ok, %{quarantined: [{_id, :bad_signature}]}, ^conn} =
                 WebSocket.relay(conn, forged)
      end

      state = holder_state(space)
      assert map_size(state.log.ops) == 1
      assert length(state.log.quarantine) == 2

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, post_op(space, key, "after forgeries"))

      :ok = WebSocket.close(conn)
    end

    test "admitted keys stop at the admitted cutoff while manifest realms keep the reserve", %{
      manifest: manifest,
      space: space
    } do
      # The ceiling is 6 entries, so the admitted cutoff is 3; the base log holds 1.
      boot!(manifest, demo_config(@scope, ceiling_ops: 6))
      handler = {__MODULE__, make_ref()}

      :ok =
        Telemetry.attach_many(
          handler,
          [[:lattice, :carrier, :demo_admission]],
          &__MODULE__.handle_telemetry/4,
          self()
        )

      on_exit(fn -> Telemetry.detach(handler) end)

      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, demo} = connect_demo(space, key)

      for text <- ~w(one two) do
        assert {:ok, %{accepted: [_]}, ^demo} = WebSocket.relay(demo, post_op(space, key, text))
      end

      assert map_size(holder_state(space).log.ops) == 3
      at_cutoff = File.stat!(space.log_path).size

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(demo, post_op(space, key, "three"))

      assert_receive {:carrier_telemetry, _event, _m, %{stage: :relay, outcome: :admitted_cutoff}}

      # A fresh admitted key is cut off too: the bound is on the class, not the key.
      late = disposable()
      assert {200, %{"budget_left_bytes" => budget}, _} = post_admit(late.pub)
      assert budget == DemoAdmission.limits().key_budget_bytes
      assert {:ok, late_conn} = connect_demo(space, late)

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(late_conn, post_op(space, late, "late"))

      assert_receive {:carrier_telemetry, _event, _m, %{stage: :relay, outcome: :admitted_cutoff}}
      assert File.stat!(space.log_path).size == at_cutoff
      :ok = WebSocket.close(late_conn)
      :ok = WebSocket.close(demo)

      # The manifest realm spends the reserve up to the ceiling.
      assert {:ok, resident} = connect(space, space.relay_identity)

      for text <- ~w(four five six) do
        assert {:ok, %{accepted: [_]}, ^resident} =
                 WebSocket.relay(resident, post_op(space, space.relay_identity, text))
      end

      assert map_size(holder_state(space).log.ops) == 6

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "seven"))

      assert_receive {:carrier_telemetry, _event, _m, %{stage: :relay, outcome: :ceiling}}
      refute holder_state(space).persistence_fenced
      :ok = WebSocket.close(resident)
    end

    test "a single admitted op that would cross the lowered byte cutoff is refused before it is written",
         %{manifest: manifest, space: space} do
      # The byte cutoff is clamped to 5,000; the per-key budget stays at 32 KiB.
      config = demo_config(@scope, ceiling_bytes: 10_000)
      boot!(manifest, config)
      assert DemoAdmission.limits().admitted_cutoff_bytes == 5_000
      handler = {__MODULE__, make_ref()}

      :ok =
        Telemetry.attach_many(
          handler,
          [[:lattice, :carrier, :demo_admission]],
          &__MODULE__.handle_telemetry/4,
          self()
        )

      on_exit(fn -> Telemetry.detach(handler) end)

      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, demo} = connect_demo(space, key)
      before = File.stat!(space.log_path).size
      assert before < 5_000

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(demo, post_op(space, key, String.duplicate("x", 12_000)))

      assert_receive {:carrier_telemetry, _event, _m, %{stage: :relay, outcome: :admitted_cutoff}}
      assert File.stat!(space.log_path).size == before
      assert used(realm) == 0

      # A small admitted op still fits under the cutoff.
      assert {:ok, %{accepted: [_]}, demo} = WebSocket.relay(demo, post_op(space, key, "small"))
      assert File.stat!(space.log_path).size <= 5_000
      :ok = WebSocket.close(demo)

      # The manifest realm keeps the reserve, including after a restart.
      boot!(manifest, config)
      assert {:ok, resident} = connect(space, space.relay_identity)

      assert {:ok, %{accepted: [_]}, resident} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "reserve"))

      :ok = WebSocket.close(resident)
    end

    test "a single admitted op whose durable growth exceeds the key budget is refused", %{
      manifest: manifest,
      space: space
    } do
      boot!(manifest, demo_config(@scope, key_budget_bytes: 4_000))
      handler = {__MODULE__, make_ref()}

      :ok =
        Telemetry.attach_many(
          handler,
          [[:lattice, :carrier, :demo_admission]],
          &__MODULE__.handle_telemetry/4,
          self()
        )

      on_exit(fn -> Telemetry.detach(handler) end)

      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, demo} = connect_demo(space, key)
      before = File.stat!(space.log_path).size

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(demo, post_op(space, key, String.duplicate("x", 6_000)))

      assert_receive {:carrier_telemetry, _event, _m, %{stage: :relay, outcome: :key_budget}}
      assert File.stat!(space.log_path).size == before
      assert used(realm) == 0
      :ok = WebSocket.close(demo)
    end

    test "relay_check applies the admitted cutoff to bytes and entries but never to manifest realms",
         %{manifest: manifest, space: space} do
      boot!(manifest, demo_config())
      limits = DemoAdmission.limits()
      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)
      [{^realm, _pub, _expires_at, 0, admission}] = :ets.lookup(DemoAdmission.table(), realm)

      demo = &DemoAdmission.relay_check(space.name, realm, false, admission, &1)
      resident = &DemoAdmission.relay_check(space.name, "resident-space", true, nil, &1)

      assert {:ok, ^admission} = demo.({limits.admitted_cutoff_bytes - 1, 0})
      assert {:ok, ^admission} = demo.({0, limits.admitted_cutoff_ops - 1})
      assert {:error, :admitted_cutoff} = demo.({limits.admitted_cutoff_bytes, 0})
      assert {:error, :admitted_cutoff} = demo.({0, limits.admitted_cutoff_ops})

      for sizes <- [
            {limits.admitted_cutoff_bytes - 1, 0},
            {limits.admitted_cutoff_bytes, 0},
            {0, limits.admitted_cutoff_ops},
            {limits.ceiling_bytes - 1, limits.ceiling_ops - 1}
          ] do
        assert {:ok, nil} = resident.(sizes)
      end

      for check <- [demo, resident],
          sizes <- [{limits.ceiling_bytes, 0}, {0, limits.ceiling_ops}] do
        assert {:error, :ceiling} = check.(sizes)
      end
    end

    # Row 634: a persist that has passed relay_check and is in flight when its
    # admission is replaced. These tests pin two internal details on purpose, so
    # a rename fails them loudly instead of letting them pass vacuously: the
    # Holder waits in the private `bounded_persistence/3` while its worker
    # persists, and that worker takes `Durability.with_target_lock/3` on the
    # log path before writing. The yield and size checks before the release
    # prove the write was still blocked on that lock.
    for {how, label} <- [expiry: "expiry", owner_restart: "owner restart"] do
      @tag how: how
      test "growth from a persist in flight through the Holder is never charged to a re-admitted key (#{label})",
           %{manifest: manifest, space: space, how: how} do
        previous = Application.get_env(:lattice_carrier_server, :persistence_timeout_ms)
        Application.put_env(:lattice_carrier_server, :persistence_timeout_ms, 8_000)

        on_exit(fn ->
          if previous,
            do: Application.put_env(:lattice_carrier_server, :persistence_timeout_ms, previous),
            else: Application.delete_env(:lattice_carrier_server, :persistence_timeout_ms)
        end)

        boot!(manifest, demo_config())
        key = disposable()
        realm = DemoAdmission.realm_for(key.pub)
        assert {200, _, _} = post_admit(key.pub)
        [{^realm, _pub, _expires_at, 0, first}] = :ets.lookup(DemoAdmission.table(), realm)
        assert {:ok, conn} = connect_demo(space, key)
        holder = GenServer.whereis(Holder.via(space.name))
        before = File.stat!(space.log_path).size
        test_pid = self()

        locker =
          spawn_link(fn ->
            Durability.with_target_lock(space.log_path, fn ->
              send(test_pid, :locked)

              receive do
                :release -> :ok
              end
            end)
          end)

        on_exit(fn -> Process.exit(locker, :kill) end)
        assert_receive :locked, 5_000

        relay = Task.async(fn -> WebSocket.relay(conn, post_op(space, key, "in flight")) end)

        # relay_check has passed against `first`; the persist is pending.
        await(fn ->
          Process.info(holder, :current_function) ==
            {:current_function, {Holder, :bounded_persistence, 3}}
        end)

        second = replace_in_flight(how, realm, key, locker, relay, space.log_path, before)
        assert second != first

        assert {:ok, %{accepted: [_]}, _conn} =
                 Task.await(relay, Holder.relay_call_timeout_ms() + 5_000)

        assert File.stat!(space.log_path).size > before
        assert used(realm) == 0
        refute holder_state(space).persistence_fenced
      end
    end

    test "while the admission table is missing a scoped instance refuses every relay", %{
      manifest: manifest,
      space: space,
      other: other
    } do
      boot!(manifest, demo_config())
      assert {:ok, resident} = connect(space, space.relay_identity)
      assert {:ok, outside} = connect(other, other.relay_identity)

      :ok =
        Supervisor.terminate_child(
          LatticeCarrierServer.ApplicationSupervisor,
          DemoAdmission.Supervisor
        )

      assert :ets.whereis(DemoAdmission.table()) == :undefined

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "gap"))

      assert {:ok, %{accepted: [_]}, outside} =
               WebSocket.relay(outside, post_op(other, other.relay_identity, "gap"))

      {:ok, _pid} =
        Supervisor.restart_child(
          LatticeCarrierServer.ApplicationSupervisor,
          DemoAdmission.Supervisor
        )

      assert {:ok, %{accepted: [_]}, resident} =
               WebSocket.relay(resident, post_op(space, space.relay_identity, "back"))

      :ok = WebSocket.close(resident)
      :ok = WebSocket.close(outside)
    end

    test "a fenced holder answers relay with unavailable instead of crashing the socket", %{
      manifest: manifest,
      space: space
    } do
      boot!(manifest, demo_config())
      key = disposable()
      assert {200, _, _} = post_admit(key.pub)
      :sys.replace_state(Holder.via("space"), &%{&1 | persistence_fenced: true})

      assert {:ok, resident} = connect(space, space.relay_identity)
      assert {:ok, demo} = connect_demo(space, key)

      for {conn, who} <- [{resident, space.relay_identity}, {demo, key}] do
        assert {:error, {:peer_error, "unavailable"}} =
                 WebSocket.relay(conn, post_op(space, who, "fenced"))

        assert {:ok, _ids, conn} = WebSocket.advertise(conn, nil)
        assert :ok = WebSocket.close(conn)
      end
    end

    test "a manifest realm with the demo prefix keeps its name in telemetry when admission is off",
         %{tmp_dir: tmp_dir} do
      fixture =
        instance_fixture(tmp_dir, "named", "replica:treehouse:test:named",
          extra_peer_realm: "demo-key-squatter"
        )

      boot!(write_manifest(tmp_dir, [fixture.entry]), nil)
      handler = {__MODULE__, make_ref()}

      :ok =
        Telemetry.attach_many(
          handler,
          [[:lattice, :carrier, :auth_failure], [:lattice, :carrier, :disconnect]],
          &__MODULE__.handle_telemetry/4,
          self()
        )

      on_exit(fn -> Telemetry.detach(handler) end)

      squatter = Identity.from_seed("squatter", "demo-admit-squatter-named")
      assert {:ok, conn} = connect(fixture, squatter, "demo-key-squatter")
      :ok = WebSocket.close(conn)

      # A realm the manifest does not list is still reported by class only.
      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(fixture, disposable())

      assert_receive {:carrier_telemetry, [:lattice, :carrier, :disconnect], _,
                      %{side: :server, peer_realm: "demo-key-squatter"}},
                     2_000

      assert_receive {:carrier_telemetry, [:lattice, :carrier, :auth_failure], _,
                      %{side: :server, peer_realm: "demo-key"}},
                     2_000
    end

    test "demo telemetry carries no key material", %{manifest: manifest, space: space} do
      boot!(manifest, demo_config())
      handler = {__MODULE__, make_ref()}

      :ok =
        Telemetry.attach_many(
          handler,
          [
            [:lattice, :carrier, :demo_admission],
            [:lattice, :carrier, :auth_failure],
            [:lattice, :carrier, :disconnect]
          ],
          &__MODULE__.handle_telemetry/4,
          self()
        )

      on_exit(fn -> Telemetry.detach(handler) end)

      key = disposable()
      realm = DemoAdmission.realm_for(key.pub)
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, conn} = connect_demo(space, key)
      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, post_op(space, key, "x"))
      expire(realm)
      assert {:ok, %{"reason" => "unauthenticated"}} = request_frontier(conn)
      assert {400, _, _} = request(:post, "/demo/admit", "{}")

      # A refused challenge and a closed demo session report only the realm class.
      assert {:error, {:peer_error, "unauthenticated"}} = connect_demo(space, key)
      assert {200, _, _} = post_admit(key.pub)
      assert {:ok, fresh} = connect_demo(space, key)
      :ok = WebSocket.close(fresh)
      Process.sleep(500)

      events = collect_telemetry([])

      assert {:admit, :admitted} in events
      assert {:session, :authenticated} in events
      assert {:relay, :accepted} in events
      assert {:session, :expired} in events
      assert {:admit, :malformed} in events

      secrets = [
        realm,
        Base.encode64(key.pub),
        Base.url_encode64(key.pub, padding: false),
        Base.encode16(key.pub, case: :lower)
      ]

      other = Process.get(:telemetry_other, [])

      assert Enum.any?(
               other,
               &match?({[:lattice, :carrier, :auth_failure], %{side: :server}}, &1)
             )

      assert Enum.any?(other, &match?({[:lattice, :carrier, :disconnect], %{side: :server}}, &1))

      # The client library names its own realm; only server-side events are checked.
      for {[:lattice, :carrier, _name], %{side: :server} = metadata} <- other do
        rendered = inspect(metadata, limit: :infinity)
        for secret <- secrets, do: refute(rendered =~ secret)
      end

      for {measurements, metadata} <- Process.get(:telemetry_raw) do
        assert measurements == %{}
        assert Map.keys(metadata) |> Enum.sort() == [:outcome, :stage]
        rendered = inspect({measurements, metadata}, limit: :infinity)
        for secret <- secrets, do: refute(rendered =~ secret)
      end
    end
  end

  def handle_telemetry(event, measurements, metadata, receiver),
    do: send(receiver, {:carrier_telemetry, event, measurements, metadata})

  defp collect_telemetry(acc) do
    receive do
      {:carrier_telemetry, [:lattice, :carrier, :demo_admission], measurements, metadata} ->
        Process.put(:telemetry_raw, [{measurements, metadata} | Process.get(:telemetry_raw, [])])
        collect_telemetry([{metadata.stage, metadata.outcome} | acc])

      {:carrier_telemetry, event, _measurements, metadata} ->
        Process.put(:telemetry_other, [{event, metadata} | Process.get(:telemetry_other, [])])
        collect_telemetry(acc)
    after
      200 -> acc
    end
  end

  # --- helpers ----------------------------------------------------------------------

  defp demo_config(instances \\ @scope, overrides \\ []) do
    [instances: instances, port: 0, admits_per_minute: 3] ++ overrides
  end

  defp disposable do
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519)
    %Identity{realm_id: DemoAdmission.realm_for(pub), pub: pub, priv: priv}
  end

  defp post_op(fixture, who, text) do
    Op.new(who, fixture.replica, [fixture.base.id], :command, {:post, [text]})
  end

  defp used(realm) do
    [{^realm, _pub, _expires_at, used, _id}] = :ets.lookup(DemoAdmission.table(), realm)
    used
  end

  defp expire(realm) do
    [{^realm, pub, _expires_at, used, id}] = :ets.lookup(DemoAdmission.table(), realm)
    :ets.insert(DemoAdmission.table(), {realm, pub, DemoAdmission.now() - 1, used, id})
  end

  # Replace the admission a blocked persist was checked against, release the
  # target lock, and return the replacement row's admission.
  defp replace_in_flight(:expiry, realm, key, locker, relay, log_path, before) do
    # The re-admission lands while the write is still blocked, so a charge
    # that ignored the admission would land on the replacement row.
    expire(realm)
    assert {200, _, _} = post_admit(key.pub)
    [{^realm, _pub, _expires_at, 0, second}] = :ets.lookup(DemoAdmission.table(), realm)
    still_blocked!(relay, log_path, before)
    send(locker, :release)
    second
  end

  defp replace_in_flight(:owner_restart, realm, key, locker, relay, log_path, before) do
    # Owner.init asks every scoped Holder for its session context before it
    # creates the table, so a restart cannot finish while this Holder is
    # mid-persist: the charge always meets a missing table. This case is safe
    # by construction and does not depend on charge/3 matching the admission;
    # the expiry case and the primitive charge test above cover that.
    old_owner = Process.whereis(DemoAdmission.Owner)
    Process.exit(old_owner, :kill)

    await(fn ->
      not Process.alive?(old_owner) and :ets.whereis(DemoAdmission.table()) == :undefined
    end)

    still_blocked!(relay, log_path, before)
    send(locker, :release)
    await(fn -> owner_restarted?(old_owner) and DemoAdmission.port() != nil end, 800)
    assert {200, _, _} = post_admit(key.pub)
    [{^realm, _pub, _expires_at, 0, second}] = :ets.lookup(DemoAdmission.table(), realm)
    second
  end

  defp still_blocked!(relay, log_path, before) do
    assert Task.yield(relay, 0) == nil
    assert File.stat!(log_path).size == before
  end

  defp owner_restarted?(old) do
    case Process.whereis(DemoAdmission.Owner) do
      pid when is_pid(pid) and pid != old -> :ets.whereis(DemoAdmission.table()) != :undefined
      _other -> false
    end
  end

  defp await(fun, attempts \\ 200) do
    cond do
      fun.() -> :ok
      attempts == 0 -> flunk("condition never held")
      true -> retry(fun, attempts)
    end
  end

  # Spin without sleeping: the caller must suspend the process well inside
  # the 50 ms availability coalescing window.
  defp drained(pid) do
    case Process.info(pid, [:message_queue_len, :status]) do
      [message_queue_len: 0, status: :waiting] -> :ok
      _busy -> drained(pid)
    end
  end

  # Suspends the socket with one availability hint handled and its flush still
  # pending. The flush timer starts no earlier than the resume and runs for the
  # 50 ms coalescing window, so a second suspend taken within 25 ms of the
  # resume proves the flush has not run. A slower attempt proves nothing: let
  # that hint through and queue another.
  defp hold_queued_hint(_space, _socket, _resident, _ref, 0),
    do: flunk("the socket was never suspended inside the coalescing window")

  defp hold_queued_hint(space, socket, resident, ref, attempts) do
    true = :erlang.suspend_process(socket)

    assert {:ok, %{accepted: [_]}, resident} =
             WebSocket.relay(resident, post_op(space, space.relay_identity, "hint #{attempts}"))

    await(fn ->
      match?({:message_queue_len, n} when n >= 1, Process.info(socket, :message_queue_len))
    end)

    resumed = System.monotonic_time(:millisecond)
    true = :erlang.resume_process(socket)
    drained(socket)
    true = :erlang.suspend_process(socket)

    if System.monotonic_time(:millisecond) - resumed < 25 do
      resident
    else
      true = :erlang.resume_process(socket)
      assert_receive {:lattice_carrier, ^ref, _hint}, 1_000
      hold_queued_hint(space, socket, resident, ref, attempts - 1)
    end
  end

  defp retry(fun, attempts) do
    Process.sleep(25)
    await(fun, attempts - 1)
  end

  defp request_frontier(conn), do: Client.request_envelope(conn.client, %{type: "frontier"})

  defp post_admit(pub),
    do: request(:post, "/demo/admit", Jason.encode!(%{pubkey: Base.encode64(pub)}))

  defp request(method, path, body) do
    url = ~c"http://127.0.0.1:#{DemoAdmission.port()}#{path}"

    request =
      if body,
        do: {url, [], ~c"application/json", body},
        else: {url, []}

    {:ok, {{_http, status, _reason}, headers, response}} =
      :httpc.request(method, request, [timeout: 5_000], body_format: :binary)

    headers = Map.new(headers, fn {k, v} -> {List.to_string(k), List.to_string(v)} end)

    decoded =
      case Jason.decode(response) do
        {:ok, map} when is_map(map) -> map
        _other -> response
      end

    {status, decoded, headers}
  end

  defp connect_demo(fixture, key), do: connect(fixture, key, DemoAdmission.realm_for(key.pub))

  defp connect(fixture, identity, realm \\ nil) do
    WebSocket.connect(
      hostname: "127.0.0.1",
      port: LatticeCarrierServer.port(fixture.name),
      identity: identity,
      realm: realm || identity.realm_id,
      peer_realm: fixture.server_identity.realm_id,
      peer_pubkey: fixture.server_identity.pub,
      replica: fixture.replica
    )
  end

  defp holder_state(fixture), do: :sys.get_state(Holder.via(fixture.name))

  defp instance_fixture(tmp_dir, name, replica, opts \\ []) do
    author = Identity.from_seed("author", "demo-admit-author-#{name}")
    relay_identity = Identity.from_seed("resident-#{name}", "demo-admit-relay-#{name}")
    observer = Identity.from_seed("observer-#{name}", "demo-admit-observer-#{name}")
    base = Op.new(author, replica, [], :command, {:post, ["base #{name}"]})

    dir = Path.join(tmp_dir, name)
    File.mkdir_p!(dir)
    log_path = Path.join(dir, "#{name}.log")
    assert :ok = replica |> Log.new() |> Log.append!(base) |> Log.dump(log_path)

    seed = :crypto.hash(:sha256, "demo-admit-server-#{name}-#{Path.basename(tmp_dir)}")
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    server_identity = %Identity{realm_id: "relay-#{name}", pub: pub, priv: priv}

    identity_path = Path.join(dir, "identity")
    File.write!(identity_path, Base.encode16(seed, case: :lower))
    File.chmod!(identity_path, 0o600)

    extra =
      case Keyword.get(opts, :extra_peer_realm) do
        nil ->
          []

        realm ->
          squatter = Identity.from_seed("squatter", "demo-admit-squatter-#{name}")
          [%{"realm" => realm, "pubkey" => Base.encode64(squatter.pub)}]
      end

    entry = %{
      "name" => name,
      "realm" => server_identity.realm_id,
      "identity_file" => identity_path,
      "log_file" => log_path,
      "listener" => %{"ip" => "127.0.0.1", "port" => 0},
      "trusted_peers" =>
        [
          %{"realm" => observer.realm_id, "pubkey" => Base.encode64(observer.pub)},
          %{"realm" => relay_identity.realm_id, "pubkey" => Base.encode64(relay_identity.pub)}
        ] ++ extra,
      "relay_realms" =>
        if(Keyword.get(opts, :relay, true), do: [relay_identity.realm_id], else: [])
    }

    %{
      name: name,
      replica: replica,
      base: base,
      log_path: log_path,
      relay_identity: relay_identity,
      observer: observer,
      server_identity: server_identity,
      entry: entry
    }
  end

  defp write_manifest(tmp_dir, entries) do
    path = Path.join(tmp_dir, "manifest-#{System.unique_integer([:positive])}.json")
    File.write!(path, Jason.encode!(%{"version" => 1, "instances" => entries}))
    path
  end

  defp boot!(manifest_path, demo) do
    :ok = safe_stop()
    Application.put_env(:lattice_carrier_server, :manifest, manifest_path)

    if demo,
      do: Application.put_env(:lattice_carrier_server, :demo_admission, demo),
      else: Application.delete_env(:lattice_carrier_server, :demo_admission)

    {:ok, _apps} = Application.ensure_all_started(:lattice_carrier_server)
    assert %{} = Runtime.deployment()
    :ok
  end

  defp refused_boot(manifest_path, demo) do
    :ok = safe_stop()

    if manifest_path,
      do: Application.put_env(:lattice_carrier_server, :manifest, manifest_path),
      else: Application.delete_env(:lattice_carrier_server, :manifest)

    Application.put_env(:lattice_carrier_server, :demo_admission, demo)
    assert {:error, reason} = Application.ensure_all_started(:lattice_carrier_server)
    assert DemoAdmission.port() == nil
    inspect(reason)
  end

  defp safe_stop do
    case Application.stop(:lattice_carrier_server) do
      :ok -> :ok
      {:error, {:not_started, :lattice_carrier_server}} -> :ok
    end
  end

  defp app_env(key), do: Application.get_env(:lattice_carrier_server, key, :missing)

  defp restore_env(key, :missing), do: Application.delete_env(:lattice_carrier_server, key)
  defp restore_env(key, value), do: Application.put_env(:lattice_carrier_server, key, value)
end
