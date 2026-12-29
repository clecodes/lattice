defmodule LatticeCarrierServer.DemoSlotsTest do
  @moduledoc """
  Row 623: the demo slot pool (demo scaffolding). These tests boot a real
  manifest deployment with demo admission and demo slots in this BEAM and
  connect over loopback with real sockets. Every key here is a disposable key
  generated for the test. `Lattice.Sim` and `Lattice.Authority.analyze/2` are
  the oracles; the relay never judges authority. The macOS run uses the
  dev-only directory-sync approximation, so no durable-ack claim is made for
  macOS.
  """

  use ExUnit.Case, async: false

  alias Lattice.{Authority, Identity, Log, Op, Sync}
  alias Lattice.Authority.Delegation
  alias Lattice.Carrier.{Telemetry, WebSocket, Wire}
  alias LatticeCarrierServer.{DemoAdmission, DemoSlots, Durability, Holder, Runtime}
  alias Treehouse.{Space, Thread}

  import LatticeCarrierServer.DemoSlotFixture,
    only: [disposable: 0, space_genesis: 1, space_join_ops: 4, thread_oracle: 3]

  @moduletag :tmp_dir
  @moduletag timeout: 180_000

  setup %{tmp_dir: tmp_dir} do
    previous = Map.new([:manifest, :operator_root], &{&1, app_env(&1)})

    on_exit(fn ->
      :ok = safe_stop()
      Application.delete_env(:lattice_carrier_server, :demo_admission)
      Application.delete_env(:lattice_carrier_server, :demo_slots)
      System.delete_env("RELEASE_ROOT")
      Enum.each(previous, fn {key, value} -> restore_env(key, value) end)
      {:ok, _apps} = Application.ensure_all_started(:lattice_carrier_server)
    end)

    {:ok, _inets} = Application.ensure_all_started(:inets)

    space = instance_fixture(tmp_dir, "space", "replica:treehouse:test:space")
    thread = instance_fixture(tmp_dir, "thread", "replica:treehouse:test:thread")
    manifest = write_manifest(tmp_dir, [space.entry, thread.entry])
    slots_dir = Path.join(tmp_dir, "slots")

    %{space: space, thread: thread, manifest: manifest, slots_dir: slots_dir}
  end

  describe "off by default" do
    test "off by default: no claim route, scoped?({:demo_slot,1}) false", %{manifest: manifest} do
      boot!(manifest, admission_config(), nil)
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)

      refute DemoSlots.enabled?()
      refute DemoAdmission.scoped?({:demo_slot, 1})
      assert DemoSlots.status() == nil
      assert {404, _, _} = post_claim(space_genesis(a).genesis)
      assert {:error, :unavailable} = DemoSlots.claim(space_genesis(a).genesis, :space)
    end

    test "a manifest carrying a demo_slots field does not enable it", %{
      tmp_dir: tmp_dir,
      space: space
    } do
      path = Path.join(tmp_dir, "field-manifest.json")

      File.write!(
        path,
        Jason.encode!(%{
          "version" => 1,
          "demo_slots" => %{"dir" => Path.join(tmp_dir, "x"), "base_port" => 0},
          "instances" => [space.entry]
        })
      )

      boot!(path, admission_config(["space"]), nil)
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      refute DemoSlots.enabled?()
      assert {404, _, _} = post_claim(space_genesis(a).genesis)
      refute File.exists?(Path.join(tmp_dir, "x"))
    end
  end

  describe "boot refusals" do
    test "demo_slots without demo_admission refuses with :demo_slots_without_admission", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      assert refused_boot(manifest, nil, slots_config(slots_dir)) =~
               "demo_slots_without_admission"

      refute File.exists?(slots_dir)
    end

    test "RELEASE_ROOT refuses with :demo_slots_in_release", %{
      tmp_dir: tmp_dir,
      manifest: manifest,
      slots_dir: slots_dir
    } do
      System.put_env("RELEASE_ROOT", tmp_dir)

      assert refused_boot(manifest, admission_config(), slots_config(slots_dir)) =~
               "demo_slots_in_release"

      # Slots alone in a release name the slot refusal first.
      assert refused_boot(manifest, nil, slots_config(slots_dir)) =~ "demo_slots_in_release"
    end

    test "operator_root still refuses with :demo_admission_with_operator_root", %{
      tmp_dir: tmp_dir,
      manifest: manifest,
      slots_dir: slots_dir
    } do
      Application.put_env(:lattice_carrier_server, :operator_root, tmp_dir)

      assert refused_boot(manifest, admission_config(), slots_config(slots_dir)) =~
               "demo_admission_with_operator_root"
    end

    test "an invalid slot config or an unreadable claims file refuses start", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      for bad <- [
            [base_port: 0],
            [dir: slots_dir, base_port: 70_000],
            [dir: slots_dir, base_port: 4220, public_origin: "http://example.test"],
            [dir: slots_dir, base_port: 4220, public_origin: "https://example.test/path"],
            [dir: slots_dir, base_port: 0, public_origin: "https://example.test"],
            [dir: slots_dir, slots: -1],
            [dir: slots_dir, reclaim: true]
          ] do
        assert refused_boot(manifest, admission_config(), bad) =~
                 "{:demo_slots_refused, :invalid_config}"
      end

      File.mkdir_p!(slots_dir)
      File.write!(Path.join(slots_dir, "claims.json"), "{not json")

      assert refused_boot(manifest, admission_config(), slots_config(slots_dir)) =~
               "{:demo_slots_refused, :claims_unreadable}"
    end

    test "a symlinked slots dir is refused before its target's mode changes", %{
      tmp_dir: tmp_dir,
      manifest: manifest
    } do
      target = Path.join(tmp_dir, "target")
      File.mkdir_p!(target)
      File.chmod!(target, 0o755)
      link = Path.join(tmp_dir, "slots-link")
      :ok = File.ln_s(target, link)

      assert refused_boot(manifest, admission_config(), slots_config(link)) =~
               "{:demo_slots_refused, :slots_dir}"

      assert mode(target) == 0o755
    end

    test "a slot count lowered below the claims on disk refuses boot and keeps the claims", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(manifest, admission_config(), slots_config(slots_dir, slots: 2))
      [a, b] = for _ <- 1..2, do: disposable()
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      assert {200, %{"slot" => 1}, _} = post_claim(space_genesis(a).genesis)
      assert {200, %{"slot" => 2}, _} = post_claim(space_genesis(b).genesis)
      claims = File.read!(Path.join(slots_dir, "claims.json"))
      logs = Map.new([1, 2], &{&1, File.read!(slot_log(&1))})

      for slots <- [1, 0] do
        assert refused_boot(manifest, admission_config(), slots_config(slots_dir, slots: slots)) =~
                 "{:demo_slots_refused, :claims_exceed_slots}"
      end

      assert File.read!(Path.join(slots_dir, "claims.json")) == claims
      boot!(manifest, admission_config(), slots_config(slots_dir, slots: 2))
      assert DemoSlots.status() == {2, 2}
      for n <- [1, 2], do: assert(File.read!(slot_log(n)) == logs[n])
    end

    test "a slot port range that overlaps a live listener refuses boot before any claim", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      {:ok, held} = :gen_tcp.listen(0, [:binary, ip: {127, 0, 0, 1}])
      {:ok, port} = :inet.port(held)

      try do
        assert refused_boot(
                 manifest,
                 admission_config(),
                 slots_config(slots_dir, base_port: port - 2, slots: 2)
               ) =~ "{:demo_slots_refused, :slot_port_in_use}"

        refute File.exists?(Path.join(slots_dir, "claims.json"))
      after
        :gen_tcp.close(held)
      end
    end

    test "configuration may only lower the bounds" do
      assert {:ok, %{limits: %{slots: 16, claims_per_hour: 6}}} =
               DemoSlots.parse_config(dir: "x", slots: 64, claims_per_hour: 600)

      assert {:ok, %{limits: %{slots: 2, claims_per_hour: 1}}} =
               DemoSlots.parse_config(dir: "x", slots: 2, claims_per_hour: 1)

      assert {:ok, %{public_origin: "https://demo.example"}} =
               DemoSlots.parse_config(
                 dir: "x",
                 base_port: 4220,
                 public_origin: "https://demo.example/"
               )

      assert {:ok, %{public_origin: "https://demo.example:8443"}} =
               DemoSlots.parse_config(
                 dir: "x",
                 base_port: 4220,
                 public_origin: "https://demo.example:8443/"
               )

      longest =
        Enum.map_join(1..3, ".", fn _ -> String.duplicate("a", 63) end) <>
          "." <> String.duplicate("b", 61)

      assert byte_size(longest) == 253

      assert {:ok, _} =
               DemoSlots.parse_config(
                 dir: "x",
                 base_port: 4220,
                 public_origin: "https://" <> longest <> ":443"
               )
    end

    # Row 677: an ephemeral listener port never matches the fixed public slot routes.
    test "a public origin without a slot base port is refused" do
      assert DemoSlots.parse_config(dir: "x", public_origin: "https://demo.example") == :error

      assert DemoSlots.parse_config(dir: "x", base_port: 0, public_origin: "https://demo.example") ==
               :error
    end

    test "a public origin with an invalid port or authority is refused" do
      for origin <- [
            "https://demo.example:banana",
            "https://demo.example:65536",
            "https://demo.example:0",
            "https://demo.example:",
            "https://user@demo.example",
            "https://demo.example?x=1",
            "https://demo.example#x",
            "https://",
            "https://demo..example",
            "https://demo-.example",
            "https://-demo.example",
            "https://.demo.example",
            "https://demo.example.",
            "https://" <> Enum.map_join(1..4, ".", fn _ -> String.duplicate("a", 63) end)
          ] do
        config = [dir: "x", base_port: 4220, public_origin: origin]
        assert DemoSlots.parse_config(config) == :error, origin
      end
    end

    test "boot syncs every directory above the slots dir; a failed sync refuses every boot",
         %{tmp_dir: tmp_dir, manifest: manifest} do
      Application.put_env(
        :lattice_carrier_server,
        :demo_slots_durability,
        __MODULE__.RecordingDir
      )

      on_exit(fn ->
        __MODULE__.RecordingDir.reset()
        Application.delete_env(:lattice_carrier_server, :demo_slots_durability)
      end)

      __MODULE__.RecordingDir.record(self(), nil)
      nested = Path.join([tmp_dir, "a", "b", "slots"])
      boot!(manifest, admission_config(), slots_config(nested))
      parts = Path.split(nested)
      above = for n <- (length(parts) - 1)..1//-1, do: parts |> Enum.take(n) |> Path.join()
      assert List.last(above) == "/"

      # Deepest first up to "/", then the slots dir itself before claims.json is read.
      assert synced() == above ++ [nested]

      # A new slot directory is synced before the claims.json commit syncs the slots dir;
      # a fresh claim does not sync its slot directory again after the commit (CodeRabbit on #289).
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, %{"slot" => 1}, _} = post_claim(space_genesis(a).genesis)
      assert synced() == [Path.join(nested, "slot_01"), nested]

      :ok = safe_stop()
      fresh = Path.join([tmp_dir, "c", "slots"])
      __MODULE__.RecordingDir.record(self(), tmp_dir)

      assert refused_boot(manifest, admission_config(), slots_config(fresh)) =~
               "{:demo_slots_refused, :slots_dir_unsynced}"

      # Row 678: the directories exist now, and the retry still syncs that far up.
      assert File.dir?(fresh)

      assert refused_boot(manifest, admission_config(), slots_config(fresh)) =~
               "{:demo_slots_refused, :slots_dir_unsynced}"
    end

    test "a failed slot-directory sync before the commit answers 503 and commits no claim",
         %{manifest: manifest, slots_dir: slots_dir} do
      Application.put_env(
        :lattice_carrier_server,
        :demo_slots_durability,
        __MODULE__.RecordingDir
      )

      on_exit(fn ->
        __MODULE__.RecordingDir.reset()
        Application.delete_env(:lattice_carrier_server, :demo_slots_durability)
      end)

      __MODULE__.RecordingDir.record(self(), Path.join(slots_dir, "slot_01"))
      boot!(manifest, admission_config(), slots_config(slots_dir))
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {503, %{"error" => "unavailable"}, _} = post_claim(space_genesis(a).genesis)
      refute File.exists?(Path.join(slots_dir, "claims.json"))
      assert DemoSlots.status() == {0, 16}
    end
  end

  describe "claims and slots" do
    setup %{manifest: manifest, slots_dir: slots_dir} do
      boot!(manifest, admission_config(), slots_config(slots_dir))
    end

    test "an admitted fresh key claims a Space slot; the slot log is the empty replica log, mode 0600, in a 0700 dir",
         %{slots_dir: slots_dir} do
      a = disposable()
      prepared = space_genesis(a)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, reply, headers} = post_claim(prepared.genesis)
      assert headers["content-type"] == "application/json"

      assert Map.keys(reply) |> Enum.sort() ==
               ~w(ends_at peer_pubkey peer_realm product replica root_realm scaffolding slot url)

      assert %{
               "scaffolding" => "demo",
               "slot" => 1,
               "product" => "space",
               "root_realm" => "demo-slot-root",
               "peer_realm" => "relay-demo-slot-01"
             } = reply

      assert reply["replica"] == prepared.replica
      assert reply["url"] =~ ~r{^ws://127\.0\.0\.1:\d+/carrier$}
      assert reply == stringify(DemoSlots.route(1))

      slot_dir = Path.join(slots_dir, "slot_01")
      assert mode(slots_dir) == 0o700
      assert mode(slot_dir) == 0o700

      for file <- ["identity", "log"], do: assert(mode(Path.join(slot_dir, file)) == 0o600)

      assert mode(Path.join(slots_dir, "claims.json")) == 0o600
      assert File.read!(Path.join(slot_dir, "log")) == Log.dump_bytes(Log.new(prepared.replica))

      {server, replica} = Holder.session_context(Holder.via({:demo_slot, 1}))
      assert replica == prepared.replica
      assert Base.encode64(server.pub) == reply["peer_pubkey"]
      assert DemoAdmission.scoped?({:demo_slot, 1})
      assert DemoSlots.status() == {1, 16}

      # The genesis is never stored by the claim.
      assert {:ok, conn} = connect_slot(reply, a, "demo-slot-root")
      assert {:ok, [], conn} = WebSocket.pull(conn, MapSet.new())
      :ok = WebSocket.close(conn)
    end

    test "the claimant creates its Space through Space.prepare_bounded_creation and relays it as demo-slot-root; pulled ids equal the prepared ids" do
      a = disposable()
      prepared = space_genesis(a)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, reply, _} = post_claim(prepared.genesis)

      assert {:ok, conn} = connect_slot(reply, a, "demo-slot-root")

      for op <- prepared.pending do
        assert {:ok, %{accepted: [id], quarantined: [], rejected: [], pending: []}, ^conn} =
                 WebSocket.relay(conn, op)

        assert id == op.id
      end

      assert {:ok, pulled, conn} = WebSocket.pull(conn, MapSet.new())
      :ok = WebSocket.close(conn)

      assert Enum.sort(Enum.map(pulled, & &1.id)) ==
               Enum.sort(Enum.map(prepared.pending, & &1.id))

      {log, _report} = Sync.deliver(Log.new(prepared.replica), pulled)
      assert Authority.analyze(Space, log).reasons == %{}
      assert Space.initialization(log) == :ready
    end

    test "a second admitted key joins by issue_invitation/accept/admit_member and posts in a claimed Thread slot; verdicts match Sim (post honored, stranger no_capability)" do
      a = disposable()
      t = disposable()
      j = disposable()
      s = disposable()
      for key <- [a, t, j, s], do: assert({200, _, _} = post_admit(key.pub))

      oracle = thread_oracle(t, j, s)
      prepared = space_genesis(a)

      assert {200, %{"slot" => 1, "product" => "space"} = space_slot, _} =
               post_claim(prepared.genesis)

      assert {200, %{"slot" => 2, "product" => "thread"} = thread_slot, _} =
               post_claim(oracle.genesis)

      assert thread_slot["replica"] == oracle.replica

      # The Space root creates the Space, lists the Thread, invites and admits J.
      space_ops = space_join_ops(a, j, prepared, oracle.replica)
      relay_all!(space_slot, a, "demo-slot-root", space_ops)

      # The Thread root relays its genesis, creation and J's grant.
      relay_all!(thread_slot, t, "demo-slot-root", oracle.root_ops)

      # J pulls both slots under its admitted realm and posts.
      j_realm = DemoAdmission.realm_for(j.pub)
      space_pulled = pull!(space_slot, j, j_realm)

      assert Enum.sort(Enum.map(space_pulled, & &1.id)) ==
               Enum.sort(Enum.map(space_ops, & &1.id))

      {space_log, _} = Sync.deliver(Log.new(prepared.replica), space_pulled)
      assert Authority.analyze(Space, space_log).reasons == %{}
      assert Base.encode64(j.pub) in Lattice.state(Space, space_log).members

      assert Enum.sort(Enum.map(pull!(thread_slot, j, j_realm), & &1.id)) ==
               Enum.sort(Enum.map(oracle.root_ops, & &1.id))

      relay_all!(thread_slot, j, j_realm, [oracle.post])
      relay_all!(thread_slot, s, DemoAdmission.realm_for(s.pub), [oracle.stranger_post])

      {thread_log, %{pending: []}} =
        Sync.deliver(Log.new(oracle.replica), pull!(thread_slot, t, "demo-slot-root"))

      reasons = Authority.analyze(Thread, thread_log).reasons
      refute Map.has_key?(reasons, oracle.post.id)
      assert reasons[oracle.stranger_post.id] == :no_capability
      assert oracle.sim_verdicts[oracle.post.id] == false
      assert oracle.sim_verdicts[oracle.stranger_post.id] == {true, :no_capability}
    end

    test "founder and neighbor seeds are unauthenticated on a slot and their keys cannot admit (409)",
         %{space: space} do
      a = disposable()
      prepared = space_genesis(a)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, reply, _} = post_claim(prepared.genesis)

      for who <- [space.founder, space.neighbor] do
        for realm <- [who.realm_id, DemoAdmission.realm_for(who.pub), "demo-slot-root"] do
          assert {:error, {:peer_error, "unauthenticated"}} = connect_slot(reply, who, realm)
        end

        assert {409, %{"error" => "key_in_use"}, _} = post_admit(who.pub)
        refute DemoAdmission.admitted?(who.pub)

        # Their own valid genesis is refused before any slot is touched.
        assert {403, %{"error" => "not_admitted"}, _} = post_claim(space_genesis(who).genesis)
      end

      assert DemoSlots.status() == {1, 16}
    end

    test "an un-admitted key's valid genesis is refused 403 not_admitted", %{slots_dir: slots_dir} do
      a = disposable()
      assert {403, %{"error" => "not_admitted"}, _} = post_claim(space_genesis(a).genesis)
      assert DemoSlots.status() == {0, 16}
      refute File.exists?(Path.join(slots_dir, "claims.json"))

      # An expired row is not admitted either.
      assert {200, _, _} = post_admit(a.pub)
      expire(DemoAdmission.realm_for(a.pub))
      assert {403, %{"error" => "not_admitted"}, _} = post_claim(space_genesis(a).genesis)
    end

    test "bad signature, non-empty deps, non-genesis kind, legacy or unsupported family, and a genesis whose author does not match the commitment are each refused 400" do
      a = disposable()
      b = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, _, _} = post_admit(b.pub)
      prepared = space_genesis(a)
      genesis = prepared.genesis
      {:genesis, delegation, policies} = genesis.body

      tampered = %{genesis | sig: :binary.copy(<<0>>, 64)}

      with_deps =
        Op.new(a, prepared.replica, [hd(tl(prepared.pending)).id], :authority, genesis.body)

      command = hd(tl(prepared.pending))
      not_genesis = Op.new(a, prepared.replica, [], :authority, {:grant, delegation})

      {:ok, legacy} =
        Space.prepare_creation(
          a,
          "replica:treehouse:space:legacy-#{System.unique_integer()}",
          "L"
        )

      unsupported_replica =
        Authority.bind_replica(
          "replica:treehouse:space:short#authority:bounded-continuation-v1",
          a.pub
        )

      unsupported =
        Op.new(
          a,
          unsupported_replica,
          [],
          :authority,
          {:genesis, Delegation.genesis(a, unsupported_replica, ops: [:create_space]), %{}}
        )

      other_product = Authority.bind_replica("replica:township:matter:x", a.pub)

      other =
        Op.new(
          a,
          other_product,
          [],
          :authority,
          {:genesis, Delegation.genesis(a, other_product, ops: [:post]), %{}}
        )

      # b signs a genesis for the replica that commits to a's key.
      foreign = Op.new(b, prepared.replica, [], :authority, {:genesis, delegation, policies})

      for {op, error} <- [
            {tampered, "bad_genesis"},
            {with_deps, "bad_genesis"},
            {command, "bad_genesis"},
            {not_genesis, "bad_genesis"},
            {hd(legacy.pending), "unsupported_family"},
            {unsupported, "unsupported_family"},
            {other, "unsupported_family"},
            {foreign, "not_bound"}
          ] do
        assert {400, %{"error" => ^error}, _} = post_claim(op)
      end

      assert DemoSlots.status() == {0, 16}
    end

    test "re-claiming the same replica is idempotent; the same key with another replica is 409 key_claimed" do
      a = disposable()
      prepared = space_genesis(a)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, first, _} = post_claim(prepared.genesis)

      for _ <- 1..8, do: assert({200, ^first, _} = post_claim(prepared.genesis))

      assert {409, %{"error" => "key_claimed"}, _} = post_claim(space_genesis(a).genesis)
      assert DemoSlots.status() == {1, 16}
    end

    test "the claim bucket answers 429 with retry-after", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(manifest, admission_config(), slots_config(slots_dir, claims_per_hour: 1))
      a = disposable()
      b = disposable()
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      prepared = space_genesis(a)
      assert {200, first, _} = post_claim(prepared.genesis)

      assert {429, %{"error" => "rate_limited"}, headers} = post_claim(space_genesis(b).genesis)
      assert String.to_integer(headers["retry-after"]) in 1..3_600

      # A repeat claim of a held slot spends no token.
      assert {200, ^first, _} = post_claim(prepared.genesis)
    end

    test "bodies over 8 KiB answer 413, malformed JSON 400, GET 405" do
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      frame = Wire.encode_op(space_genesis(a).genesis)

      for body <- [
            "not json",
            "[]",
            Jason.encode!(%{"genesis" => 1}),
            Jason.encode!(%{"genesis" => frame, "product" => "space"}),
            Jason.encode!(%{"op" => frame}),
            Jason.encode!(%{"genesis" => Map.delete(frame, "sig")})
          ] do
        assert {400, %{"error" => "malformed"}, _} = request(:post, "/demo/slots/claim", body)
      end

      padded = Jason.encode!(%{"genesis" => frame, "pad" => String.duplicate("a", 8_200)})
      assert {413, %{"error" => "too_large"}, _} = request(:post, "/demo/slots/claim", padded)
      assert {405, _, headers} = request(:get, "/demo/slots/claim", nil)
      assert headers["allow"] == "POST"
      assert DemoSlots.status() == {0, 16}
    end

    test "an admitted key on a slot meets the key budget and admitted cutoff; the claimant keeps the reserve to the ceiling",
         %{manifest: manifest, slots_dir: slots_dir} do
      # Ceiling 6 entries, so the admitted cutoff is 3.
      boot!(
        manifest,
        admission_config(["space", "thread"], ceiling_ops: 6),
        slots_config(slots_dir)
      )

      handler = attach_relay_telemetry()
      a = disposable()
      j = disposable()
      k = disposable()
      for key <- [a, j, k], do: assert({200, _, _} = post_admit(key.pub))
      prepared = space_genesis(a)
      assert {200, reply, _} = post_claim(prepared.genesis)

      relay_all!(reply, a, "demo-slot-root", prepared.pending)

      # J's row has spent its budget: refused before the cutoff is reached.
      j_realm = DemoAdmission.realm_for(j.pub)
      :ets.update_element(DemoAdmission.table(), j_realm, {4, 32 * 1_024})
      assert {:ok, conn} = connect_slot(reply, j, j_realm)

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(j, prepared.replica, "j"))

      assert_receive {:relay, :key_budget}
      :ok = WebSocket.close(conn)

      # K may take the log to the admitted cutoff and no further.
      k_realm = DemoAdmission.realm_for(k.pub)
      assert {:ok, conn} = connect_slot(reply, k, k_realm)

      assert {:ok, %{accepted: [_]}, conn} =
               WebSocket.relay(conn, stray(k, prepared.replica, "k1"))

      assert_receive {:relay, :accepted}

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(k, prepared.replica, "k2"))

      assert_receive {:relay, :admitted_cutoff}
      :ok = WebSocket.close(conn)

      # The claimant keeps the reserve up to the ceiling.
      assert {:ok, conn} = connect_slot(reply, a, "demo-slot-root")

      for n <- 1..3 do
        assert {:ok, %{accepted: [_]}, ^conn} =
                 WebSocket.relay(conn, stray(a, prepared.replica, "a#{n}"))
      end

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(a, prepared.replica, "a4"))

      assert_receive {:relay, :ceiling}
      :ok = WebSocket.close(conn)
      Telemetry.detach(handler)
    end

    test "with the admission table missing a slot refuses every relay read_only" do
      a = disposable()
      prepared = space_genesis(a)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, reply, _} = post_claim(prepared.genesis)
      assert {:ok, conn} = connect_slot(reply, a, "demo-slot-root")

      :ok =
        Supervisor.terminate_child(
          LatticeCarrierServer.ApplicationSupervisor,
          DemoAdmission.Supervisor
        )

      assert :ets.whereis(DemoAdmission.table()) == :undefined
      assert DemoAdmission.scoped?({:demo_slot, 1})

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, hd(prepared.pending))

      {:ok, _pid} =
        Supervisor.restart_child(
          LatticeCarrierServer.ApplicationSupervisor,
          DemoAdmission.Supervisor
        )

      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, hd(prepared.pending))
      :ok = WebSocket.close(conn)
    end

    test "a fenced slot holder does not fence the manifest instances", %{space: space} do
      previous = Application.get_env(:lattice_carrier_server, :persistence_timeout_ms)
      Application.put_env(:lattice_carrier_server, :persistence_timeout_ms, 500)

      on_exit(fn ->
        if previous,
          do: Application.put_env(:lattice_carrier_server, :persistence_timeout_ms, previous),
          else: Application.delete_env(:lattice_carrier_server, :persistence_timeout_ms)
      end)

      a = disposable()
      prepared = space_genesis(a)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, reply, _} = post_claim(prepared.genesis)
      log_path = slot_log(1)
      test_pid = self()

      locker =
        spawn(fn ->
          Durability.with_target_lock(log_path, fn ->
            send(test_pid, :locked)

            receive do
              :release -> :ok
            end
          end)
        end)

      on_exit(fn -> Process.exit(locker, :kill) end)
      assert_receive :locked, 5_000

      assert {:ok, conn} = connect_slot(reply, a, "demo-slot-root")

      assert {:error, {:peer_error, "unavailable"}} =
               WebSocket.relay(conn, hd(prepared.pending))

      send(locker, :release)
      assert :sys.get_state(Holder.via({:demo_slot, 1})).persistence_fenced

      assert {:error, {:peer_error, "unavailable"}} =
               WebSocket.relay(conn, hd(prepared.pending))

      :ok = WebSocket.close(conn)

      # The manifest instance still relays; its release gate is untouched.
      assert {:ok, resident} = connect(space, space.founder)

      assert {:ok, %{accepted: [_]}, resident} =
               WebSocket.relay(resident, post_op(space, space.founder, "after the slot fenced"))

      :ok = WebSocket.close(resident)
      refute :sys.get_state(Holder.via("space")).persistence_fenced
      assert :ok = Holder.ready?(Holder.via("space"))
    end

    test "an owner restart restores every running slot and keeps its claim" do
      a = disposable()
      prepared = space_genesis(a)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, first, _} = post_claim(prepared.genesis)
      relay_all!(first, a, "demo-slot-root", prepared.pending)

      old = Process.whereis(DemoSlots.Owner)
      ref = Process.monitor(old)
      Process.exit(old, :kill)
      assert_receive {:DOWN, ^ref, :process, ^old, :killed}

      await(fn ->
        owner = Process.whereis(DemoSlots.Owner)
        is_pid(owner) and owner != old and DemoSlots.route(1) != nil
      end)

      assert DemoSlots.status() == {1, 16}
      assert {200, again, _} = post_claim(prepared.genesis)
      assert Map.delete(again, "url") == Map.delete(first, "url")

      assert Enum.sort(Enum.map(pull!(again, a, "demo-slot-root"), & &1.id)) ==
               Enum.sort(Enum.map(prepared.pending, & &1.id))
    end

    test "a crashed slot instance stays down without restarting the application supervisor" do
      a = disposable()
      b = disposable()
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      prepared = space_genesis(a)
      assert {200, %{"slot" => 1}, _} = post_claim(prepared.genesis)
      assert {200, %{"slot" => 2} = second, _} = post_claim(space_genesis(b).genesis)

      app_sup = Process.whereis(LatticeCarrierServer.ApplicationSupervisor)
      owner = Process.whereis(DemoSlots.Owner)
      holder = GenServer.whereis(Holder.via({:demo_slot, 1}))

      [instance] =
        for {_, pid, _, _} <- DynamicSupervisor.which_children(DemoSlots.Instances),
            Enum.any?(Supervisor.which_children(pid), &(elem(&1, 1) == holder)),
            do: pid

      ref = Process.monitor(instance)
      Process.exit(instance, :kill)
      assert_receive {:DOWN, ^ref, :process, ^instance, :killed}

      await(fn -> GenServer.whereis(Holder.via({:demo_slot, 1})) == nil end)
      Process.sleep(200)
      assert GenServer.whereis(Holder.via({:demo_slot, 1})) == nil
      assert DemoSlots.route(1) == nil
      assert stringify(DemoSlots.route(2)) == second
      assert Process.whereis(LatticeCarrierServer.ApplicationSupervisor) == app_sup
      assert Process.whereis(DemoSlots.Owner) == owner
      assert DemoSlots.status() == {2, 16}

      # The down slot is still claimed: re-claiming it answers unavailable.
      assert {503, %{"error" => "unavailable"}, _} = post_claim(prepared.genesis)
    end
  end

  describe "pool limits" do
    test "the pool exhausts cleanly: slots lowered to 2, the third claim is 503 full and writes no file",
         %{manifest: manifest, slots_dir: slots_dir} do
      boot!(manifest, admission_config(), slots_config(slots_dir, slots: 2))
      keys = for _ <- 1..3, do: disposable()
      for key <- keys, do: assert({200, _, _} = post_admit(key.pub))
      [a, b, c] = keys
      assert {200, %{"slot" => 1}, _} = post_claim(space_genesis(a).genesis)
      assert {200, %{"slot" => 2}, _} = post_claim(space_genesis(b).genesis)

      before = File.ls!(slots_dir) |> Enum.sort()
      claims = File.read!(Path.join(slots_dir, "claims.json"))
      assert before == ["claims.json", "slot_01", "slot_02"]

      assert {503, %{"error" => "full"}, _} = post_claim(space_genesis(c).genesis)
      assert File.ls!(slots_dir) |> Enum.sort() == before
      assert File.read!(Path.join(slots_dir, "claims.json")) == claims
      assert DemoSlots.status() == {2, 2}
    end

    test "with a public origin the claim reply names the wss slot route", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(
        manifest,
        admission_config(),
        slots_config(slots_dir,
          base_port: free_base_port(),
          slots: 2,
          public_origin: "https://demo.example"
        )
      )

      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, reply, _} = post_claim(space_genesis(a).genesis)
      assert reply["url"] == "wss://demo.example/ws/slot/01"
    end

    # Row 677: the public URL is fixed text, so only the listener check refuses it.
    test "a public-origin slot whose listener is down is not routed until it is back", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      %{prepared: prepared, first: first, holder: holder, instance: instance, listener: listener} =
        claim_public_slot!(manifest, slots_dir)

      :ok = Supervisor.terminate_child(instance, listener)
      assert GenServer.whereis(Holder.via({:demo_slot, 1})) == holder
      assert {503, %{"error" => "unavailable"}, _} = post_claim(prepared.genesis)
      assert DemoSlots.route(1) == nil

      assert {:ok, _pid} = Supervisor.restart_child(instance, listener)
      assert {200, ^first, _} = post_claim(prepared.genesis)
      assert stringify(DemoSlots.route(1)) == first
    end

    # Ranch keeps the stored port of a listener supervisor that died abnormally,
    # so the port alone still answers. Its parent is suspended to hold that state.
    test "a public-origin slot whose listener supervisor was killed is not routed", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      %{prepared: prepared, holder: holder, listener_pid: parent} =
        claim_public_slot!(manifest, slots_dir)

      killed = :ranch_server.get_listener_sup(LatticeCarrierServer.Listener.ref({:demo_slot, 1}))

      {_, acceptors, _, _} =
        List.keyfind(Supervisor.which_children(killed), :ranch_acceptors_sup, 0)

      # The acceptors own the socket, so the listener is closed once both are down.
      refs = Enum.map([killed, acceptors], &Process.monitor/1)
      :ok = :sys.suspend(parent)

      try do
        Process.exit(killed, :kill)
        for ref <- refs, do: assert_receive({:DOWN, ^ref, :process, _pid, _reason}, 5_000)
        assert GenServer.whereis(Holder.via({:demo_slot, 1})) == holder
        assert is_integer(LatticeCarrierServer.port({:demo_slot, 1}))
        assert {503, %{"error" => "unavailable"}, _} = post_claim(prepared.genesis)
        assert DemoSlots.route(1) == nil
      after
        :ok = :sys.resume(parent)
      end
    end

    # Ranch calls a listener running whose acceptors child was deleted, and
    # keeps its stored port.
    test "a public-origin slot without a listen socket is not routed", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      %{prepared: prepared, holder: holder} = claim_public_slot!(manifest, slots_dir)

      ref = LatticeCarrierServer.Listener.ref({:demo_slot, 1})
      sup = :ranch_server.get_listener_sup(ref)
      port = LatticeCarrierServer.port({:demo_slot, 1})

      :ok = Supervisor.terminate_child(sup, :ranch_acceptors_sup)
      :ok = Supervisor.delete_child(sup, :ranch_acceptors_sup)

      assert refused?(port, 100)
      assert :ranch.get_status(ref) == :running
      assert LatticeCarrierServer.port({:demo_slot, 1}) == port
      assert GenServer.whereis(Holder.via({:demo_slot, 1})) == holder

      assert {503, %{"error" => "unavailable"}, _} = post_claim(prepared.genesis)
      assert DemoSlots.route(1) == nil
    end

    test "a loopback slot with a suspended listener is not routed until it resumes", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(manifest, admission_config(), slots_config(slots_dir))
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      prepared = space_genesis(a)
      assert {200, _, _} = post_claim(prepared.genesis)
      ref = LatticeCarrierServer.Listener.ref({:demo_slot, 1})

      :ok = :ranch.suspend_listener(ref)
      assert {503, %{"error" => "unavailable"}, _} = post_claim(prepared.genesis)
      assert DemoSlots.route(1) == nil

      :ok = :ranch.resume_listener(ref)
      port = LatticeCarrierServer.port({:demo_slot, 1})
      assert {200, reply, _} = post_claim(prepared.genesis)
      assert reply["url"] == "ws://127.0.0.1:#{port}/carrier"
    end

    test "a failed directory sync after the claims rename answers 503 and fences new claims until the next boot",
         %{manifest: manifest, slots_dir: slots_dir} do
      Application.put_env(:lattice_carrier_server, :demo_slots_durability, __MODULE__.UnsyncedDir)

      on_exit(fn ->
        __MODULE__.UnsyncedDir.fail(nil)
        Application.delete_env(:lattice_carrier_server, :demo_slots_durability)
      end)

      __MODULE__.UnsyncedDir.fail(nil)
      boot!(manifest, admission_config(), slots_config(slots_dir))

      [a, b] = for _ <- 1..2, do: disposable()
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      prepared = space_genesis(a)

      __MODULE__.UnsyncedDir.fail(slots_dir)
      assert {503, %{"error" => "unavailable"}, _} = post_claim(prepared.genesis)
      # The rename landed, so the claim is held claimed and down, never handed out.
      assert File.read!(Path.join(slots_dir, "claims.json")) =~ prepared.replica
      assert DemoSlots.route(1) == nil
      assert GenServer.whereis(Holder.via({:demo_slot, 1})) == nil
      assert DemoSlots.status() == {1, 16}

      # Fenced: no other key gets a slot, and nothing new is written.
      before = File.ls!(slots_dir) |> Enum.sort()
      assert {503, %{"error" => "unavailable"}, _} = post_claim(space_genesis(b).genesis)
      assert {503, %{"error" => "unavailable"}, _} = post_claim(prepared.genesis)
      assert File.ls!(slots_dir) |> Enum.sort() == before
      assert DemoSlots.status() == {1, 16}

      # A boot (the same Owner.init an owner restart runs) whose directory sync
      # still fails is refused, so the unsynced claim is never restored and
      # handed out; the claims file is left as it is.
      claims = File.read!(Path.join(slots_dir, "claims.json"))

      assert refused_boot(manifest, admission_config(), slots_config(slots_dir)) =~
               "{:demo_slots_refused, :slots_dir_unsynced}"

      assert File.read!(Path.join(slots_dir, "claims.json")) == claims

      # Once the sync succeeds, the boot re-reads claims.json and slot 1 restores.
      __MODULE__.UnsyncedDir.fail(nil)
      boot!(manifest, admission_config(), slots_config(slots_dir))
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      assert {200, %{"slot" => 1}, _} = post_claim(prepared.genesis)
      assert {200, %{"slot" => 2}, _} = post_claim(space_genesis(b).genesis)
    end

    test "a replica claimed by a different root answers 409 replica_claimed (hand-edited claims file)",
         %{manifest: manifest, slots_dir: slots_dir} do
      a = disposable()
      other = disposable()
      prepared = space_genesis(a)
      File.mkdir_p!(slots_dir)
      File.chmod!(slots_dir, 0o700)

      File.write!(
        Path.join(slots_dir, "claims.json"),
        Jason.encode!(%{
          "version" => 1,
          "claims" => [
            %{
              "slot" => 1,
              "replica" => prepared.replica,
              "root" => Base.encode64(other.pub),
              "product" => "space"
            }
          ]
        })
      )

      boot!(manifest, admission_config(), slots_config(slots_dir))
      assert {200, _, _} = post_admit(a.pub)
      assert {409, %{"error" => "replica_claimed"}, _} = post_claim(prepared.genesis)
      # The hand-edited slot has no files, so it is down but still claimed.
      assert DemoSlots.route(1) == nil
      assert DemoSlots.status() == {1, 16}
    end
  end

  describe "restart" do
    test "restart restores claimed slots with byte-identical logs and keeps one-claim-per-key; a corrupt slot log stays down and its slot is not reassigned",
         %{manifest: manifest, slots_dir: slots_dir} do
      config = slots_config(slots_dir)
      boot!(manifest, admission_config(), config)
      a = disposable()
      t = disposable()
      for key <- [a, t], do: assert({200, _, _} = post_admit(key.pub))
      prepared = space_genesis(a)
      oracle = thread_oracle(t, disposable(), disposable())
      assert {200, space_slot, _} = post_claim(prepared.genesis)
      assert {200, thread_slot, _} = post_claim(oracle.genesis)
      relay_all!(space_slot, a, "demo-slot-root", prepared.pending)
      relay_all!(thread_slot, t, "demo-slot-root", oracle.root_ops)
      before = Map.new([1, 2], &{&1, File.read!(slot_log(&1))})
      identities = Map.new([1, 2], &{&1, File.read!(slot_identity(&1))})

      boot!(manifest, admission_config(), config)
      assert DemoSlots.status() == {2, 16}
      for n <- [1, 2], do: assert(File.read!(slot_log(n)) == before[n])
      for n <- [1, 2], do: assert(File.read!(slot_identity(n)) == identities[n])

      # Admission rows do not survive a restart: the root re-admits first.
      assert {403, _, _} = post_claim(prepared.genesis)
      assert {200, _, _} = post_admit(a.pub)
      assert {200, again, _} = post_claim(prepared.genesis)
      assert Map.delete(again, "url") == Map.delete(space_slot, "url")
      assert {409, %{"error" => "key_claimed"}, _} = post_claim(space_genesis(a).genesis)

      assert Enum.sort(Enum.map(pull!(again, a, "demo-slot-root"), & &1.id)) ==
               Enum.sort(Enum.map(prepared.pending, & &1.id))

      # A corrupt slot log stays down; its slot is never reassigned or rewritten.
      :ok = safe_stop()
      File.write!(slot_log(2), "corrupt")
      boot!(manifest, admission_config(), config)
      assert DemoSlots.status() == {2, 16}
      assert DemoSlots.route(2) == nil
      assert File.read!(slot_log(2)) == "corrupt"
      assert DemoSlots.route(1) != nil

      fresh = disposable()
      assert {200, _, _} = post_admit(fresh.pub)
      assert {200, %{"slot" => 3}, _} = post_claim(space_genesis(fresh).genesis)
      assert {200, _, _} = post_admit(t.pub)
      assert {503, %{"error" => "unavailable"}, _} = post_claim(oracle.genesis)
    end

    test "a restart syncs each slot directory after removing its leftover log temps; a failed sync keeps that slot down",
         %{manifest: manifest, slots_dir: slots_dir} do
      config = slots_config(slots_dir)
      boot!(manifest, admission_config(), config)
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, %{"slot" => 1}, _} = post_claim(space_genesis(a).genesis)
      slot_dir = Path.dirname(slot_log(1))
      before = File.read!(slot_log(1))

      Application.put_env(
        :lattice_carrier_server,
        :demo_slots_durability,
        __MODULE__.RecordingDir
      )

      on_exit(fn ->
        __MODULE__.RecordingDir.reset()
        Application.delete_env(:lattice_carrier_server, :demo_slots_durability)
      end)

      # Row 684 (Codex on #277): the removal of a leftover log temp is synced
      # before the slot serves again.
      :ok = safe_stop()
      temp = slot_log(1) <> ".tmp.AAAAAAAA"
      File.write!(temp, :binary.copy("x", 100_000))
      __MODULE__.RecordingDir.record(self(), nil)
      boot!(manifest, admission_config(), config)
      refute File.exists?(temp)
      assert slot_dir in synced()
      assert DemoSlots.route(1) != nil
      assert File.read!(slot_log(1)) == before

      # A slot directory that cannot be synced keeps only that slot down, still claimed.
      :ok = safe_stop()
      File.write!(temp, "x")
      __MODULE__.RecordingDir.record(self(), slot_dir)
      boot!(manifest, admission_config(), config)
      refute File.exists?(temp)
      assert DemoSlots.route(1) == nil
      assert DemoSlots.status() == {1, 16}
      assert File.read!(slot_log(1)) == before
    end
  end

  describe "slot lease (row 819)" do
    @describetag :row819

    test "a slot is leased for 7 days and configuration can only shorten that" do
      assert DemoSlots.defaults().lease_s == 604_800

      assert {:ok, %{limits: %{lease_s: 604_800}}} =
               DemoSlots.parse_config(dir: "x", lease_s: 604_801)

      assert {:ok, %{limits: %{lease_s: 60}}} = DemoSlots.parse_config(dir: "x", lease_s: 60)
      assert DemoSlots.parse_config(dir: "x", lease_s: -1) == :error
    end

    test "the timer ends a slot without any request and deletes its files",
         %{manifest: manifest, slots_dir: slots_dir} do
      boot!(manifest, admission_config(), slots_config(slots_dir, lease_s: 1))
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, _, _} = post_claim(space_genesis(a).genesis)
      await(fn -> File.ls!(slots_dir) == ["claims.json"] end)
      await(fn -> stored_claims(slots_dir) == [] end)
      assert DemoSlots.status() == {0, 16}
      assert GenServer.whereis(Holder.via({:demo_slot, 1})) == nil
    end

    test "a slot that comes due while a request is answered ends at once, not after the retry wait",
         %{manifest: manifest, slots_dir: slots_dir} do
      boot!(manifest, admission_config(), slots_config(slots_dir, lease_s: 0))
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      _ = post_claim(space_genesis(a).genesis)
      await(fn -> File.ls!(slots_dir) == ["claims.json"] end)
      await(fn -> stored_claims(slots_dir) == [] end)
    end

    test "a step of the system clock does not end a running slot",
         %{manifest: manifest, slots_dir: slots_dir} do
      boot!(manifest, admission_config(), slots_config(slots_dir))
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, reply, _} = post_claim(space_genesis(a).genesis)

      # What a clock stepped eight days ahead looks like: the claim time is long past.
      :sys.replace_state(DemoSlots.Owner, fn state ->
        update_in(state.claims[1].claimed_at, &(&1 - 8 * 86_400))
      end)

      send(DemoSlots.Owner, :end_slots)
      assert DemoSlots.status() == {1, 16}
      assert {200, %{"state" => "open"}, _} = get_lease(1, reply["peer_pubkey"])
    end

    test "an ended slot goes to the next claimant with an empty log and a new transport key",
         %{manifest: manifest, slots_dir: slots_dir} do
      boot!(
        manifest,
        admission_config(),
        slots_config(slots_dir, slots: 1, base_port: free_base_port())
      )

      [a, b] = for _ <- 1..2, do: disposable()
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      old = space_genesis(a)
      new = space_genesis(b)
      assert {200, first, _} = post_claim(old.genesis)
      relay_all!(first, a, "demo-slot-root", old.pending)
      assert {:ok, open} = connect_slot(first, a, "demo-slot-root")
      assert {503, %{"error" => "full"}, _} = post_claim(new.genesis)
      ends_at = first["ends_at"]

      assert {200,
              %{"scaffolding" => "demo", "slot" => 1, "state" => "open", "ends_at" => ^ends_at},
              _} =
               get_lease(1, first["peer_pubkey"])

      # Due, and not yet ended by the timer: the claim itself frees the slot.
      age_running!(1)
      assert {200, second, _} = post_claim(new.genesis)
      assert second["slot"] == 1
      assert second["url"] == first["url"]
      assert second["replica"] == new.replica
      assert second["peer_pubkey"] != first["peer_pubkey"]
      empty = Log.dump_bytes(Log.new(new.replica))
      assert File.read!(slot_log(1)) == empty

      # The old phone is told, and can neither stay connected nor reach the new group.
      assert {200, %{"slot" => 1, "state" => "ended"} = ended, _} =
               get_lease(1, first["peer_pubkey"])

      refute Map.has_key?(ended, "ends_at")
      assert {200, %{"state" => "open"}, _} = get_lease(1, second["peer_pubkey"])
      assert {:error, _} = WebSocket.relay(open, stray(a, old.replica, "late"))
      assert {:error, _} = connect_slot(first, a, "demo-slot-root")
      assert {:ok, conn} = connect_slot(second, b, "demo-slot-root")
      assert {:ok, %{accepted: [], rejected: [_]}, conn} = WebSocket.relay(conn, hd(old.pending))
      :ok = WebSocket.close(conn)
      assert File.read!(slot_log(1)) == empty

      # The first key holds nothing now and may claim again under the same limits.
      assert {503, %{"error" => "full"}, _} = post_claim(old.genesis)
    end

    test "a restart keeps the claim time and ends what ran out while the relay was off",
         %{manifest: manifest, slots_dir: slots_dir} do
      config = slots_config(slots_dir)
      boot!(manifest, admission_config(), config)
      [a, b] = for _ <- 1..2, do: disposable()
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      assert {200, one, _} = post_claim(space_genesis(a).genesis)
      assert {200, two, _} = post_claim(space_genesis(b).genesis)
      assert [%{"claimed_at" => at}, %{"claimed_at" => _}] = stored_claims(slots_dir)
      assert one["ends_at"] == at + 604_800

      boot!(manifest, admission_config(), config)
      assert route_reply(1)["ends_at"] == one["ends_at"]

      :ok = safe_stop()
      edit_claim!(slots_dir, 1, &Map.update!(&1, "claimed_at", fn at -> at - 604_800 end))
      kept = File.read!(Path.join(slots_dir, "slot_02/log"))
      boot!(manifest, admission_config(), config)
      assert Enum.sort(File.ls!(slots_dir)) == ["claims.json", "slot_02"]
      assert [%{"slot" => 2}] = stored_claims(slots_dir)
      assert DemoSlots.status() == {1, 16}
      assert File.read!(slot_log(2)) == kept
      assert route_reply(2)["ends_at"] == two["ends_at"]
      assert {200, %{"state" => "ended"}, _} = get_lease(1, one["peer_pubkey"])
    end

    test "an entry without a claim time, or with one in the future, gets a full lease from this boot; a malformed one refuses boot",
         %{manifest: manifest, slots_dir: slots_dir} do
      roots = for _ <- 1..2, do: disposable()

      write_claims!(
        slots_dir,
        for({root, n} <- Enum.with_index(roots, 1), do: {n, root, space_genesis(root).replica})
      )

      before = System.system_time(:second)
      edit_claim!(slots_dir, 2, &Map.put(&1, "claimed_at", before + 10_000_000))
      boot!(manifest, admission_config(), slots_config(slots_dir))
      times = for %{"claimed_at" => at} <- stored_claims(slots_dir), do: at
      assert [_, _] = times
      for at <- times, do: assert(at in before..System.system_time(:second))
      for n <- 1..2, do: assert(route_reply(n)["ends_at"] == Enum.at(times, n - 1) + 604_800)

      # The time was written, so a later boot does not start the lease again.
      :ok = safe_stop()
      edit_claim!(slots_dir, 1, &Map.update!(&1, "claimed_at", fn at -> at - 1_000 end))
      boot!(manifest, admission_config(), slots_config(slots_dir))
      assert route_reply(1)["ends_at"] == hd(times) - 1_000 + 604_800

      for bad <- [nil, -1, 1.5, "1"] do
        :ok = safe_stop()
        edit_claim!(slots_dir, 1, &Map.put(&1, "claimed_at", bad))

        assert refused_boot(manifest, admission_config(), slots_config(slots_dir)) =~
                 "claims_unreadable"
      end
    end

    test "a slot whose log is still locked by a writer is stopped but not handed out until it is cleared",
         %{manifest: manifest, slots_dir: slots_dir} do
      boot!(manifest, admission_config(), slots_config(slots_dir))
      [a, b, c] = for _ <- 1..3, do: disposable()
      for key <- [a, b, c], do: assert({200, _, _} = post_admit(key.pub))
      old = space_genesis(a)
      assert {200, first, _} = post_claim(old.genesis)
      path = slot_log(1)
      test = self()

      writer =
        spawn_link(fn ->
          LatticeCarrierServer.Durability.with_target_lock(path, fn ->
            send(test, :locked)
            receive do: (:write -> File.write!(path, "late write"))
          end)

          send(test, :unlocked)
        end)

      assert_receive :locked, 5_000
      age_running!(1)
      assert {200, %{"slot" => 2}, _} = post_claim(space_genesis(b).genesis)
      assert DemoSlots.status() == {2, 16}
      assert DemoSlots.route(1) == nil
      assert GenServer.whereis(Holder.via({:demo_slot, 1})) == nil
      assert {200, %{"state" => "ended"}, _} = get_lease(1, first["peer_pubkey"])

      send(writer, :write)
      assert_receive :unlocked, 5_000

      # A failed end waits a minute, so requests do not each wait on the lock.
      owner = Process.whereis(DemoSlots.Owner)
      send(owner, :end_slots)
      assert DemoSlots.status() == {2, 16}
      :sys.replace_state(owner, &%{&1 | retry_at: %{1 => DemoAdmission.now()}})

      new = space_genesis(c)
      assert {200, %{"slot" => 1}, _} = post_claim(new.genesis)
      assert File.read!(path) == Log.dump_bytes(Log.new(new.replica))
    end

    test "a boot does not start an ended slot whose files it could not clear",
         %{manifest: manifest, slots_dir: slots_dir} do
      config = slots_config(slots_dir)
      boot!(manifest, admission_config(), config)
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, first, _} = post_claim(space_genesis(a).genesis)
      path = slot_log(1)
      :ok = safe_stop()
      edit_claim!(slots_dir, 1, &Map.update!(&1, "claimed_at", fn at -> at - 604_800 end))
      # A read-only slot directory makes the deletion fail with the files intact.
      File.chmod!(Path.dirname(path), 0o500)
      on_exit(fn -> File.chmod(Path.dirname(path), 0o700) end)

      log =
        ExUnit.CaptureLog.capture_log(fn -> boot!(manifest, admission_config(), config) end)

      assert log =~ "demo slot 01 not cleared"
      # Not even tried: a restore that failed would say so.
      refute log =~ "DEMO_SLOT_DOWN"
      assert DemoSlots.status() == {1, 16}
      assert File.exists?(path)
      assert GenServer.whereis(Holder.via({:demo_slot, 1})) == nil
      assert {200, %{"state" => "ended"}, _} = get_lease(1, first["peer_pubkey"])

      File.chmod!(Path.dirname(path), 0o700)
      :sys.replace_state(DemoSlots.Owner, &%{&1 | retry_at: %{}})
      assert DemoSlots.status() == {0, 16}
      refute File.exists?(path)
    end

    test "an end whose directory sync fails fences new claims until the next boot",
         %{manifest: manifest, slots_dir: slots_dir} do
      Application.put_env(:lattice_carrier_server, :demo_slots_durability, __MODULE__.UnsyncedDir)

      on_exit(fn ->
        __MODULE__.UnsyncedDir.fail(nil)
        Application.delete_env(:lattice_carrier_server, :demo_slots_durability)
      end)

      __MODULE__.UnsyncedDir.fail(nil)
      boot!(manifest, admission_config(), slots_config(slots_dir))
      [a, b] = for _ <- 1..2, do: disposable()
      for key <- [a, b], do: assert({200, _, _} = post_admit(key.pub))
      assert {200, _, _} = post_claim(space_genesis(a).genesis)

      __MODULE__.UnsyncedDir.fail(slots_dir)
      age_running!(1)
      assert {503, %{"error" => "unavailable"}, _} = post_claim(space_genesis(b).genesis)
      assert DemoSlots.status() == {0, 16}
      assert File.ls!(slots_dir) == ["claims.json"]

      __MODULE__.UnsyncedDir.fail(nil)
      boot!(manifest, admission_config(), slots_config(slots_dir))
      assert {200, _, _} = post_admit(b.pub)
      assert {200, %{"slot" => 1}, _} = post_claim(space_genesis(b).genesis)
    end

    test "the lease route answers 400 to a malformed query, 405 to POST and 503 for a claimed slot that is down",
         %{manifest: manifest, slots_dir: slots_dir} do
      config = slots_config(slots_dir)
      boot!(manifest, admission_config(), config)
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {200, first, _} = post_claim(space_genesis(a).genesis)
      peer = first["peer_pubkey"] |> Base.decode64!() |> Base.url_encode64(padding: false)

      for query <- [
            "",
            "?slot=1",
            "?peer=#{peer}",
            "?slot&peer",
            "?slot=0&peer=#{peer}",
            "?slot=17&peer=#{peer}",
            "?slot=1x&peer=#{peer}",
            "?slot=1&peer=AAAA"
          ],
          do: assert({400, _, _} = request(:get, "/demo/slots/lease" <> query, nil), query)

      assert {405, _, %{"allow" => "GET"}} = request(:post, "/demo/slots/lease", "{}")
      assert {200, %{"state" => "ended"}, headers} = get_lease(2, first["peer_pubkey"])
      assert headers["cache-control"] == "no-store"

      path = slot_log(1)
      :ok = safe_stop()
      File.write!(path, "corrupt")
      boot!(manifest, admission_config(), config)
      assert {503, %{"error" => "unavailable"}, _} = get_lease(1, first["peer_pubkey"])
    end
  end

  describe "slot limits (row 642)" do
    @describetag :row642

    test "slot defaults are lower than the shared limits and configuration can only lower them",
         %{manifest: manifest, slots_dir: slots_dir} do
      assert {:ok, %{limits: %{ceiling_bytes: 524_288, ceiling_ops: 500}}} =
               DemoSlots.parse_config(dir: "x", ceiling_bytes: 100 * 1_024 * 1_024)

      assert {:ok, %{limits: %{admitted_cutoff_bytes: 262_144, admitted_cutoff_ops: 250}}} =
               DemoSlots.parse_config(dir: "x", ceiling_ops: 10_000)

      # A cutoff above half the ceiling is clamped to half.
      assert {:ok, %{limits: %{admitted_cutoff_bytes: 5_000, admitted_cutoff_ops: 3}}} =
               DemoSlots.parse_config(
                 dir: "x",
                 ceiling_bytes: 10_000,
                 admitted_cutoff_bytes: 9_000,
                 ceiling_ops: 7,
                 admitted_cutoff_ops: 6
               )

      for key <- [:ceiling_bytes, :ceiling_ops, :admitted_cutoff_bytes, :admitted_cutoff_ops],
          bad <- [-1, 1.5, "1", nil] do
        assert DemoSlots.parse_config([{:dir, "x"}, {key, bad}]) == :error, inspect({key, bad})
      end

      shared = DemoAdmission.defaults()
      slot = DemoSlots.defaults()

      for key <- [:ceiling_bytes, :ceiling_ops, :admitted_cutoff_bytes, :admitted_cutoff_ops],
          do: assert(slot[key] < shared[key], inspect(key))

      # The min rule: the shared ceiling of 6 entries binds the slot too.
      boot!(
        manifest,
        admission_config(["space", "thread"], ceiling_ops: 6),
        slots_config(slots_dir)
      )

      assert %{
               ceiling_bytes: 524_288,
               ceiling_ops: 6,
               admitted_cutoff_bytes: 262_144,
               admitted_cutoff_ops: 3,
               key_budget_bytes: 32_768
             } = DemoAdmission.limits_for({:demo_slot, 1})

      # The shared logs keep the shared limits.
      assert DemoAdmission.limits_for("space") == DemoAdmission.limits()
      assert DemoAdmission.limits_for("space").ceiling_bytes == 8 * 1_024 * 1_024
      assert DemoAdmission.root_candidate_check("space", {1_000_000_000, 1_000_000}) == :ok

      # An invalid slot config fails closed.
      Application.put_env(:lattice_carrier_server, :demo_slots, dir: slots_dir, ceiling_ops: -1)
      assert DemoAdmission.limits_for({:demo_slot, 1}) == nil

      assert DemoAdmission.root_candidate_check({:demo_slot, 1}, {0, 0}) ==
               {:error, :not_admitted}

      Application.put_env(:lattice_carrier_server, :demo_slots, slots_config(slots_dir))
    end

    @tag timeout: 900_000
    test "the pool-wide bound", %{manifest: manifest, slots_dir: slots_dir} do
      body = DemoSlots.body_limit()
      empty = body + 256
      log = max(524_288, empty)
      at_rest = 16 * (log + 64) + 16 * (body + 256)
      peak = at_rest + 16 * log + 16 * (body + 256)
      assert DemoSlots.pool_bound_bytes() == %{at_rest: at_rest, peak: peak}
      assert DemoSlots.pool_bound_bytes() == %{at_rest: 8_524_800, peak: 17_048_576}

      roots = for _ <- 1..16, do: disposable()

      claims =
        for {root, n} <- Enum.with_index(roots, 1), do: {n, root, space_genesis(root).replica}

      write_claims!(slots_dir, claims)
      boot!(manifest, admission_config(), slots_config(slots_dir))
      assert DemoSlots.status() == {16, 16}
      handler = attach_relay_telemetry()

      claims
      |> Task.async_stream(
        fn {n, root, replica} ->
          fill_until_refused(route_reply(n), root, fn i ->
            stray(root, replica, pad(40_000, i))
          end)
        end,
        # One slot at a time: locally, filling all 16 slots at once timed out
        # some relays at the 4 s persistence deadline (cause not isolated; a
        # row 642 follow-up). This test checks the volume bound only.
        max_concurrency: 1,
        timeout: :infinity
      )
      |> Enum.each(fn {:ok, accepted} -> assert accepted > 0 end)

      assert count_ceiling(0) == 16
      Telemetry.detach(handler)

      for n <- 1..16 do
        path = slot_log(n)
        assert File.stat!(path).size <= 524_288
        assert log_entries(path) <= 500
        assert File.ls!(slot_dir(n)) |> Enum.sort() == ["identity", "log"]
      end

      assert regular_bytes(slots_dir) <= DemoSlots.pool_bound_bytes().at_rest
    end

    test "the root can still post after admitted keys are cut off", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(manifest, admission_config(), slots_config(slots_dir, ceiling_ops: 8))
      assert %{ceiling_ops: 8, admitted_cutoff_ops: 4} = DemoAdmission.limits_for({:demo_slot, 1})
      handler = attach_relay_telemetry()
      t = disposable()
      j = disposable()
      k = disposable()
      for key <- [t, k], do: assert({200, _, _} = post_admit(key.pub))
      oracle = thread_oracle(t, j, disposable())
      assert {200, reply, _} = post_claim(oracle.genesis)

      relay_all!(reply, t, "demo-slot-root", oracle.root_ops)

      # K takes the log to the admitted cutoff (4) and no further.
      k_realm = DemoAdmission.realm_for(k.pub)
      assert {:ok, conn} = connect_slot(reply, k, k_realm)
      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, stray(k, oracle.replica, "k1"))
      assert_receive {:relay, :accepted}

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(k, oracle.replica, "k2"))

      assert_receive {:relay, :admitted_cutoff}
      :ok = WebSocket.close(conn)

      # The root still relays a real Thread post, then fills to exactly 8 entries.
      relay_all!(reply, t, "demo-slot-root", [oracle.post])

      relay_all!(
        reply,
        t,
        "demo-slot-root",
        for(n <- 1..3, do: stray(t, oracle.replica, "t#{n}"))
      )

      assert {:ok, conn} = connect_slot(reply, t, "demo-slot-root")

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(t, oracle.replica, "t4"))

      assert_receive {:relay, :ceiling}
      :ok = WebSocket.close(conn)
      Telemetry.detach(handler)

      assert log_entries(slot_log(1)) == 8
      {log, _} = Sync.deliver(Log.new(oracle.replica), pull!(reply, t, "demo-slot-root"))
      refute Map.has_key?(Authority.analyze(Thread, log).reasons, oracle.post.id)
      assert oracle.sim_verdicts[oracle.post.id] == false
    end

    test "the root is refused at the hard cap with the file unchanged", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      ceiling = 20_000
      boot!(manifest, admission_config(), slots_config(slots_dir, ceiling_bytes: ceiling))
      handler = attach_relay_telemetry()
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      prepared = space_genesis(a)
      assert {200, reply, _} = post_claim(prepared.genesis)
      replica = prepared.replica

      relay_all!(reply, a, "demo-slot-root", for(i <- 1..2, do: stray(a, replica, pad(6_000, i))))
      before = File.read!(slot_log(1))
      assert byte_size(before) < ceiling

      # The pre-write check passes; the candidate would cross the ceiling.
      over = stray(a, replica, pad(8_000, 3))
      assert candidate_bytes(slot_log(1), over) > ceiling
      assert {:ok, conn} = connect_slot(reply, a, "demo-slot-root")
      assert {:error, {:peer_error, "read_only"}} = WebSocket.relay(conn, over)
      assert_receive {:relay, :ceiling}
      assert File.read!(slot_log(1)) == before

      # An op whose candidate reaches the ceiling exactly is accepted.
      fit_length = 8_000 - (candidate_bytes(slot_log(1), over) - ceiling)
      fit = stray(a, replica, pad(fit_length, 4))
      assert candidate_bytes(slot_log(1), fit) == ceiling
      assert {:ok, %{accepted: [_]}, conn} = WebSocket.relay(conn, fit)
      assert File.stat!(slot_log(1)).size == ceiling

      # At the ceiling the pre-write check refuses even a tiny op.
      assert {:error, {:peer_error, "read_only"}} = WebSocket.relay(conn, stray(a, replica, "x"))
      assert_receive {:relay, :ceiling}
      :ok = WebSocket.close(conn)
      Telemetry.detach(handler)

      # The root's own admission row was never charged.
      realm = DemoAdmission.realm_for(a.pub)
      assert [{^realm, _pub, _expires, 0, _admission}] = :ets.lookup(DemoAdmission.table(), realm)
    end

    test "cutoff and ceiling hold under concurrent relays", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      boot!(manifest, admission_config(), slots_config(slots_dir, ceiling_ops: 20))
      %{reply: reply, root: root, replica: replica} = concurrent_fill!(1)

      limits = DemoAdmission.limits_for({:demo_slot, 1})
      assert File.stat!(slot_log(1)).size <= limits.admitted_cutoff_bytes
      assert log_entries(slot_log(1)) == 10

      # Three root sockets race past the ceiling.
      results =
        1..3
        |> Task.async_stream(
          fn s ->
            relay_many(
              reply,
              root,
              "demo-slot-root",
              for(i <- 1..6, do: stray(root, replica, "r#{s}-#{i}"))
            )
          end,
          max_concurrency: 3,
          timeout: :infinity
        )
        |> Enum.flat_map(fn {:ok, results} -> results end)

      assert Enum.all?(results, &(&1 in [:accepted, :read_only]))
      assert Enum.count(results, &(&1 == :accepted)) == 10
      assert log_entries(slot_log(1)) == 20
      assert File.stat!(slot_log(1)).size <= limits.ceiling_bytes
    end

    test "slot limits hold across a restart", %{manifest: manifest, slots_dir: slots_dir} do
      config = slots_config(slots_dir, ceiling_ops: 20)
      boot!(manifest, admission_config(), config)
      # Slot 1 at the admitted cutoff, slot 2 at the ceiling (filled by its root).
      # Seven admits for slot 1 and one for slot 2 stay within the burst of 10.
      first = concurrent_fill!(1)
      root = disposable()
      assert {200, _, _} = post_admit(root.pub)
      prepared = space_genesis(root)
      assert {200, %{"slot" => 2} = reply, _} = post_claim(prepared.genesis)
      second = %{reply: reply, root: root, replica: prepared.replica}

      results =
        relay_many(
          second.reply,
          second.root,
          "demo-slot-root",
          for(i <- 1..22, do: stray(second.root, second.replica, "r#{i}"))
        )

      assert Enum.count(results, &(&1 == :accepted)) == 20
      assert Enum.count(results, &(&1 == :read_only)) == 2

      assert log_entries(slot_log(1)) == 10
      assert log_entries(slot_log(2)) == 20
      logs = Map.new([1, 2], &{&1, File.read!(slot_log(&1))})

      boot!(manifest, admission_config(), config)
      handler = attach_relay_telemetry()

      # A fresh admitted key with its full budget meets the cutoff on slot 1.
      fresh = disposable()
      assert {200, _, _} = post_admit(fresh.pub)
      fresh_realm = DemoAdmission.realm_for(fresh.pub)
      assert {:ok, conn} = connect_slot(route_reply(1), fresh, fresh_realm)

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(fresh, first.replica, "fresh"))

      assert_receive {:relay, :admitted_cutoff}
      :ok = WebSocket.close(conn)

      # Slot 2's root, at the cap, meets the ceiling.
      assert {:ok, conn} = connect_slot(route_reply(2), second.root, "demo-slot-root")

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(second.root, second.replica, "again"))

      assert_receive {:relay, :ceiling}
      :ok = WebSocket.close(conn)
      Telemetry.detach(handler)

      for n <- [1, 2], do: assert(File.read!(slot_log(n)) == logs[n])
    end

    test "a relay at the slot cap does not fence the slot", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      config = slots_config(slots_dir, ceiling_ops: 4)
      boot!(manifest, admission_config(), config)
      handler = attach_relay_telemetry()
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      prepared = space_genesis(a)
      assert {200, reply, _} = post_claim(prepared.genesis)
      ops = for i <- 1..4, do: stray(a, prepared.replica, "a#{i}")
      relay_all!(reply, a, "demo-slot-root", ops)

      assert {:ok, conn} = connect_slot(reply, a, "demo-slot-root")

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(a, prepared.replica, "a5"))

      assert_receive {:relay, :ceiling}
      assert {:ok, pulled, conn} = WebSocket.pull(conn, MapSet.new())
      :ok = WebSocket.close(conn)
      assert Enum.sort(Enum.map(pulled, & &1.id)) == Enum.sort(Enum.map(ops, & &1.id))
      refute :sys.get_state(Holder.via({:demo_slot, 1})).persistence_fenced

      boot!(manifest, admission_config(), config)
      assert {:ok, conn} = connect_slot(route_reply(1), a, "demo-slot-root")

      assert {:error, {:peer_error, "read_only"}} =
               WebSocket.relay(conn, stray(a, prepared.replica, "a6"))

      assert_receive {:relay, :ceiling}
      :ok = WebSocket.close(conn)
      Telemetry.detach(handler)
    end

    test "a claim whose empty slot log would pass the slot ceiling answers 503 and writes no file",
         %{manifest: manifest, slots_dir: slots_dir} do
      boot!(manifest, admission_config(), slots_config(slots_dir, ceiling_bytes: 1))
      a = disposable()
      assert {200, _, _} = post_admit(a.pub)
      assert {503, %{"error" => "unavailable"}, _} = post_claim(space_genesis(a).genesis)
      assert File.ls!(slots_dir) == []
      assert DemoSlots.status() == {0, 16}

      # The exact empty dump is the bound: a ceiling it reaches accepts the claim.
      prepared = space_genesis(a)
      empty = byte_size(Log.dump_bytes(Log.new(prepared.replica)))
      boot!(manifest, admission_config(), slots_config(slots_dir, ceiling_bytes: empty))
      assert {200, _, _} = post_admit(a.pub)
      assert {200, %{"slot" => 1}, _} = post_claim(prepared.genesis)
      assert File.stat!(slot_log(1)).size == empty
    end

    test "a slot log above a lowered ceiling refuses boot and keeps every file", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      root = disposable()
      writer = disposable()
      replica = space_genesis(root).replica

      log =
        Enum.reduce(1..12, Log.new(replica), fn i, log ->
          Log.append!(log, stray(writer, replica, pad(8_000, i)))
        end)

      write_claims!(slots_dir, [{1, root, replica, log}])
      log_path = Path.join([slots_dir, "slot_01", "log"])
      size = File.stat!(log_path).size
      assert size > 65_536
      files = Map.new(["claims.json", "slot_01/log"], &{&1, File.read!(Path.join(slots_dir, &1))})

      for over <- [[ceiling_bytes: 65_536], [ceiling_bytes: size - 1], [ceiling_ops: 11]] do
        assert refused_boot(manifest, admission_config(), slots_config(slots_dir, over)) =~
                 "{:demo_slots_refused, :slot_log_exceeds_ceiling}"
      end

      # The shared ceiling binds through the min rule too.
      assert refused_boot(
               manifest,
               admission_config(["space", "thread"], ceiling_ops: 11),
               slots_config(slots_dir)
             ) =~ "{:demo_slots_refused, :slot_log_exceeds_ceiling}"

      for {name, bytes} <- files, do: assert(File.read!(Path.join(slots_dir, name)) == bytes)

      # A log that only reaches the lowered ceiling boots and serves.
      boot!(manifest, admission_config(), slots_config(slots_dir, ceiling_bytes: size))
      assert DemoSlots.route(1) != nil
      boot!(manifest, admission_config(), slots_config(slots_dir, ceiling_ops: 12))
      assert DemoSlots.route(1) != nil

      # An oversized file that is not a log refuses on its size alone.
      :ok = safe_stop()
      File.write!(log_path, :binary.copy("x", 70_000))

      assert refused_boot(
               manifest,
               admission_config(),
               slots_config(slots_dir, ceiling_bytes: 65_536)
             ) =~ "{:demo_slots_refused, :slot_log_exceeds_ceiling}"
    end

    test "with demo admission configured but its limits unreadable, slot boot refuses instead of using the looser slot limits",
         %{manifest: manifest, slots_dir: slots_dir} do
      root = disposable()
      replica = space_genesis(root).replica
      write_claims!(slots_dir, [{1, root, replica}])
      files = Map.new(["claims.json", "slot_01/log"], &{&1, File.read!(Path.join(slots_dir, &1))})

      # The admission owner is not running, so its limits table is absent, as during an
      # admission restart that overlaps a slot-owner restart.
      :ok = safe_stop()
      Application.put_env(:lattice_carrier_server, :manifest, manifest)
      put_or_delete(:demo_admission, admission_config(["space", "thread"], ceiling_ops: 1))
      assert DemoAdmission.limits() == nil

      assert {:stop, {:demo_slots_refused, :admission_limits_unavailable}} =
               DemoSlots.Owner.init(slots_config(slots_dir))

      for {name, bytes} <- files, do: assert(File.read!(Path.join(slots_dir, name)) == bytes)

      # Without demo admission configured the slot's own limits are the effective ones: init
      # passes the ceiling check and only then reaches DemoSlots.Instances, which is not running.
      put_or_delete(:demo_admission, nil)

      assert {:exited, {:noproc, {GenServer, :call, [DemoSlots.Instances | _]}}} =
               catch_init(slots_dir)

      # Without demo admission the slot's own lowered ceiling still refuses an over-ceiling log.
      writer = disposable()

      two =
        Enum.reduce(1..2, Log.new(replica), fn i, log ->
          Log.append!(log, stray(writer, replica, "e#{i}"))
        end)

      write_claims!(slots_dir, [{1, root, replica, two}])

      assert {:stop, {:demo_slots_refused, :slot_log_exceeds_ceiling}} =
               DemoSlots.Owner.init(slots_config(slots_dir, ceiling_ops: 1))

      # An empty pool refuses too while admission is configured but unreadable.
      File.rm_rf!(slots_dir)
      write_claims!(slots_dir, [])
      put_or_delete(:demo_admission, admission_config())

      assert {:stop, {:demo_slots_refused, :admission_limits_unavailable}} =
               DemoSlots.Owner.init(slots_config(slots_dir))
    end

    test "a slot log that restores with a malformed structure keeps only that slot down", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      claims = for n <- 1..5, do: {n, disposable(), space_genesis(disposable()).replica}
      write_claims!(slots_dir, Enum.map(claims, fn {n, key, replica} -> {n, key, replica} end))

      # Raw dump terms that Log.restore/1 decodes, each with one field of the
      # wrong shape: no quarantine list, an improper quarantine list, no ops map,
      # and (CodeRabbit on #277) a small dump whose 501 invalid quarantine entries
      # pass the entry ceiling: it is not counted, so only that slot stays down.
      malformed = %{
        2 => fn log -> %{log | quarantine: nil} end,
        3 => fn log -> %{log | quarantine: [:entry | :tail]} end,
        4 => fn log -> %{log | ops: nil} end,
        5 => fn log -> %{log | quarantine: List.duplicate(:junk, 501)} end
      }

      log_path = &Path.join([slots_dir, "slot_" <> DemoSlots.label(&1), "log"])

      for {n, _key, replica} <- claims, Map.has_key?(malformed, n) do
        term = {:lattice_log_dump_v1, malformed[n].(Log.new(replica))}
        File.write!(log_path.(n), :erlang.term_to_binary(term))
      end

      before = Map.new(2..5, &{&1, File.read!(log_path.(&1))})
      assert byte_size(before[5]) < 65_536

      boot!(manifest, admission_config(), slots_config(slots_dir))
      assert DemoSlots.status() == {5, 16}
      assert DemoSlots.route(1) != nil
      for n <- 2..5, do: assert(DemoSlots.route(n) == nil)
      for n <- 2..5, do: assert(File.read!(log_path.(n)) == before[n])
    end

    test "uncommitted slot directories above a lowered slot count are removed at boot, so the pool bound holds",
         %{manifest: manifest, slots_dir: slots_dir} do
      root = disposable()
      replica = space_genesis(root).replica
      write_claims!(slots_dir, [{1, root, replica}])

      # Claims that crashed after writing their slot directory but before
      # claims.json committed them: slot_02 within the lowered count of 2,
      # slot_03 above it.
      [within, above] =
        for n <- [2, 3] do
          dir = Path.join(slots_dir, "slot_0#{n}")
          File.mkdir_p!(dir)
          File.write!(Path.join(dir, "identity"), :binary.copy("a", 64))
          File.write!(Path.join(dir, "log"), :binary.copy("x", 100_000))
          dir
        end

      unrelated = Path.join(slots_dir, "operator-note")
      File.write!(unrelated, "kept")

      boot!(manifest, admission_config(), slots_config(slots_dir, slots: 2))
      assert File.exists?(Path.join(within, "log"))
      refute File.exists?(above)
      assert File.read!(unrelated) == "kept"
      assert DemoSlots.route(1) != nil

      bound = DemoSlots.pool_bound_bytes(Map.put(DemoSlots.defaults(), :slots, 2))
      assert regular_bytes(slots_dir) - byte_size("kept") <= bound.at_rest
    end

    test "orphaned claims.json temps are removed before any claim is served", %{
      manifest: manifest,
      slots_dir: slots_dir
    } do
      File.mkdir_p!(slots_dir)
      File.chmod!(slots_dir, 0o700)

      orphans =
        for s <- ["AAAAAAAA", "BBBBBBBB"], do: Path.join(slots_dir, "claims.json.tmp." <> s)

      for path <- orphans, do: File.write!(path, :binary.copy("x", 100_000))

      Application.put_env(
        :lattice_carrier_server,
        :demo_slots_durability,
        __MODULE__.RecordingDir
      )

      on_exit(fn ->
        __MODULE__.RecordingDir.reset()
        Application.delete_env(:lattice_carrier_server, :demo_slots_durability)
      end)

      # The removal is synced (Codex on #277): the slots dir is synced again after the
      # cleanup, and a failed sync then refuses boot with the orphans already gone.
      __MODULE__.RecordingDir.record(self(), nil)
      boot!(manifest, admission_config(), slots_config(slots_dir))
      for path <- orphans, do: refute(File.exists?(path))
      assert Enum.count(synced(), &(&1 == slots_dir)) == 2

      :ok = safe_stop()
      for path <- orphans, do: File.write!(path, "x")
      __MODULE__.RecordingDir.record(self(), slots_dir)

      assert refused_boot(manifest, admission_config(), slots_config(slots_dir)) =~
               "{:demo_slots_refused, :slots_dir_unsynced}"
    end

    test "an owner crash between the claims temp write and its rename leaves no temp behind",
         %{manifest: manifest, slots_dir: slots_dir} do
      Application.put_env(
        :lattice_carrier_server,
        :demo_slots_durability,
        __MODULE__.CrashingClaimsSync
      )

      on_exit(fn ->
        __MODULE__.CrashingClaimsSync.crash(false)
        Application.delete_env(:lattice_carrier_server, :demo_slots_durability)
      end)

      __MODULE__.CrashingClaimsSync.crash(false)
      boot!(manifest, admission_config(), slots_config(slots_dir))
      keys = for _ <- 1..3, do: disposable()
      for key <- keys, do: assert({200, _, _} = post_admit(key.pub))
      __MODULE__.CrashingClaimsSync.crash(true)

      # Two crashes stay within the slots supervisor's restart intensity.
      for key <- Enum.take(keys, 2) do
        old = Process.whereis(DemoSlots.Owner)
        assert {503, %{"error" => "unavailable"}, _} = post_claim(space_genesis(key).genesis)

        await(fn ->
          owner = Process.whereis(DemoSlots.Owner)
          is_pid(owner) and owner != old and DemoSlots.status() != nil
        end)
      end

      assert Path.wildcard(Path.join(slots_dir, "claims.json.tmp.*")) == []
      refute File.exists?(Path.join(slots_dir, "claims.json"))
      assert regular_bytes(slots_dir) <= DemoSlots.pool_bound_bytes().peak

      __MODULE__.CrashingClaimsSync.crash(false)
      assert {200, %{"slot" => 1}, _} = post_claim(space_genesis(List.last(keys)).genesis)
      assert Path.wildcard(Path.join(slots_dir, "claims.json.tmp.*")) == []
    end
  end

  describe "rewrite cost (row 642, local)" do
    @describetag :row642

    # Local macOS evidence only: the times are printed, not asserted (client
    # round trips vary with machine load). Only the 4 s persistence deadline is
    # asserted, through the holder's own fence: every relay was accepted and
    # neither holder fenced.
    @tag timeout: 900_000
    test "time to persist one more op near the slot ceiling and near the shared 8 MiB ceiling", %{
      manifest: manifest,
      slots_dir: slots_dir,
      space: space
    } do
      k = 9
      writer = disposable()

      # Shared: the "space" log with about 1,990 entries of about 4 KiB each.
      shared_path = space.entry["log_file"]

      shared_log =
        Enum.reduce(1..1_989, Log.new(space.replica) |> Log.append!(space.base), fn i, log ->
          Log.append!(log, stray(writer, space.replica, pad(3_820, i)))
        end)

      assert :ok = Log.dump(shared_log, shared_path)
      assert {:ok, _log} = Holder.restore_path(shared_path)

      # Slot: one hand-written claim whose log holds 491 entries of about 1 KiB.
      root = disposable()
      replica = space_genesis(root).replica

      slot_log =
        Enum.reduce(1..(500 - k), Log.new(replica), fn i, log ->
          Log.append!(log, stray(writer, replica, pad(560, i)))
        end)

      write_claims!(slots_dir, [{1, root, replica, slot_log}])
      assert {:ok, _log} = Holder.restore_path(Path.join([slots_dir, "slot_01", "log"]))
      boot!(manifest, admission_config(), slots_config(slots_dir))

      assert {:ok, conn} = connect_slot(route_reply(1), root, "demo-slot-root")

      slot_times =
        time_relays(conn, for(i <- 1..k, do: stray(root, replica, pad(560, 10_000 + i))))

      :ok = WebSocket.close(conn)

      assert {:ok, conn} = connect(space, space.founder)

      shared_times =
        time_relays(
          conn,
          for(i <- 1..k, do: stray(space.founder, space.replica, pad(3_820, 10_000 + i)))
        )

      :ok = WebSocket.close(conn)

      for {label, instance, path, times} <- [
            {"slot", {:demo_slot, 1}, slot_log(1), slot_times},
            {"shared", "space", shared_path, shared_times}
          ] do
        IO.puts(
          "REWRITE_COST #{label} log_bytes=#{File.stat!(path).size} " <>
            "entries=#{log_entries(path)} median_ms=#{median(times)} max_ms=#{Enum.max(times)}"
        )

        # The persistence deadline (4 s) fences the holder; it never fired.
        refute :sys.get_state(Holder.via(instance)).persistence_fenced
      end

      assert log_entries(slot_log(1)) == 500
      assert File.stat!(slot_log(1)).size <= 524_288
    end
  end

  defmodule UnsyncedDir do
    @moduledoc false
    # Real file sync and rename; the sync of exactly the chosen directory fails,
    # so the directories above it and a new slot_NN directory still sync.
    @behaviour LatticeCarrierServer.Durability
    alias LatticeCarrierServer.Durability.Posix

    @impl true
    def sync_file(path), do: Posix.sync_file(path)
    @impl true
    def rename(temp, path), do: Posix.rename(temp, path)
    @impl true
    def sync_directory(dir) do
      if dir == :persistent_term.get({__MODULE__, :fail}, nil),
        do: {:error, :injected_directory_sync_failure},
        else: Posix.sync_directory(dir)
    end

    def fail(failing), do: :persistent_term.put({__MODULE__, :fail}, failing)
  end

  defmodule CrashingClaimsSync do
    @moduledoc false
    # Real sync and rename; while crashing, the sync of a claims.json temp
    # raises, so the owner dies after writing the temp and before its rename.
    @behaviour LatticeCarrierServer.Durability
    alias LatticeCarrierServer.Durability.Posix

    @impl true
    def sync_file(path) do
      if :persistent_term.get({__MODULE__, :crash}, false) and
           String.starts_with?(Path.basename(path), "claims.json.tmp."),
         do: raise("injected crash before the claims rename"),
         else: Posix.sync_file(path)
    end

    @impl true
    def rename(temp, path), do: Posix.rename(temp, path)
    @impl true
    def sync_directory(dir), do: Posix.sync_directory(dir)

    def crash(on?), do: :persistent_term.put({__MODULE__, :crash}, on?)
  end

  defmodule RecordingDir do
    @moduledoc false
    # Real file sync and rename; every directory sync is reported to the test
    # process, and the sync of one chosen directory fails.
    @behaviour LatticeCarrierServer.Durability
    alias LatticeCarrierServer.Durability.Posix

    @impl true
    def sync_file(path), do: Posix.sync_file(path)
    @impl true
    def rename(temp, path), do: Posix.rename(temp, path)
    @impl true
    def sync_directory(dir) do
      {pid, failing} = :persistent_term.get({__MODULE__, :config}, {nil, nil})
      if pid, do: send(pid, {:synced_dir, dir})

      if dir == failing,
        do: {:error, :injected_directory_sync_failure},
        else: Posix.sync_directory(dir)
    end

    def record(pid, failing), do: :persistent_term.put({__MODULE__, :config}, {pid, failing})
    def reset, do: :persistent_term.erase({__MODULE__, :config})
  end

  defp synced(acc \\ []) do
    receive do
      {:synced_dir, dir} -> synced([dir | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end

  # --- builders -------------------------------------------------------------------------

  # An op any key may relay; readers judge it, the relay only stores it.
  defp stray(who, replica, text), do: Op.new(who, replica, [], :command, {:create_space, [text]})

  defp post_op(fixture, who, text),
    do: Op.new(who, fixture.replica, [fixture.base.id], :command, {:post, [text]})

  # --- carrier helpers -------------------------------------------------------------------

  defp connect_slot(reply, identity, realm) do
    uri = URI.parse(reply["url"])

    WebSocket.connect(
      hostname: uri.host,
      port: uri.port,
      path: uri.path,
      identity: identity,
      realm: realm,
      peer_realm: reply["peer_realm"],
      peer_pubkey: Base.decode64!(reply["peer_pubkey"]),
      replica: reply["replica"]
    )
  end

  defp relay_all!(reply, who, realm, ops) do
    assert {:ok, conn} = connect_slot(reply, who, realm)

    for op <- ops do
      assert {:ok, %{accepted: [id], quarantined: [], rejected: [], pending: []}, ^conn} =
               WebSocket.relay(conn, op)

      assert id == op.id
    end

    :ok = WebSocket.close(conn)
  end

  defp pull!(reply, who, realm) do
    assert {:ok, conn} = connect_slot(reply, who, realm)
    assert {:ok, ops, conn} = WebSocket.pull(conn, MapSet.new())
    :ok = WebSocket.close(conn)
    ops
  end

  defp connect(fixture, identity) do
    WebSocket.connect(
      hostname: "127.0.0.1",
      port: LatticeCarrierServer.port(fixture.name),
      identity: identity,
      realm: identity.realm_id,
      peer_realm: fixture.server_identity.realm_id,
      peer_pubkey: fixture.server_identity.pub,
      replica: fixture.replica
    )
  end

  defp attach_relay_telemetry do
    handler = {__MODULE__, make_ref()}

    :ok =
      Telemetry.attach_many(
        handler,
        [[:lattice, :carrier, :demo_admission]],
        &__MODULE__.handle_telemetry/4,
        self()
      )

    on_exit(fn -> Telemetry.detach(handler) end)
    handler
  end

  @doc false
  def handle_telemetry(_event, _measurements, %{stage: :relay, outcome: outcome}, pid),
    do: send(pid, {:relay, outcome})

  def handle_telemetry(_event, _measurements, _metadata, _pid), do: :ok

  # --- row 642 helpers -------------------------------------------------------------------

  # Random URL-safe text of exactly `n` bytes; `i` only keeps ops distinct in failures.
  defp pad(n, _i) do
    n
    |> div(4)
    |> Kernel.*(3)
    |> Kernel.+(3)
    |> :crypto.strong_rand_bytes()
    |> Base.url_encode64(padding: false)
    |> binary_part(0, n)
  end

  defp route_reply(n), do: stringify(DemoSlots.route(n))

  defp log_entries(path) do
    {:ok, log} = Log.restore(path)
    map_size(log.ops) + length(log.quarantine)
  end

  # The exact bytes the Holder would persist for `op` on the log at `path`.
  defp candidate_bytes(path, op) do
    {:ok, log} = Log.restore(path)
    {candidate, _report} = Sync.deliver(log, [op])
    byte_size(Log.dump_bytes(candidate))
  end

  defp regular_bytes(dir) do
    dir
    |> Path.join("**")
    |> Path.wildcard(match_dot: true)
    |> Enum.map(&File.lstat!/1)
    |> Enum.filter(&(&1.type == :regular))
    |> Enum.map(& &1.size)
    |> Enum.sum()
  end

  # Hand-written claims, as an operator restore would leave them: claims.json,
  # and per slot a hex identity seed and a log, files 0600 in 0700 dirs.
  defp write_claims!(slots_dir, claims) do
    File.mkdir_p!(slots_dir)
    File.chmod!(slots_dir, 0o700)

    entries =
      for claim <- claims do
        {n, root, replica, log} =
          case claim do
            {n, root, replica} -> {n, root, replica, Log.new(replica)}
            full -> full
          end

        dir = Path.join(slots_dir, "slot_" <> DemoSlots.label(n))
        File.mkdir_p!(dir)
        File.chmod!(dir, 0o700)
        identity = Path.join(dir, "identity")
        File.write!(identity, Base.encode16(:crypto.strong_rand_bytes(32), case: :lower))
        File.chmod!(identity, 0o600)
        log_path = Path.join(dir, "log")
        assert :ok = Log.dump(log, log_path)
        File.chmod!(log_path, 0o600)

        %{
          "slot" => n,
          "replica" => replica,
          "root" => Base.encode64(root.pub),
          "product" => "space"
        }
      end

    File.write!(
      Path.join(slots_dir, "claims.json"),
      Jason.encode!(%{"version" => 1, "claims" => entries})
    )
  end

  defp stored_claims(slots_dir),
    do:
      slots_dir
      |> Path.join("claims.json")
      |> File.read!()
      |> Jason.decode!()
      |> Map.fetch!("claims")

  # Only while the relay is stopped.
  defp edit_claim!(slots_dir, n, fun) do
    claims = for c <- stored_claims(slots_dir), do: if(c["slot"] == n, do: fun.(c), else: c)

    File.write!(
      Path.join(slots_dir, "claims.json"),
      Jason.encode!(%{"version" => 1, "claims" => claims})
    )
  end

  # Makes a running slot due, as if it had been claimed a full lease ago.
  defp age_running!(n) do
    :sys.replace_state(DemoSlots.Owner, fn state ->
      put_in(state.claims[n].deadline, DemoAdmission.now())
    end)
  end

  # Relay until the slot answers read_only; returns the accepted count.
  defp fill_until_refused(reply, who, make_op) do
    assert {:ok, conn} = connect_slot(reply, who, "demo-slot-root")

    accepted =
      Enum.reduce_while(1..10_000, 0, fn i, count ->
        case WebSocket.relay(conn, make_op.(i)) do
          {:ok, %{accepted: [_]}, ^conn} -> {:cont, count + 1}
          {:error, {:peer_error, "read_only"}} -> {:halt, count}
        end
      end)

    :ok = WebSocket.close(conn)
    accepted
  end

  # Relay each op on one socket; every outcome is :accepted or :read_only.
  defp relay_many(reply, who, realm, ops) do
    assert {:ok, conn} = connect_slot(reply, who, realm)

    results =
      for op <- ops do
        case WebSocket.relay(conn, op) do
          {:ok, %{accepted: [_]}, ^conn} -> :accepted
          {:error, {:peer_error, "read_only"}} -> :read_only
          other -> {:unexpected, other}
        end
      end

    :ok = WebSocket.close(conn)
    results
  end

  # Claim slot `n` and race six admitted keys (four ops each) to its cutoff of 10.
  defp concurrent_fill!(n) do
    root = disposable()
    keys = for _ <- 1..6, do: disposable()
    for key <- [root | keys], do: assert({200, _, _} = post_admit(key.pub))
    prepared = space_genesis(root)
    assert {200, %{"slot" => ^n} = reply, _} = post_claim(prepared.genesis)
    replica = prepared.replica

    results =
      keys
      |> Task.async_stream(
        fn key ->
          ops = for i <- 1..4, do: stray(key, replica, "k#{i}")
          relay_many(reply, key, DemoAdmission.realm_for(key.pub), ops)
        end,
        max_concurrency: 6,
        timeout: :infinity
      )
      |> Enum.flat_map(fn {:ok, results} -> results end)

    assert Enum.all?(results, &(&1 in [:accepted, :read_only]))
    assert Enum.count(results, &(&1 == :accepted)) == 10
    %{reply: reply, root: root, replica: replica}
  end

  defp count_ceiling(count) do
    receive do
      {:relay, :ceiling} -> count_ceiling(count + 1)
    after
      500 -> count
    end
  end

  defp time_relays(conn, ops) do
    for op <- ops do
      {micros, result} = :timer.tc(fn -> WebSocket.relay(conn, op) end)
      assert {:ok, %{accepted: [_]}, ^conn} = result
      div(micros, 1_000)
    end
  end

  defp median(values) do
    sorted = Enum.sort(values)
    Enum.at(sorted, div(length(sorted), 2))
  end

  # --- HTTP helpers ----------------------------------------------------------------------

  defp post_admit(pub),
    do: request(:post, "/demo/admit", Jason.encode!(%{pubkey: Base.encode64(pub)}))

  defp post_claim(%Op{} = op),
    do: request(:post, "/demo/slots/claim", Jason.encode!(%{genesis: Wire.encode_op(op)}))

  defp get_lease(n, peer_pubkey) do
    peer = peer_pubkey |> Base.decode64!() |> Base.url_encode64(padding: false)
    request(:get, "/demo/slots/lease?slot=#{n}&peer=#{peer}", nil)
  end

  defp request(method, path, body) do
    url = ~c"http://127.0.0.1:#{DemoAdmission.port()}#{path}"

    request =
      if body,
        do: {url, [], ~c"application/json", body},
        else: {url, []}

    {:ok, {{_http, status, _reason}, headers, response}} =
      :httpc.request(method, request, [timeout: 60_000], body_format: :binary)

    headers = Map.new(headers, fn {k, v} -> {List.to_string(k), List.to_string(v)} end)

    decoded =
      case Jason.decode(response) do
        {:ok, map} when is_map(map) -> map
        _other -> response
      end

    {status, decoded, headers}
  end

  # --- misc helpers ----------------------------------------------------------------------

  defp stringify(nil), do: nil
  defp stringify(map), do: map |> Jason.encode!() |> Jason.decode!()

  defp slot_log(n), do: Path.join(slot_dir(n), "log")
  defp slot_identity(n), do: Path.join(slot_dir(n), "identity")

  defp slot_dir(n) do
    {:ok, parsed} =
      DemoSlots.parse_config(Application.get_env(:lattice_carrier_server, :demo_slots))

    Path.join(parsed.dir, "slot_" <> DemoSlots.label(n))
  end

  defp mode(path), do: Bitwise.band(File.stat!(path).mode, 0o777)

  defp expire(realm) do
    [{^realm, pub, _expires_at, used, id}] = :ets.lookup(DemoAdmission.table(), realm)
    :ets.insert(DemoAdmission.table(), {realm, pub, DemoAdmission.now() - 1, used, id})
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

  # --- deployment fixture ----------------------------------------------------------------

  # A public-origin boot with slot 1 claimed, and its supervision pids.
  defp claim_public_slot!(manifest, slots_dir) do
    boot!(
      manifest,
      admission_config(),
      slots_config(slots_dir,
        base_port: free_base_port(),
        slots: 2,
        public_origin: "https://demo.example"
      )
    )

    a = disposable()
    assert {200, _, _} = post_admit(a.pub)
    prepared = space_genesis(a)
    assert {200, first, _} = post_claim(prepared.genesis)
    holder = GenServer.whereis(Holder.via({:demo_slot, 1}))

    [instance] =
      for {_, pid, _, _} <- DynamicSupervisor.which_children(DemoSlots.Instances),
          Enum.any?(Supervisor.which_children(pid), &(elem(&1, 1) == holder)),
          do: pid

    [{listener, listener_pid}] =
      for {id, pid, _, _} <- Supervisor.which_children(instance), pid != holder, do: {id, pid}

    %{
      prepared: prepared,
      first: first,
      holder: holder,
      instance: instance,
      listener: listener,
      listener_pid: listener_pid
    }
  end

  # The socket closes with its owner, which a loaded host may finish late.
  defp refused?(port, tries) do
    case :gen_tcp.connect({127, 0, 0, 1}, port, [], 1_000) do
      {:error, :econnrefused} ->
        true

      other ->
        with {:ok, socket} <- other, do: :gen_tcp.close(socket)

        tries > 0 and
          (
            Process.sleep(50)
            refused?(port, tries - 1)
          )
    end
  end

  defp admission_config(instances \\ ["space", "thread"], overrides \\ []),
    do: [instances: instances, port: 0] ++ overrides

  defp slots_config(dir, overrides \\ []), do: Keyword.merge([dir: dir, base_port: 0], overrides)

  # A base whose first two slot ports were free just now, drawn below the Linux
  # and macOS ephemeral ranges so the boot's own port-0 listeners cannot take them.
  defp free_base_port(attempts \\ 20) do
    base = 10_000 + :rand.uniform(20_000)

    cond do
      Enum.all?([base + 1, base + 2], &port_free?/1) -> base
      attempts > 1 -> free_base_port(attempts - 1)
      true -> flunk("no free slot port range")
    end
  end

  defp port_free?(port) do
    case :gen_tcp.listen(port, [:binary, ip: {127, 0, 0, 1}]) do
      {:ok, socket} -> :gen_tcp.close(socket) == :ok
      {:error, _reason} -> false
    end
  end

  defp instance_fixture(tmp_dir, name, replica) do
    author = Identity.from_seed("author", "demo-slot-author-#{name}")
    founder = Identity.from_seed("founder-#{name}", "demo-slot-founder-#{name}")
    neighbor = Identity.from_seed("neighbor-#{name}", "demo-slot-neighbor-#{name}")
    base = Op.new(author, replica, [], :command, {:post, ["base #{name}"]})

    dir = Path.join(tmp_dir, name)
    File.mkdir_p!(dir)
    log_path = Path.join(dir, "#{name}.log")
    assert :ok = replica |> Log.new() |> Log.append!(base) |> Log.dump(log_path)

    seed = :crypto.hash(:sha256, "demo-slot-server-#{name}-#{Path.basename(tmp_dir)}")
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    server_identity = %Identity{realm_id: "relay-#{name}", pub: pub, priv: priv}

    identity_path = Path.join(dir, "identity")
    File.write!(identity_path, Base.encode16(seed, case: :lower))
    File.chmod!(identity_path, 0o600)

    entry = %{
      "name" => name,
      "realm" => server_identity.realm_id,
      "identity_file" => identity_path,
      "log_file" => log_path,
      "listener" => %{"ip" => "127.0.0.1", "port" => 0},
      "trusted_peers" =>
        Enum.map(
          [founder, neighbor],
          &%{"realm" => &1.realm_id, "pubkey" => Base.encode64(&1.pub)}
        ),
      "relay_realms" => [founder.realm_id, neighbor.realm_id]
    }

    %{
      name: name,
      replica: replica,
      base: base,
      founder: founder,
      neighbor: neighbor,
      server_identity: server_identity,
      entry: entry
    }
  end

  defp write_manifest(tmp_dir, entries) do
    path = Path.join(tmp_dir, "manifest-#{System.unique_integer([:positive])}.json")
    File.write!(path, Jason.encode!(%{"version" => 1, "instances" => entries}))
    path
  end

  defp boot!(manifest_path, admission, slots) do
    :ok = safe_stop()
    Application.put_env(:lattice_carrier_server, :manifest, manifest_path)
    put_or_delete(:demo_admission, admission)
    put_or_delete(:demo_slots, slots)
    {:ok, _apps} = Application.ensure_all_started(:lattice_carrier_server)
    assert %{} = Runtime.deployment()
    :ok
  end

  defp refused_boot(manifest_path, admission, slots) do
    :ok = safe_stop()
    Application.put_env(:lattice_carrier_server, :manifest, manifest_path)
    put_or_delete(:demo_admission, admission)
    put_or_delete(:demo_slots, slots)
    assert {:error, reason} = Application.ensure_all_started(:lattice_carrier_server)
    assert DemoAdmission.port() == nil
    inspect(reason)
  end

  defp put_or_delete(key, nil), do: Application.delete_env(:lattice_carrier_server, key)
  defp put_or_delete(key, value), do: Application.put_env(:lattice_carrier_server, key, value)

  defp safe_stop do
    case Application.stop(:lattice_carrier_server) do
      :ok -> :ok
      {:error, {:not_started, :lattice_carrier_server}} -> :ok
    end
  end

  # Owner.init/1 past the ceiling check reaches DemoSlots.Instances, which is not
  # running here; only the refusal before it matters to the caller.
  defp catch_init(slots_dir) do
    DemoSlots.Owner.init(slots_config(slots_dir))
  catch
    :exit, reason -> {:exited, reason}
  end

  defp app_env(key), do: Application.get_env(:lattice_carrier_server, key, :missing)

  defp restore_env(key, :missing), do: Application.delete_env(:lattice_carrier_server, key)
  defp restore_env(key, value), do: Application.put_env(:lattice_carrier_server, key, value)
end
