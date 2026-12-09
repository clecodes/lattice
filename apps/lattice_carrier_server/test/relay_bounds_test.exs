defmodule LatticeCarrierServer.RelayBoundsTest do
  use ExUnit.Case, async: false

  alias Lattice.Carrier.{WebSocket, Wire}
  alias Lattice.{Identity, Log, Op}
  alias LatticeCarrierServer.Holder

  @replica "replica:carrier-server:relay-bounds"
  @frame_budget 64_000

  @tag :tmp_dir
  test "a relayed operation never puts a pull page over the frame budget", %{tmp_dir: tmp_dir} do
    suffix = System.unique_integer([:positive])
    author = Identity.from_seed("author", "relay-bounds-author-#{suffix}")
    server_identity = Identity.from_seed("town-node", "relay-bounds-server-#{suffix}")
    relay_identity = Identity.from_seed("resident", "relay-bounds-client-#{suffix}")
    base = Op.new(author, @replica, [], :command, {:post, "base"})
    big = sized_op(relay_identity, [base.id], 63_900)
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

    sizes =
      holder
      |> drain_pull_pages(nil, [])
      |> Enum.map(&byte_size(Jason.encode!(&1)))

    assert Enum.all?(sizes, &(&1 <= @frame_budget))

    assert {:ok, fresh} = WebSocket.connect(opts)
    assert {:ok, _ops, fresh} = WebSocket.pull(fresh, MapSet.new())
    assert :ok = WebSocket.close(fresh)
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

  # The largest padded operation whose server-side encoding is at most `target`
  # bytes. The body is encoded, so size is not linear in the padding.
  defp sized_op(identity, deps, target) do
    build = fn n ->
      Op.new(identity, @replica, deps, :command, {:post, String.duplicate("x", n)})
    end

    op = build.(largest_padding(build, 0, target, target))
    assert encoded_size(op) <= target
    assert encoded_size(op) > target - 8
    op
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
