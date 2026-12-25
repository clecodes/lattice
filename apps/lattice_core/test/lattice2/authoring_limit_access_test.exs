defmodule Lattice.AuthoringLimitAccessTest do
  @moduledoc """
  Row 787 with D-1027: the authoring size limit never stops an action that takes access away,
  nor an inbox receipt, asked here on a log whose next operation is over
  `Lattice.Carrier.Wire.max_admitted_op_bytes/0`.
  """
  use ExUnit.Case, async: false

  alias Lattice.{Authority, CapStore, Identity, Live, Log, Op, Registry}
  alias Lattice.Authority.Delegation
  alias Lattice.Demo.Thread

  @heads 1_500

  setup do
    Lattice.reset!()
    root = Identity.from_seed("server", "seed:authoring-limit")
    replica = Authority.bind_replica("replica:thread:authoring-limit", root.pub)
    genesis = Delegation.genesis(root, replica, ops: [:post], roles: [:moderator], live: true)
    first = Op.new(root, replica, [], :authority, {:genesis, genesis, %{}})
    %{root: root, replica: replica, genesis: genesis, log: Log.append!(Log.new(replica), first)}
  end

  test "an ordinary command and a grant are refused", ctx do
    log = many_heads(ctx.log, ctx.root)

    grant =
      Delegation.new(ctx.root, ctx.replica, ctx.root.pub, ops: [:post], parent_id: ctx.genesis.id)

    for {kind, body} <- [{:command, {:post, ["x"]}}, {:authority, {:grant, grant}}] do
      assert {:error, :op_too_large} =
               Op.authored(ctx.root, ctx.replica, Log.frontier(log), kind, body)
    end
  end

  test "every operation that takes access away is authored", ctx do
    deps = Log.frontier(many_heads(ctx.log, ctx.root))
    d = ctx.genesis

    for {kind, body} <- [
          {:tombstone, {:tombstone, "key"}},
          {:authority, {:revoke, d.id}},
          {:authority, {:transfer, :moderator, d, 0}},
          {:authority, {:succeed, :moderator, d, 0}},
          {:authority, {:beacon, 1}},
          {:command, {:revoke_invitation, ["id"]}},
          {:command, {:remove_member, ["key"]}},
          {:command, {:author_tombstone, ["post", "target"]}},
          {:command, {:moderator_tombstone, ["post", "target"]}}
        ] do
      assert {:ok, %Op{}} = Op.authored(ctx.root, ctx.replica, deps, kind, body), inspect(body)
    end
  end

  test "of the inbox bodies only the two fixed-size receipts are authored", ctx do
    deps = Log.frontier(many_heads(ctx.log, ctx.root))
    author = &Op.authored(ctx.root, ctx.replica, deps, :inbox, &1)

    assert {:ok, %Op{}} = author.({:delivered, "id"})
    assert {:ok, %Op{}} = author.({:response, "ref:1"})
    assert {:error, :op_too_large} = author.({:response, "ref:1", "result"})
  end

  test "Live.revoke/4 appends the revoke and revokes the v1 cap", ctx do
    {:ok, _realm} =
      Lattice.connect_tab(%{id: "tab", connection_pid: self(), transport: Lattice.Transport})

    {:ok, cap} = Lattice.grant("tab", {:server, self()}, [:call])
    log = many_heads(ctx.log, ctx.root)

    assert {:ok, revoked} = Live.revoke(log, ctx.root, ctx.genesis.id, cap.id)
    assert Authority.revoked?(revoked, ctx.genesis.id)
    assert {:ok, %{revoked?: true}} = CapStore.get(cap.id)
  end

  test "Registry.tombstone/2 ends the replica", ctx do
    :ok = Registry.host(ctx.root, Thread, ctx.replica, many_heads(ctx.log, ctx.root))

    assert :ok = Registry.tombstone("server", ctx.replica)
    assert {:error, :tombstoned} = Registry.materialize("server", ctx.replica)
  end

  test "an inbox message is acked once and a request is answered", ctx do
    message = {:message, "server", "hello"}
    log = append(ctx.log, ctx.root, :inbox, message)
    log = append(log, ctx.root, :inbox, {:request, "ref:1", "server", {:get, :messages}})
    :ok = Registry.host(ctx.root, Thread, ctx.replica, many_heads(log, ctx.root))
    :ok = Registry.monitor("server", ctx.replica, self())

    for _ <- 1..2 do
      {:ok, _pid} = Registry.materialize("server", ctx.replica)
      :ok = Registry.go_dormant("server", ctx.replica)
    end

    assert_received {:lattice_message, _key, "hello"}
    refute_received {:lattice_message, _key, "hello"}

    bodies = for op <- Map.values(Registry.log("server", ctx.replica).ops), do: op.body
    assert Enum.count(bodies, &match?({:delivered, _}, &1)) == 1
    assert Enum.count(bodies, &match?({:response, "ref:1", _}, &1)) == 1
  end

  # With no message to ack first, the response itself has to cite every head.
  test "a request on such a log gets the two-element receipt, once", ctx do
    log = append(ctx.log, ctx.root, :inbox, {:request, "ref:1", "server", {:get, :messages}})
    :ok = Registry.host(ctx.root, Thread, ctx.replica, many_heads(log, ctx.root))

    for _ <- 1..2 do
      {:ok, _pid} = Registry.materialize("server", ctx.replica)
      :ok = Registry.go_dormant("server", ctx.replica)
    end

    bodies = for op <- Map.values(Registry.log("server", ctx.replica).ops), do: op.body
    assert Enum.filter(bodies, &match?({:response, _}, &1)) == [{:response, "ref:1"}]
    refute Enum.any?(bodies, &match?({:response, _, _}, &1))
  end

  defp append(log, identity, kind, body),
    do: Log.append!(log, Op.new(identity, log.replica, Log.frontier(log), kind, body))

  defp many_heads(log, identity) do
    deps = Log.frontier(log)

    Enum.reduce(1..@heads, log, fn n, log ->
      Log.append!(log, Op.new(identity, log.replica, deps, :command, {:post, ["#{n}"]}))
    end)
  end
end
