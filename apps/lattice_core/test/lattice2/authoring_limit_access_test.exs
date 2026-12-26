defmodule Lattice.AuthoringLimitAccessTest do
  @moduledoc """
  Row 787 with D-1027: the authoring size limit never stops an action that takes access away,
  nor an inbox receipt, asked here on a log whose next operation is over
  `Lattice.Carrier.Wire.max_admitted_op_bytes/0`.
  """
  use ExUnit.Case, async: false

  alias Lattice.{Authority, CapStore, Identity, Live, Log, Op, Registry}
  alias Lattice.Authority.Delegation
  alias Lattice.Carrier.WireVocabulary
  alias Lattice.Demo.Thread

  @heads 1_500
  # Shared with the TypeScript suite, so a tag exempt in one runtime only fails one of them.
  @fixture Path.expand(
             "../../../../clients/lattice-client/test/support/size_exempt_shapes.json",
             __DIR__
           )
  @external_resource @fixture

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

  # Every vocabulary name against the shapes both runtimes list: the same tag in any other shape
  # is refused. `reopen_matter`, `unlock`, `admit`, `join`, `vouch_in` and `list_tool` give access
  # back or add it.
  test "exactly the listed shapes are authored whatever their size", ctx do
    deps = Log.frontier(many_heads(ctx.log, ctx.root))
    listed = @fixture |> File.read!() |> Jason.decode!()
    {fill, wrong} = terms(ctx.genesis)

    authored? = fn kind, body ->
      case Op.authored(ctx.root, ctx.replica, deps, kind, body) do
        {:ok, _} -> true
        {:error, :op_too_large} -> false
      end
    end

    commands =
      for name <- WireVocabulary.names(),
          arity <- 0..4,
          types = listed["command"][name],
          exempt? = types != nil and length(types) == arity,
          args =
            if(exempt?, do: Enum.map(types, &fill[&1]), else: List.duplicate("x", arity)),
          authored?.(:command, {String.to_atom(name), args}) != exempt?,
          do: {name, arity}

    assert commands == []

    # An argument a judge reads has one form, and any other form there is content.
    for {name, types} <- listed["command"],
        {type, at} <- Enum.with_index(types),
        type != "any",
        label <- listed["refused"][type] do
      args = types |> Enum.map(&fill[&1]) |> List.replace_at(at, Map.fetch!(wrong, {type, label}))
      refute authored?.(:command, {String.to_atom(name), args}), "#{name} #{type} #{label}"
    end

    for kind <- [:authority, :inbox], name <- WireVocabulary.names() do
      tag = String.to_atom(name)
      shapes = Map.get(listed[to_string(kind)], name, [])

      for shape <- shapes do
        body = List.to_tuple([tag | Enum.map(shape, &fill[&1])])
        assert authored?.(kind, body), "#{kind} #{name} #{inspect(shape)}"
        longer = Tuple.insert_at(body, tuple_size(body), "x")
        refute authored?.(kind, longer) and (length(shape) + 1) not in Enum.map(shapes, &length/1)

        # Each term has a fixed form, and any other form there is content.
        for {type, at} <- Enum.with_index(shape, 1), label <- listed["refused"][type] do
          other = put_elem(body, at, Map.fetch!(wrong, {type, label}))
          refute authored?.(kind, other), "#{kind} #{name} #{type} #{label}"
        end
      end

      if shapes == [] do
        for body <- [{tag, "x"}, {tag, :admin, ctx.genesis, 0}],
            do: refute(authored?.(kind, body), "#{kind} #{name}")
      end
    end

    # A delegation the judge would refuse for its signature is content too.
    refute authored?.(:authority, {:transfer, :admin, %{ctx.genesis | roles: MapSet.new()}, 0})

    # The tag alone, or the right arity around the wrong term, is content.
    refute authored?.(:command, {:lock, "x"})
    refute authored?.(:command, {:remove_member, ["x", "extra"]})
    refute authored?.(:command, {:lock})
    # The judge honours a root's tombstone-kind op whatever its body says.
    assert authored?.(:tombstone, {:tombstone, "key"})
    assert authored?.(:tombstone, {:tombstone, "key", "extra"})
  end

  test "of the inbox bodies only the two fixed-size receipts are authored", ctx do
    deps = Log.frontier(many_heads(ctx.log, ctx.root))
    author = &Op.authored(ctx.root, ctx.replica, deps, :inbox, &1)

    id = hd(deps)
    assert {:ok, %Op{}} = author.({:delivered, id})
    assert {:ok, %Op{}} = author.({:response, ref()})
    assert {:ok, %Op{}} = author.({:response, id})
    assert {:error, :op_too_large} = author.({:response, ref(), "result"})

    for body <- [:delivered, :response],
        do: assert({:error, :op_too_large} = author.({body, String.duplicate("x", 50_000)}))
  end

  test "an exempt op carries as cap nothing or a delegation id", ctx do
    bloat = String.duplicate("x", 70_000)

    for {kind, body} <- [
          {:inbox, {:delivered, ctx.genesis.id}},
          {:inbox, {:response, "ref:1"}},
          {:authority, {:revoke, ctx.genesis.id}},
          {:command, {:lock, []}},
          {:tombstone, {:tombstone, "key"}}
        ] do
      author = &Op.authored(ctx.root, ctx.replica, [], kind, body, cap: &1)
      assert {:ok, %Op{}} = author.(nil)
      assert {:ok, %Op{}} = author.(ctx.genesis.id)

      for cap <- [bloat, [ctx.genesis.id, bloat]],
          do: assert({:error, :op_too_large} = author.(cap), "#{kind} #{inspect(body)}")
    end
  end

  test "a ref is a binary of at most the listed length", ctx do
    max = (@fixture |> File.read!() |> Jason.decode!())["max_ref_bytes"]
    deps = Log.frontier(many_heads(ctx.log, ctx.root))
    author = &Op.authored(ctx.root, ctx.replica, deps, :inbox, {:response, &1})

    for ref <- ["", "ref:1", String.duplicate("r", max), :binary.copy(<<255>>, max)],
        do: assert({:ok, %Op{}} = author.(ref))

    for ref <- [String.duplicate("r", max + 1), 7, nil, false, ["ref:1"]],
        do: assert({:error, :op_too_large} = author.(ref))
  end

  test "Live.revoke/4 appends the revoke and revokes the v1 cap", ctx do
    {:ok, _realm} =
      Lattice.connect_tab(%{id: "tab", connection_pid: self(), transport: Lattice.Transport})

    {:ok, cap} = Lattice.grant("tab", {:server, self()}, [:call])
    log = many_heads(ctx.log, ctx.root)

    assert_refused_on(log, ctx.root)
    assert {:ok, revoked} = Live.revoke(log, ctx.root, ctx.genesis.id, cap.id)
    assert Authority.revoked?(revoked, ctx.genesis.id)
    assert {:ok, %{revoked?: true}} = CapStore.get(cap.id)
  end

  test "Registry.tombstone/2 ends the replica", ctx do
    log = many_heads(ctx.log, ctx.root)
    assert_refused_on(log, ctx.root)
    :ok = Registry.host(ctx.root, Thread, ctx.replica, log)

    assert :ok = Registry.tombstone("server", ctx.replica)
    assert {:error, :tombstoned} = Registry.materialize("server", ctx.replica)
  end

  test "an inbox message is acked once and a request is answered", ctx do
    message = {:message, "server", "hello"}
    log = append(ctx.log, ctx.root, :inbox, message)
    log = append(log, ctx.root, :inbox, {:request, "ref:1", "server", {:get, :messages}})
    log = many_heads(log, ctx.root)
    assert_refused_on(log, ctx.root)
    :ok = Registry.host(ctx.root, Thread, ctx.replica, log)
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
    ref = ref()
    log = append(ctx.log, ctx.root, :inbox, {:request, ref, "server", {:get, :messages}})
    :ok = Registry.host(ctx.root, Thread, ctx.replica, many_heads(log, ctx.root))

    for _ <- 1..2 do
      {:ok, _pid} = Registry.materialize("server", ctx.replica)
      :ok = Registry.go_dormant("server", ctx.replica)
    end

    bodies = for op <- Map.values(Registry.log("server", ctx.replica).ops), do: op.body
    assert Enum.filter(bodies, &match?({:response, _}, &1)) == [{:response, ref}]
    refute Enum.any?(bodies, &match?({:response, _, _}, &1))
  end

  test "a request with a ref of any other short form is answered once on such a log", ctx do
    log = append(ctx.log, ctx.root, :inbox, {:request, "ref:1", "server", {:get, :messages}})
    :ok = Registry.host(ctx.root, Thread, ctx.replica, many_heads(log, ctx.root))

    for _ <- 1..2 do
      {:ok, _pid} = Registry.materialize("server", ctx.replica)
      :ok = Registry.go_dormant("server", ctx.replica)
    end

    bodies = for op <- Map.values(Registry.log("server", ctx.replica).ops), do: op.body
    assert Enum.filter(bodies, &match?({:response, _}, &1)) == [{:response, "ref:1"}]
  end

  # The query is traced: a request that could not be marked answered must not be run at all.
  test "a request whose ref is too long runs no query and appends nothing", ctx do
    long = String.duplicate("r", 257)
    log = append(ctx.log, ctx.root, :inbox, {:request, long, "server", {:get, :messages}})
    :ok = Registry.host(ctx.root, Thread, ctx.replica, many_heads(log, ctx.root))
    held = map_size(Registry.log("server", ctx.replica).ops)

    registry = Process.whereis(Registry)
    1 = :erlang.trace(registry, true, [:call])
    1 = :erlang.trace_pattern({Registry, :answer_query, 2}, true, [:local])
    on_exit(fn -> :erlang.trace_pattern({Registry, :answer_query, 2}, false, [:local]) end)

    for _ <- 1..2 do
      {:ok, _pid} = Registry.materialize("server", ctx.replica)
      :ok = Registry.go_dormant("server", ctx.replica)
    end

    :erlang.trace(registry, false, [:call])
    refute_receive {:trace, ^registry, :call, _}
    assert map_size(Registry.log("server", ctx.replica).ops) == held
  end

  defp assert_refused_on(log, identity) do
    assert {:error, :op_too_large} =
             Op.authored(identity, log.replica, Log.frontier(log), :command, {:post, ["x"]})
  end

  # A full copy and a receipt-only copy of the same target can both answer before they meet.
  test "a stored result wins over a receipt for the same request, in either id order", ctx do
    :ok = Registry.host(ctx.root, Thread, ctx.replica, ctx.log)

    orders =
      for n <- 1..64, uniq: true do
        ref = "ref:#{n}"
        deps = Log.frontier(ctx.log)
        full = Op.new(ctx.root, ctx.replica, deps, :inbox, {:response, ref, "kept"})
        receipt = Op.new(ctx.root, ctx.replica, deps, :inbox, {:response, ref})
        log = ctx.log |> Log.append!(full) |> Log.append!(receipt)
        :ok = Registry.host(ctx.root, Thread, ctx.replica, log)

        promise = %Lattice.Promise{
          ref: ref,
          replica: ctx.replica,
          target: "server",
          from: "server"
        }

        assert Registry.await("server", ctx.replica, promise) == {:ok, "kept"}
        full.id < receipt.id
      end

    assert Enum.sort(orders) == [false, true]
  end

  # The form `Lattice.Registry.call/4` gives a request.
  defp ref, do: "ref:" <> Lattice.Cap.random_token()

  # One term of each listed type, and the other forms named in the fixture under "refused".
  defp terms(genesis) do
    entry = %{witness: String.duplicate("w", 32), signature: String.duplicate("s", 64)}
    certificate = %{claim: %{}, signatures: [entry]}
    long = String.duplicate("x", 50_000)

    fill = %{
      "id" => genesis.id,
      "ref" => "ref:" <> genesis.id,
      "role" => :admin,
      "delegation" => genesis,
      "epoch" => 0,
      "any" => "x",
      "key" => String.duplicate("k", 32),
      "signature" => String.duplicate("s", 64),
      "claim" => %{},
      "certificate" => certificate,
      "witnessed" => {:witnessed, certificate},
      "continuation" => {:continuation_v1, certificate}
    }

    wrong = %{
      {"certificate", "text"} => long,
      {"certificate", "other_map"} => %{claim: long},
      {"certificate", "extra_key"} => Map.put(certificate, :replica, long),
      {"certificate", "struct_claim"} => %{certificate | claim: MapSet.new([long])},
      {"certificate", "entry"} => %{certificate | signatures: [%{entry | signature: long}]},
      {"certificate", "repeated_entry"} => %{
        certificate
        | signatures: List.duplicate(entry, 1_000)
      },
      {"claim", "text"} => long,
      {"claim", "struct"} => MapSet.new([long]),
      {"key", "short"} => "x",
      {"key", "oversize"} => long,
      {"signature", "short"} => "x",
      {"signature", "oversize"} => long,
      {"continuation", "text"} => long,
      {"continuation", "tagged_text"} => {:continuation_v1, long},
      {"delegation", "text"} => long,
      {"delegation", "other_replica"} => %{genesis | replica: long},
      {"delegation", "other_parent"} => %{genesis | parent_id: long},
      {"delegation", "other_ops"} => %{genesis | ops: List.duplicate(:post, 10_000)},
      {"epoch", "text"} => long,
      {"id", "short"} => "x",
      {"id", "oversize"} => long,
      {"id", "nil"} => nil,
      {"ref", "oversize"} => "ref:" <> long,
      {"ref", "nil"} => nil,
      {"role", "text"} => long,
      {"role", "nil"} => nil,
      {"role", "true"} => true,
      {"role", "false"} => false,
      {"witnessed", "text"} => long,
      {"witnessed", "tagged_text"} => {:witnessed, long},
      {"witnessed", "other_tag"} => {:replica, certificate}
    }

    {fill, wrong}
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
