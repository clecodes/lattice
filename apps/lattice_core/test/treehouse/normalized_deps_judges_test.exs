defmodule Treehouse.NormalizedDepsJudgesTest do
  # Plan 717: a verdict depends on an op's dependency set, not on the order or repetition of the
  # stored list. Op id and signature cover the normalized list, so a relay can alter the stored
  # list of an honest op without invalidating it.
  use ExUnit.Case, async: true

  alias Lattice.{Authority, Identity, Log, Op, Sim}
  alias Treehouse.Space

  defp variants(%Op{deps: deps} = op) do
    reversed = if length(deps) >= 2, do: [%{op | deps: Enum.reverse(deps)}], else: []
    reversed ++ [%{op | deps: deps ++ [hd(deps)]}]
  end

  defp assert_same_op(original, copy) do
    assert Op.valid?(copy)
    assert Op.recompute_id(copy) == original.id
    assert copy.id == original.id
  end

  describe "Space.initialization/1 and creation refusal" do
    setup do
      root = Identity.from_seed("root", "plan-717-initialization")
      nonce = Base.url_encode64(:crypto.hash(:sha256, "plan-717-initialization"), padding: false)

      input = "replica:treehouse:space:" <> nonce

      {:ok, %{replica: replica, pending: [genesis, creation]}} =
        Space.prepare_bounded_creation(root, input, "Canopy")

      %{root: root, input: input, replica: replica, genesis: genesis, creation: creation}
    end

    test "a repeated genesis dependency still reads as ready", ctx do
      assert :ready = initialization(ctx, ctx.creation)

      for copy <- variants(ctx.creation) do
        assert_same_op(ctx.creation, copy)
        assert :ready == initialization(ctx, copy)
      end
    end

    test "a repeated genesis dependency is still a competing creation", ctx do
      rival_name =
        Op.new(ctx.root, ctx.replica, [ctx.genesis.id], :command, {:create_space, ["Other"]},
          cap: elem(ctx.genesis.body, 1).id
        )

      retained = log(ctx, [ctx.genesis, rival_name])

      assert {:error, :different_initialization} =
               Space.prepare_bounded_creation(ctx.root, ctx.input, "Canopy", retained)

      for copy <- variants(rival_name) do
        assert_same_op(rival_name, copy)
        retained = log(ctx, [ctx.genesis, copy])

        assert {:error, :different_initialization} =
                 Space.prepare_bounded_creation(ctx.root, ctx.input, "Canopy", retained)
      end
    end

    test "a create_space of another arity is not a competing creation, on either copy", ctx do
      no_argument =
        Op.new(ctx.root, ctx.replica, [ctx.genesis.id], :command, {:create_space, []},
          cap: elem(ctx.genesis.body, 1).id
        )

      for copy <- [no_argument | variants(no_argument)] do
        assert_same_op(no_argument, copy)
        retained = log(ctx, [ctx.genesis, copy])

        assert {:ok, %{status: :incomplete, pending: [creation]}} =
                 Space.prepare_bounded_creation(ctx.root, ctx.input, "Canopy", retained)

        assert creation.id == ctx.creation.id
      end
    end

    defp log(ctx, ops), do: Log.from_ops(ctx.replica, Map.new(ops, &{&1.id, &1}))

    defp initialization(ctx, creation),
      do: Space.initialization(log(ctx, [ctx.genesis, creation]))
  end

  describe "member continuity judge" do
    test "a reordered or repeated wrapper dependency list gives the same verdict" do
      {sim, claim} = Treehouse.MemberContinuitySemanticFixture.founded()
      {sim, op} = Treehouse.MemberContinuitySemanticFixture.attest(sim, claim)
      log = Sim.log(sim, "root")
      assert Authority.analyze(Space, log).reasons[op.id] == nil

      for copy <- variants(op) do
        assert_same_op(op, copy)
        copy_log = %{log | ops: Map.put(log.ops, op.id, copy)}
        assert :ok = Log.verify_authenticity(copy_log)
        assert Authority.analyze(Space, copy_log).reasons[op.id] == nil
      end
    end

    test "a reversed multi-dependency wrapper gives the same verdict" do
      alias Treehouse.MemberContinuitySemanticVectors, as: Vectors
      alias Lattice.Carrier.Wire

      item = Enum.find(Vectors.corpus().cases, &(&1.name == "all_head_resolution"))
      {:ok, ops} = Wire.decode_ops(item.frames)
      {log, %{pending: []}} = Lattice.Sync.deliver(Log.new(item.replica), ops)
      op = Enum.find(ops, &(match?({:attest_member_key_v1, _}, &1.body) and length(&1.deps) >= 2))
      assert Authority.analyze(Space, log).reasons[op.id] == nil

      for copy <- variants(op) do
        assert_same_op(op, copy)
        copy_log = %{log | ops: Map.put(log.ops, op.id, copy)}
        assert :ok = Log.verify_authenticity(copy_log)
        assert Authority.analyze(Space, copy_log).reasons[op.id] == nil
      end
    end
  end
end
