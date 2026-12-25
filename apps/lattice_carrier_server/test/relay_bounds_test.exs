defmodule LatticeCarrierServer.RelayBoundsTest do
  use ExUnit.Case, async: false

  import ExUnit.CaptureLog

  alias Lattice.Carrier.{Session, Telemetry, WebSocket, Wire}
  alias Lattice.Authority.Delegation
  alias Lattice.{Identity, Log, Op}
  alias Lattice.Transport.WebSocket.Client
  alias LatticeCarrierServer.{Holder, RelayBounds}

  @replica "replica:carrier-server:relay-bounds"
  @frame_budget 64_000

  @tag :tmp_dir
  test "a relayed operation never puts a pull page over the frame budget", %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    author = Identity.from_seed("author", "relay-bounds-author-#{suffix}")
    server_identity = Identity.from_seed("town-node", "relay-bounds-server-#{suffix}")
    relay_identity = Identity.from_seed("resident", "relay-bounds-client-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    # The largest size the relay admits, so it is stored and then served.
    limit = RelayBounds.max_op_bytes()
    big = sized_op(relay_identity, [base.id], limit, limit - 8)
    tail = Op.new(relay_identity, @replica, [big.id], :command, {:post, "tail"})
    path = Path.join(tmp_dir, "matter.log")
    instance = {:relay_bounds, suffix}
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

    opts = [
      hostname: "127.0.0.1",
      port: LatticeCarrierServer.port(instance),
      identity: relay_identity,
      realm: relay_identity.realm_id,
      peer_realm: server_identity.realm_id,
      peer_pubkey: server_identity.pub,
      replica: @replica
    ]

    assert {:ok, connection} = WebSocket.connect(opts)

    # Any reply is acceptable here; only the served pages are asserted.
    connection =
      Enum.reduce([big, tail], connection, fn op, connection ->
        case WebSocket.relay(connection, op) do
          {:ok, _report, connection} -> connection
          {:error, _reason} -> reconnect(opts)
        end
      end)

    assert :ok = WebSocket.close(connection)

    holder = Holder.via(instance)
    # At least one relay was stored, so the pages below hold a relayed operation.
    assert length(Holder.op_ids(holder)) >= 2

    sizes =
      holder
      |> drain_pull_pages(nil, [])
      |> Enum.map(&byte_size(Jason.encode!(&1)))

    assert Enum.all?(sizes, &(&1 <= @frame_budget))

    assert {:ok, fresh} = WebSocket.connect(opts)
    assert {:ok, _ops, fresh} = WebSocket.pull(fresh, MapSet.new())
    assert :ok = WebSocket.close(fresh)
  end

  test "the limit is derived from the page budget, the envelope and a full-length cursor" do
    assert RelayBounds.max_op_bytes() == 63_450
    assert RelayBounds.max_served_op_bytes() == 63_713
    assert RelayBounds.emitted_cursor_bytes() == 249
  end

  test "the largest admitted operation and a full-length cursor fill one page exactly" do
    identity = Identity.from_seed("resident", "relay-bounds-exact-#{System.unique_integer()}")
    limit = RelayBounds.max_op_bytes()
    op = exact_op(identity, limit)

    assert encoded_size(op) == limit
    assert :ok = RelayBounds.admit_op(op)

    assert {:ok, frame} = Wire.encode_op_checked(op)
    cursor = %{"pad" => String.duplicate("c", 512 - byte_size(~s({"pad":""})))}
    assert byte_size(Jason.encode!(cursor)) == 512
    reply = %{"type" => "ops", "ops" => [frame], "next_cursor" => cursor}
    assert byte_size(Jason.encode!(reply)) == @frame_budget

    # The encoding grows in 4-byte steps, so exactly limit + 1 is unreachable;
    # this is the first size step above the limit.
    over = sized_op(identity, [], limit + 4, limit + 1)
    assert encoded_size(over) in (limit + 1)..(limit + 4)
    assert {:error, :op_too_large} = RelayBounds.admit_op(over)
  end

  @tag :tmp_dir
  test "an emitted cursor never exceeds the reserved size", %{tmp_dir: tmp_dir} do
    ctx = boot(tmp_dir, "cursor")
    identity = ctx.relay_identity

    ops =
      for n <- 1..3 do
        sized_op(identity, [ctx.base.id], 40_000, 39_000, "page #{n}")
      end

    for op <- ops, do: assert({:ok, _} = Holder.relay(ctx.holder, identity.realm_id, op))

    pages = drain_pull_pages(ctx.holder, nil, [])
    assert length(pages) > 1

    for %{"next_cursor" => cursor} <- pages do
      assert byte_size(Jason.encode!(cursor)) <= RelayBounds.emitted_cursor_bytes()
      assert byte_size(Jason.encode!(cursor)) <= 512
    end
  end

  @tag :tmp_dir
  test "an operation over the limit is refused as malformed and nothing is stored", %{
    tmp_dir: tmp_dir
  } do
    ctx = boot(tmp_dir, "malformed")
    attach_refused()
    before = File.read!(ctx.path)
    big = sized_op(ctx.relay_identity, [ctx.base.id], 63_900, 63_800)
    small = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "small"})

    client = authenticated_client(ctx)
    assert "malformed" = relay_reason(client, big)
    assert File.read!(ctx.path) == before
    assert_receive {:relay_refused, %{reason: :op_too_large, side: :server}}, 1_000

    assert "relay_result" = relay_reason(client, small)
    assert :ok = Client.close(client)
  end

  @tag :tmp_dir
  test "the limit is measured on the server's own encoding", %{tmp_dir: tmp_dir} do
    ctx = boot(tmp_dir, "direct")
    big = sized_op(ctx.relay_identity, [ctx.base.id], 63_900, 63_800)

    assert {:error, :op_too_large} = Holder.relay(ctx.holder, ctx.relay_identity.realm_id, big)
  end

  @tag :tmp_dir
  test "a bad-signature operation over the limit is refused and not quarantined", %{
    tmp_dir: tmp_dir
  } do
    ctx = boot(tmp_dir, "forged")
    big = sized_op(ctx.relay_identity, [ctx.base.id], 63_900, 63_800)
    forged = %{big | sig: :binary.copy(<<0>>, byte_size(big.sig))}
    before = File.read!(ctx.path)

    client = authenticated_client(ctx)
    assert "malformed" = relay_reason(client, forged)
    assert :ok = Client.close(client)
    assert File.read!(ctx.path) == before
    assert {:ok, %Log{quarantine: []}} = Log.restore(ctx.path)
  end

  @tag :tmp_dir
  test "a relay-enabled holder with an unservable stored operation starts, reports it, serves reads and refuses relays",
       %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-stored-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-stored-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    huge = sized_op(identity, [base.id], 63_900, 63_800)
    path = Path.join(tmp_dir, "stored.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.append!(huge) |> Log.dump(path)
    parent = self()
    handler = {__MODULE__, make_ref()}

    assert :ok =
             Telemetry.attach(
               handler,
               [:lattice, :carrier, :stored_op_too_large],
               fn _event, measurements, _meta, parent ->
                 send(parent, {:stored, measurements})
               end,
               parent
             )

    on_exit(fn -> Telemetry.detach(handler) end)

    log =
      capture_log(fn ->
        ctx = boot(tmp_dir, "stored", path: path, identity: identity, base: base)
        send(parent, {:ctx, ctx})
      end)

    assert_receive {:ctx, ctx}
    assert_receive {:stored, %{count: 1}}, 1_000
    assert log =~ inspect(ctx.instance)
    assert log =~ huge.id
    assert :ok = Holder.ready?(ctx.holder)
    assert {:ok, %{"ids" => ids}} = Holder.read_page(ctx.holder, :frontier, [], nil)
    assert huge.id in ids

    attach_refused()
    small = Op.new(identity, @replica, [base.id], :command, {:post, "small"})
    assert {:error, :stored_op_too_large} = Holder.relay(ctx.holder, identity.realm_id, small)
    assert_receive {:relay_refused, %{reason: :stored_op_too_large, side: :server}}, 1_000

    client = authenticated_client(ctx)
    assert "read_only" = relay_reason(client, small)
    assert :ok = Client.close(client)
  end

  @tag :tmp_dir
  test "a stored operation over the admission limit that still fits a page is logged and does not block relays",
       %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-legacy-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-legacy-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    legacy = sized_op(identity, [base.id], 63_650, 63_600)
    assert encoded_size(legacy) > RelayBounds.max_op_bytes()
    assert encoded_size(legacy) <= RelayBounds.max_served_op_bytes()
    path = Path.join(tmp_dir, "legacy.log")

    assert :ok =
             @replica |> Log.new() |> Log.append!(base) |> Log.append!(legacy) |> Log.dump(path)

    parent = self()

    log =
      capture_log([level: :warning], fn ->
        send(parent, {:ctx, boot(tmp_dir, "legacy", path: path, identity: identity, base: base)})
      end)

    assert_receive {:ctx, ctx}
    assert log =~ legacy.id
    small = Op.new(identity, @replica, [base.id], :command, {:post, "small"})
    assert {:ok, %{accepted: [_]}} = Holder.relay(ctx.holder, identity.realm_id, small)
  end

  @tag :tmp_dir
  test "a replay of a stored operation over the admission limit needs no write and is not refused",
       %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-replay-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-replay-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    legacy = sized_op(identity, [base.id], 63_650, 63_600)
    assert encoded_size(legacy) > RelayBounds.max_op_bytes()
    path = Path.join(tmp_dir, "replay.log")

    assert :ok =
             @replica |> Log.new() |> Log.append!(base) |> Log.append!(legacy) |> Log.dump(path)

    parent = self()

    capture_log([level: :warning], fn ->
      send(parent, {:ctx, boot(tmp_dir, "replay", path: path, identity: identity, base: base)})
    end)

    assert_receive {:ctx, ctx}
    before = File.read!(path)
    assert {:ok, %{accepted: []}} = Holder.relay(ctx.holder, identity.realm_id, legacy)
    assert File.read!(path) == before
  end

  @tag :tmp_dir
  test "an operation the server cannot encode for the wire is refused and nothing is stored", %{
    tmp_dir: tmp_dir
  } do
    ctx = boot(tmp_dir, "unencodable")
    attach_refused()
    off_list = off_list_op(ctx.relay_identity, [ctx.base.id])
    before = File.read!(ctx.path)

    assert {:error, :op_unencodable} =
             Holder.relay(ctx.holder, ctx.relay_identity.realm_id, off_list)

    assert_receive {:relay_refused, %{reason: :op_unencodable, side: :server}}, 1_000
    assert File.read!(ctx.path) == before
    assert {:ok, %{"ops" => [_base]}} = Holder.read_page(ctx.holder, :pull, [], nil)
  end

  @tag :tmp_dir
  test "an operation whose encoding raises is refused and the holder keeps serving", %{
    tmp_dir: tmp_dir
  } do
    ctx = boot(tmp_dir, "raising")
    attach_refused()
    signed = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, 1})
    raising = %{signed | body: {:post, -1}}
    assert_raise ArgumentError, fn -> Wire.encode_op_checked(raising) end
    before = File.read!(ctx.path)

    assert {:error, :op_unencodable} =
             Holder.relay(ctx.holder, ctx.relay_identity.realm_id, raising)

    assert_receive {:relay_refused, %{reason: :op_unencodable, side: :server}}, 1_000
    assert File.read!(ctx.path) == before
    assert {:ok, %{"ops" => [_base]}} = Holder.read_page(ctx.holder, :pull, [], nil)
  end

  @tag :tmp_dir
  test "a direct relay of a term no peer would decode is refused and the holder keeps serving",
       %{tmp_dir: tmp_dir} do
    ctx = boot(tmp_dir, "malformed_term")
    realm = ctx.relay_identity.realm_id
    signed = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "shape"})
    before = File.read!(ctx.path)

    for term <- [%{signed | deps: nil}, %{signed | id: 1}, {:post, "not an operation"}] do
      assert {:error, :op_unencodable} = Holder.relay(ctx.holder, realm, term)
      assert :ok = Holder.ready?(ctx.holder)
    end

    assert File.read!(ctx.path) == before
  end

  @tag :tmp_dir
  test "a signed operation nested past the wire depth is refused", %{tmp_dir: tmp_dir} do
    ctx = boot(tmp_dir, "deep")
    deep = deep_op(ctx.relay_identity, [ctx.base.id])
    before = File.read!(ctx.path)

    assert {:error, :op_unencodable} =
             Holder.relay(ctx.holder, ctx.relay_identity.realm_id, deep)

    assert File.read!(ctx.path) == before
    assert :ok = Holder.ready?(ctx.holder)
  end

  @tag :tmp_dir
  test "a signed operation whose JSON encoding raises is refused, not a crash", %{
    tmp_dir: tmp_dir
  } do
    ctx = boot(tmp_dir, "json_raise")
    author = ctx.relay_identity
    # The op signature covers the altered delegation, so the operation is valid.
    delegation = %{Delegation.new(author, @replica, author.pub, ops: [:post]) | id: <<255>>}
    raising = Op.new(author, @replica, [ctx.base.id], :command, {:post, [delegation]})
    assert Op.valid?(raising)
    assert {:ok, frame} = Wire.encode_op_checked(raising)
    assert_raise Jason.EncodeError, fn -> Jason.encode!(frame) end
    before = File.read!(ctx.path)

    assert {:error, :op_unencodable} = Holder.relay(ctx.holder, author.realm_id, raising)
    assert File.read!(ctx.path) == before
    assert :ok = Holder.ready?(ctx.holder)
  end

  @tag :tmp_dir
  test "a relay-enabled holder with a stored operation nested past the wire depth reports it and refuses relays",
       %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-stored-deep-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-stored-deep-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    deep = deep_op(identity, [base.id])
    path = Path.join(tmp_dir, "stored_deep.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.append!(deep) |> Log.dump(path)
    attach_stored()
    parent = self()

    log =
      capture_log(fn ->
        send(
          parent,
          {:ctx, boot(tmp_dir, "stored_deep", path: path, identity: identity, base: base)}
        )
      end)

    assert_receive {:ctx, ctx}
    assert_receive {:stored, %{count: 1}}, 1_000
    assert log =~ deep.id
    assert :ok = Holder.ready?(ctx.holder)
    assert {:ok, %{"ids" => ids}} = Holder.read_page(ctx.holder, :frontier, [], nil)
    assert deep.id in ids

    small = Op.new(identity, @replica, [base.id], :command, {:post, "small"})
    assert {:error, :stored_op_too_large} = Holder.relay(ctx.holder, identity.realm_id, small)
  end

  @tag :tmp_dir
  test "a signed stored operation whose encoding raises is reported and a pull is refused, not a crash",
       %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-stored-raise-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-stored-raise-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    # A delegation with a malformed field signs and restores, but the wire encoder raises on it.
    malformed = %{Delegation.new(author, @replica, author.pub, ops: [:post]) | issuer: 1}
    raising = Op.new(identity, @replica, [base.id], :command, {:post, [malformed]})
    assert Op.valid?(raising)
    assert_raise FunctionClauseError, fn -> Wire.encode_op_checked(raising) end
    path = Path.join(tmp_dir, "stored_raise.log")

    assert :ok =
             @replica |> Log.new() |> Log.append!(base) |> Log.append!(raising) |> Log.dump(path)

    attach_stored()
    parent = self()

    capture_log(fn ->
      send(
        parent,
        {:ctx, boot(tmp_dir, "stored_raise", path: path, identity: identity, base: base)}
      )
    end)

    assert_receive {:ctx, ctx}
    assert_receive {:stored, %{count: 1}}, 1_000
    assert {:error, :unknown_atom} = Holder.read_page(ctx.holder, :pull, [], nil)
    assert {:ok, %{"ids" => ids}} = Holder.read_page(ctx.holder, :frontier, [], nil)
    assert raising.id in ids
    assert :ok = Holder.ready?(ctx.holder)
    small = Op.new(identity, @replica, [base.id], :command, {:post, "small"})
    assert {:error, :stored_op_too_large} = Holder.relay(ctx.holder, identity.realm_id, small)
  end

  test "an operation whose wire copy keeps its id but not its signed content is refused" do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-merged-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-merged-author-#{suffix}")

    # Two spellings of one name sign as two entries and decode as one, so the decoded copy carries
    # the original id over content a receiving replica rejects.
    both =
      Delegation.new(author, @replica, identity.pub,
        ops: [:post, %Lattice.Canonical.Atom{name: "post"}]
      )

    for op <- [
          Op.new(identity, @replica, [], :command, {:post, "x"}, cap: both),
          Op.new(identity, @replica, [], :command, {:post, [both]})
        ] do
      assert Op.valid?(op)
      assert {:ok, frame} = Wire.encode_op_checked(op)
      assert {:ok, decoded} = frame |> Jason.encode!() |> Jason.decode!() |> Wire.decode_op()
      assert decoded.id == op.id
      refute Op.valid?(decoded)
      assert {:error, :unknown_atom} = RelayBounds.wire_round_trip(op)
      assert {:error, :op_unencodable} = RelayBounds.admit_op(op)
    end
  end

  @tag :tmp_dir
  test "a blocked holder refuses a copy of a stored operation that differs only by number type",
       %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-loose-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-loose-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    off_list = off_list_op(identity, [base.id])
    stored = Op.new(identity, @replica, [base.id], :command, {:post, 1})
    path = Path.join(tmp_dir, "loose.log")

    assert :ok =
             @replica
             |> Log.new()
             |> Log.append!(base)
             |> Log.append!(off_list)
             |> Log.append!(stored)
             |> Log.dump(path)

    parent = self()

    capture_log(fn ->
      send(parent, {:ctx, boot(tmp_dir, "loose", path: path, identity: identity, base: base)})
    end)

    assert_receive {:ctx, ctx}
    forged = %{stored | body: {:post, 1.0}}
    assert forged == stored
    refute forged === stored
    before = File.read!(path)

    assert {:error, :stored_op_too_large} = Holder.relay(ctx.holder, identity.realm_id, forged)
    assert File.read!(path) == before
    assert {:ok, %{accepted: []}} = Holder.relay(ctx.holder, identity.realm_id, stored)
  end

  @tag :tmp_dir
  test "a relay-enabled holder with a stored operation it cannot encode reports it, serves reads and refuses relays",
       %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-off-list-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-off-list-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    off_list = off_list_op(identity, [base.id])
    path = Path.join(tmp_dir, "off_list.log")

    assert :ok =
             @replica |> Log.new() |> Log.append!(base) |> Log.append!(off_list) |> Log.dump(path)

    attach_stored()
    parent = self()

    log =
      capture_log(fn ->
        send(
          parent,
          {:ctx, boot(tmp_dir, "off_list", path: path, identity: identity, base: base)}
        )
      end)

    assert_receive {:ctx, ctx}
    assert_receive {:stored, %{count: 1}}, 1_000
    assert log =~ off_list.id
    assert :ok = Holder.ready?(ctx.holder)
    assert {:ok, %{"ids" => ids}} = Holder.read_page(ctx.holder, :frontier, [], nil)
    assert off_list.id in ids

    small = Op.new(identity, @replica, [base.id], :command, {:post, "small"})
    assert {:error, :stored_op_too_large} = Holder.relay(ctx.holder, identity.realm_id, small)

    # A replay of the stored operation writes nothing, so it answers as before.
    assert {:ok, %{accepted: []}} = Holder.relay(ctx.holder, identity.realm_id, off_list)
  end

  @tag :tmp_dir
  test "a blocked holder answers a realm with no relay right read_only, before the block", %{
    tmp_dir: tmp_dir
  } do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-unlisted-#{suffix}")
    stranger = Identity.from_seed("stranger", "relay-bounds-stranger-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-unlisted-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    huge = sized_op(identity, [base.id], 63_900, 63_800)
    path = Path.join(tmp_dir, "unlisted.log")
    assert :ok = @replica |> Log.new() |> Log.append!(base) |> Log.append!(huge) |> Log.dump(path)
    parent = self()

    capture_log(fn ->
      send(parent, {:ctx, boot(tmp_dir, "unlisted", path: path, identity: identity, base: base)})
    end)

    assert_receive {:ctx, ctx}
    attach_refused()
    small = Op.new(stranger, @replica, [base.id], :command, {:post, "small"})
    assert {:error, :read_only} = Holder.relay(ctx.holder, stranger.realm_id, small)
    refute_receive {:relay_refused, _meta}, 200
  end

  @tag :tmp_dir
  test "the entry cap refuses the relay that would pass it and reads keep working", %{
    tmp_dir: tmp_dir
  } do
    put_limits(max_log_entries: 2)
    ctx = boot(tmp_dir, "entries")
    realm = ctx.relay_identity.realm_id
    first = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "first"})
    second = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "second"})

    assert {:ok, %{accepted: [_]}} = Holder.relay(ctx.holder, realm, first)
    before = File.read!(ctx.path)
    assert {:error, :log_entries_cap} = Holder.relay(ctx.holder, realm, second)
    assert File.read!(ctx.path) == before

    client = authenticated_client(ctx)
    assert "log_full" = relay_reason(client, second)
    assert :ok = Client.close(client)

    assert {:ok, %{"ops" => ops}} = Holder.read_page(ctx.holder, :pull, [], nil)
    assert length(ops) == 2
    assert {:ok, %{accepted: []}} = Holder.relay(ctx.holder, realm, first)
  end

  # Row 787: the authoring limit in core is this limit, and both sides of it agree on the shared vector.
  test "admission agrees with the authoring limit on the shared boundary vector" do
    assert RelayBounds.max_op_bytes() == Lattice.Carrier.Wire.max_admitted_op_bytes()

    vector =
      "../../../clients/lattice-client/test/support/relay_admission_boundary.json"
      |> Path.expand(__DIR__)
      |> File.read!()
      |> Jason.decode!()

    identity = Identity.from_seed("resident", "relay-admission-boundary")
    body = {:post, [String.duplicate("x", vector["textBytes"])]}

    op = fn key ->
      replica = vector["replicaPrefix"] <> String.duplicate("a", vector[key]["pad"])
      Op.new(identity, replica, [], :command, body)
    end

    assert :ok = RelayBounds.admit_op(op.("fits"))
    assert {:error, :op_too_large} = RelayBounds.admit_op(op.("over"))
  end

  @tag :tmp_dir
  test "the byte cap is checked on the exact candidate", %{tmp_dir: tmp_dir} do
    ctx = boot(tmp_dir, "bytes")
    realm = ctx.relay_identity.realm_id
    small = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "s"})
    large = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "large body"})
    {:ok, current} = Log.restore(ctx.path)
    cap = byte_size(Log.dump_bytes(Log.append!(current, small)))
    assert byte_size(Log.dump_bytes(Log.append!(current, large))) > cap
    put_limits(max_log_bytes: cap)

    assert {:error, :log_bytes_cap} = Holder.relay(ctx.holder, realm, large)
    client = authenticated_client(ctx)
    assert "log_full" = relay_reason(client, large)
    assert :ok = Client.close(client)
    assert {:ok, %{accepted: [_]}} = Holder.relay(ctx.holder, realm, small)
    assert File.stat!(ctx.path).size <= cap
  end

  @tag :tmp_dir
  test "the wire cap keeps a log within the pages a fresh client reads", %{tmp_dir: tmp_dir} do
    # Two consecutive pages always carry more than `slack` bytes of operations, so a log of at
    # most `n * slack` wire bytes is read in fewer than `2 * n` pages. The default cap is that
    # bound for 1,000 pages; the TypeScript client stops after 1,024.
    slack = RelayBounds.max_served_op_bytes() - 256
    assert RelayBounds.limits().max_log_wire_bytes == 500 * slack

    n = 6
    put_limits(max_log_wire_bytes: n * slack)
    ctx = boot(tmp_dir, "wire-cap")
    realm = ctx.relay_identity.realm_id
    half = div(slack, 2)

    # The worst case for the page count: every operation is just over half a page, so no two
    # share one.
    relayed =
      Enum.reduce_while(1..(4 * n), 0, fn i, count ->
        op = sized_op(ctx.relay_identity, [ctx.base.id], half + 300, half + 1, "w#{i}-")

        case Holder.relay(ctx.holder, realm, op) do
          {:ok, %{accepted: [_]}} -> {:cont, count + 1}
          {:error, :log_bytes_cap} -> {:halt, count}
        end
      end)

    assert relayed == 2 * n - 1
    pages = drain_pull_pages(ctx.holder, nil, [])
    assert length(pages) == 2 * n - 1
    assert pages |> Enum.flat_map(& &1["ops"]) |> length() == relayed + 1

    # The refusal is about the total, not the operation: a small one still fits what is left.
    small = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "small"})
    assert {:ok, %{accepted: [_]}} = Holder.relay(ctx.holder, realm, small)
  end

  @tag :tmp_dir
  test "the wire cap counts what a restarted holder already stores", %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    identity = Identity.from_seed("resident", "relay-bounds-wire-boot-#{suffix}")
    author = Identity.from_seed("author", "relay-bounds-wire-boot-author-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    stored = for i <- 1..3, do: sized_op(identity, [base.id], 20_000, 19_000, "s#{i}-")
    path = Path.join(tmp_dir, "wire_boot.log")

    log = Enum.reduce(stored, Log.append!(Log.new(@replica), base), &Log.append!(&2, &1))
    assert :ok = Log.dump(log, path)

    total = Enum.sum(Enum.map([base | stored], &encoded_size/1))
    assert RelayBounds.wire_bytes(log) == total
    put_limits(max_log_wire_bytes: total + 600)

    ctx = boot(tmp_dir, "wire_boot", path: path, identity: identity, base: base)
    large = sized_op(identity, [base.id], 20_000, 19_000, "more-")
    assert {:error, :log_bytes_cap} = Holder.relay(ctx.holder, identity.realm_id, large)
    small = Op.new(identity, @replica, [base.id], :command, {:post, "small"})
    assert encoded_size(small) < 600
    assert {:ok, %{accepted: [_]}} = Holder.relay(ctx.holder, identity.realm_id, small)
    # The accepted operation was added to the running total: a second one no longer fits.
    again = Op.new(identity, @replica, [base.id], :command, {:post, "small again"})
    assert encoded_size(small) + encoded_size(again) > 600
    assert {:error, :log_bytes_cap} = Holder.relay(ctx.holder, identity.realm_id, again)
  end

  @tag :tmp_dir
  test "the quarantine cap refuses new evidence and still accepts valid operations", %{
    tmp_dir: tmp_dir
  } do
    put_limits(max_quarantine_entries: 1)
    ctx = boot(tmp_dir, "quarantine")
    realm = ctx.relay_identity.realm_id

    forge = fn text ->
      op = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, text})
      %{op | sig: :binary.copy(<<0>>, byte_size(op.sig))}
    end

    one = forge.("one")
    two = forge.("two")

    assert {:ok, %{quarantined: [{_, :bad_signature}]}} = Holder.relay(ctx.holder, realm, one)

    client = authenticated_client(ctx)
    assert "malformed" = relay_reason(client, two)
    assert :ok = Client.close(client)

    assert {:ok, %{quarantined: [{_, :already_quarantined}]}} =
             Holder.relay(ctx.holder, realm, one)

    good = Op.new(ctx.relay_identity, @replica, [ctx.base.id], :command, {:post, "good"})
    assert {:ok, %{accepted: [_]}} = Holder.relay(ctx.holder, realm, good)

    assert {:ok, %Log{quarantine: [_]} = restored} = Log.restore(ctx.path)
    assert Map.has_key?(restored.ops, good.id)
  end

  test "configuration lowers a limit and cannot raise it" do
    defaults = RelayBounds.limits()
    put_limits(max_log_entries: 10, max_log_bytes: defaults.max_log_bytes * 2)
    limits = RelayBounds.limits()
    assert limits.max_log_entries == 10
    assert limits.max_log_bytes == defaults.max_log_bytes

    for invalid <- [-1, "7", 1.5, nil, :x] do
      put_limits(max_log_entries: invalid, max_quarantine_entries: invalid)
      assert RelayBounds.limits() == defaults
    end

    put_limits([])
    assert RelayBounds.limits() == defaults
  end

  @doc false
  def handle_telemetry([:lattice, :carrier, :stored_op_too_large], measurements, _meta, parent),
    do: send(parent, {:stored, measurements})

  def handle_telemetry([:lattice, :carrier, :relay_refused], _measurements, meta, parent),
    do: send(parent, {:relay_refused, meta})

  defp put_limits(limits) do
    previous = Application.get_env(:lattice_carrier_server, :relay_limits, :missing)
    Application.put_env(:lattice_carrier_server, :relay_limits, limits)

    on_exit(fn ->
      if previous == :missing,
        do: Application.delete_env(:lattice_carrier_server, :relay_limits),
        else: Application.put_env(:lattice_carrier_server, :relay_limits, previous)
    end)
  end

  defp attach_refused do
    parent = self()
    handler = {__MODULE__, make_ref()}

    assert :ok =
             Telemetry.attach(
               handler,
               [:lattice, :carrier, :relay_refused],
               &__MODULE__.handle_telemetry/4,
               parent
             )

    on_exit(fn -> Telemetry.detach(handler) end)
  end

  defp attach_stored do
    parent = self()
    handler = {__MODULE__, make_ref()}

    assert :ok =
             Telemetry.attach(
               handler,
               [:lattice, :carrier, :stored_op_too_large],
               &__MODULE__.handle_telemetry/4,
               parent
             )

    on_exit(fn -> Telemetry.detach(handler) end)
  end

  # A valid signed operation naming an atom off the wire vocabulary.
  defp off_list_op(identity, deps) do
    op = Op.new(identity, @replica, deps, :command, {:post, [:definitely_not_listed]})
    assert {:error, :unknown_atom} = Wire.encode_op_checked(op)
    op
  end

  # A valid signed operation one list past the wire's decode depth: it encodes,
  # but no peer decodes it.
  defp deep_op(identity, deps) do
    body = Enum.reduce(1..65, "x", fn _, acc -> [acc] end)
    op = Op.new(identity, @replica, deps, :command, {:post, body})
    assert {:ok, frame} = Wire.encode_op_checked(op)

    assert {:error, :malformed_op} =
             frame |> Jason.encode!() |> Jason.decode!() |> Wire.decode_op()

    op
  end

  defp boot(tmp_dir, name, opts \\ []) do
    suffix = System.unique_integer([:positive])
    author = Identity.from_seed("author", "relay-bounds-#{name}-author-#{suffix}")
    server_identity = Identity.from_seed("town-node", "relay-bounds-#{name}-server-#{suffix}")

    relay_identity =
      Keyword.get(opts, :identity) ||
        Identity.from_seed("resident", "relay-bounds-#{name}-client-#{suffix}")

    base =
      Keyword.get(opts, :base) || Op.new(author, @replica, [], :command, {:post, "base"})

    path = Keyword.get(opts, :path) || Path.join(tmp_dir, "#{name}.log")

    if not File.exists?(path),
      do: assert(:ok = @replica |> Log.new() |> Log.append!(base) |> Log.dump(path))

    instance = {:relay_bounds, name, suffix}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server_identity,
       trusted_peers: %{relay_identity.realm_id => relay_identity.pub},
       relay_realms: [relay_identity.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    %{
      instance: instance,
      holder: Holder.via(instance),
      path: path,
      base: base,
      relay_identity: relay_identity,
      server_identity: server_identity
    }
  end

  defp authenticated_client(ctx) do
    assert {:ok, client} =
             Client.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(ctx.instance),
               path: "/carrier"
             )

    assert {:ok, frame} = Client.recv_envelope(client)
    assert {:ok, nonce} = Session.verify_nonce_frame(frame, expected_wire_version: Wire.version())

    challenge =
      ctx.relay_identity.realm_id
      |> Session.challenge(@replica,
        server_nonce: nonce,
        wire_version: Wire.version(),
        session_version: Session.session_version()
      )
      |> Session.sign_challenge(ctx.relay_identity)

    assert :ok = Client.send_envelope(client, challenge)
    assert {:ok, %{"type" => "carrier_hello"}} = Client.recv_envelope(client)
    client
  end

  # The wire reply of one relay frame: the error reason, or the reply type.
  defp relay_reason(client, op) do
    frame = Wire.encode_op(op)
    assert :ok = Client.send_envelope(client, %{type: "relay", op: frame})

    case Client.recv_envelope(client) do
      {:ok, %{"type" => "error", "reason" => reason}} -> reason
      {:ok, %{"type" => type}} -> type
    end
  end

  # An operation whose server-side encoding is exactly `target` bytes.
  defp exact_op(identity, target) do
    base = largest_padding(&padded(identity, [], &1, "x"), 0, target, target)

    candidates =
      for n <- (base - 4)..(base + 4), n > 0, do: padded(identity, [], n, "x")

    Enum.find(candidates, &(encoded_size(&1) == target)) ||
      flunk("no padding reaches #{target}: #{inspect(Enum.map(candidates, &encoded_size/1))}")
  end

  defp padded(identity, deps, n, tag),
    do: Op.new(identity, @replica, deps, :command, {:post, tag <> String.duplicate("x", n)})

  # An operation encoding to between `low` and `target` bytes.
  defp sized_op(identity, deps, target, low, tag \\ "") do
    build = &padded(identity, deps, &1, tag)
    op = build.(largest_padding(build, 0, target, target))
    assert encoded_size(op) <= target
    assert encoded_size(op) >= low
    op
  end

  defp reconnect(opts) do
    assert {:ok, connection} = WebSocket.connect(opts)
    connection
  end

  defp drain_pull_pages(holder, cursor, pages) do
    assert length(pages) < 20
    assert {:ok, reply} = Holder.read_page(holder, :pull, [], cursor)

    case reply do
      %{"next_cursor" => next} -> drain_pull_pages(holder, next, [reply | pages])
      _terminal -> Enum.reverse([reply | pages])
    end
  end

  defp largest_padding(_build, low, high, _target) when low >= high, do: low

  defp largest_padding(build, low, high, target) do
    mid = div(low + high + 1, 2)

    if encoded_size(build.(mid)) <= target,
      do: largest_padding(build, mid, high, target),
      else: largest_padding(build, low, mid - 1, target)
  end

  defp encoded_size(op) do
    assert {:ok, frame} = Wire.encode_op_checked(op)
    byte_size(Jason.encode!(frame))
  end
end
