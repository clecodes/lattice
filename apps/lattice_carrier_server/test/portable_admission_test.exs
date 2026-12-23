defmodule LatticeCarrierServer.PortableAdmissionTest do
  # Row 769 (D-1004): a new operation is admitted only in the shape every client reads.
  # The rule is applied where an operation enters, never where a stored one is read back.
  use ExUnit.Case, async: false

  alias Lattice.Authority.Delegation
  alias Lattice.{BrowserLogStore, Identity, Log, Op}
  alias Lattice.Carrier.{WebSocket, Wire}
  alias LatticeCarrierServer.{Holder, RelayBounds}

  @replica "replica:carrier-server:portable-admission"
  @safe 9_007_199_254_740_991
  @max 18_446_744_073_709_551_615

  setup do
    n = System.unique_integer([:positive])

    {:ok,
     author: Identity.from_seed("author", "portable-author-#{n}"),
     resident: Identity.from_seed("resident", "portable-resident-#{n}"),
     server: Identity.from_seed("town-node", "portable-server-#{n}"),
     n: n}
  end

  test "command arguments and caps above 2^53-1 are not admitted", %{resident: resident} do
    for value <- [@safe + 1, @max] do
      assert {:error, :op_unencodable} = RelayBounds.admit_op(command(resident, [value]))

      assert {:error, :op_unencodable} =
               RelayBounds.admit_op(command(resident, [%{"k" => [value]}]))

      assert {:error, :op_unencodable} =
               RelayBounds.admit_op(command(resident, ["x"], cap: value))

      heartbeat =
        Op.new(resident, @replica, [], :authority, {:heartbeat, :clerk, 1}, cap: [value])

      assert {:error, :op_unencodable} = RelayBounds.admit_op(heartbeat)
    end

    assert :ok = RelayBounds.admit_op(command(resident, [@safe], cap: @safe))
  end

  test "ticks and every position the decision does not name keep the uint64 range",
       %{resident: resident} do
    for {kind, body} <- [
          {:authority, {:heartbeat, :clerk, @max}},
          {:authority, {:beacon, @max}},
          {:authority, {:revoke, @max}},
          {:authority, {:genesis, genesis(resident), %{clerk: %{dormant_ticks: @max}}}},
          {:tombstone, {:tombstone, @max}},
          {:command, {:post, @max}},
          {:command, {:post, [@max], "extra"}}
        ] do
      assert :ok = RelayBounds.admit_op(Op.new(resident, @replica, [], kind, body)), inspect(body)
    end
  end

  test "a delegation key or signature of another length is not admitted", %{resident: resident} do
    good = genesis(resident)
    assert :ok = RelayBounds.admit_op(grant(resident, good))

    for bad <- [
          %{good | issuer: good.issuer <> "x"},
          %{good | issuer: binary_part(good.issuer, 0, 31)},
          %{good | audience: good.audience <> "x"},
          %{good | sig: binary_part(good.sig, 0, 63)}
        ] do
      assert {:error, :op_unencodable} = RelayBounds.admit_op(grant(resident, bad))
      assert {:error, :op_unencodable} = RelayBounds.admit_op(command(resident, ["x"], cap: bad))
    end
  end

  @tag :tmp_dir
  test "a log that already stores such operations restores, serves and keeps accepting relays",
       %{tmp_dir: tmp_dir, author: author, resident: resident, server: server, n: n} do
    base = command(author, ["base"])
    wide = %{genesis(resident) | issuer: resident.pub <> "x"}

    stored =
      Enum.scan(
        [
          {:command, {:post, [@max]}, nil},
          {:command, {:post, ["high cap"]}, @safe + 1},
          {:authority, {:heartbeat, :clerk, @max}, nil},
          {:authority, {:grant, wide}, nil}
        ],
        base,
        fn {kind, body, cap}, parent ->
          Op.new(resident, @replica, [parent.id], kind, body, cap: cap)
        end
      )

    log = Enum.reduce([base | stored], Log.new(@replica), &Log.append!(&2, &1))
    path = Path.join(tmp_dir, "stored.log")
    assert :ok = Log.dump(log, path)
    assert {:ok, restored} = Log.restore(path)
    assert restored.ops == log.ops

    assert {:ok, payload} = BrowserLogStore.dump_payload(log)

    assert {:ok, browser} =
             payload |> Jason.encode!() |> Jason.decode!() |> BrowserLogStore.restore_payload()

    assert browser.ops == log.ops

    instance = {:portable_admission, n}

    start_supervised!(
      {LatticeCarrierServer,
       instance: instance,
       identity: server,
       trusted_peers: %{resident.realm_id => resident.pub},
       relay_realms: [resident.realm_id],
       source: {:path, path},
       listener: [ip: {127, 0, 0, 1}, port: 0]}
    )

    holder = Holder.via(instance)
    assert :ok = Holder.ready?(holder)

    assert {:ok, connection} =
             WebSocket.connect(
               hostname: "127.0.0.1",
               port: LatticeCarrierServer.port(instance),
               identity: resident,
               realm: resident.realm_id,
               peer_realm: server.realm_id,
               peer_pubkey: server.pub,
               replica: @replica
             )

    assert {:ok, pulled, connection} = WebSocket.pull(connection, MapSet.new())
    assert Map.new(pulled, &{&1.id, &1}) == log.ops

    tail = List.last(stored)
    fresh = Op.new(resident, @replica, [tail.id], :command, {:post, ["fresh"]})
    assert {:ok, %{accepted: accepted}, connection} = WebSocket.relay(connection, fresh)
    assert fresh.id in accepted

    # A replay of a stored operation answers as it did; a new one like it is refused.
    assert {:ok, _report, _connection} = WebSocket.relay(connection, hd(stored))

    late = Op.new(resident, @replica, [fresh.id], :command, {:post, [@max]})
    assert {:error, :op_unencodable} = Holder.relay(holder, resident.realm_id, late)
    refute late.id in Holder.op_ids(holder)
    assert {:ok, %Op{}} = late |> Wire.encode_op() |> Wire.decode_op()
  end

  defp command(identity, args, opts \\ []),
    do: Op.new(identity, @replica, [], :command, {:post, args}, opts)

  defp grant(identity, delegation),
    do: Op.new(identity, @replica, [], :authority, {:grant, delegation})

  defp genesis(identity),
    do: Delegation.genesis(identity, @replica, ops: [:post], roles: [:clerk])
end
