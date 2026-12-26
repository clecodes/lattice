defmodule Lattice.RelayAdmissionBoundaryTest do
  @moduledoc """
  Row 787: an authored operation is one the relay admits. The fixture is shared with the TypeScript
  client (`test/portable_frames.ts`) and the carrier server (`relay_bounds_test.exs`).
  """
  use ExUnit.Case, async: true

  alias Lattice.Carrier.Wire
  alias Lattice.{Identity, Log, Op}

  @vector Path.expand(
            "../../../../clients/lattice-client/test/support/relay_admission_boundary.json",
            __DIR__
          )
  @external_resource @vector

  setup do
    vector = @vector |> File.read!() |> Jason.decode!()
    identity = Identity.from_seed("resident", "relay-admission-boundary")
    assert Base.encode64(identity.pub) == vector["author"]
    body = {:post, [String.duplicate("x", vector["textBytes"])]}
    replica = &(vector["replicaPrefix"] <> String.duplicate("a", vector[&1]["pad"]))
    %{vector: vector, identity: identity, body: body, replica: replica}
  end

  test "the limit is the relay's 63,450 frame bytes" do
    assert Wire.max_admitted_op_bytes() == 63_450
  end

  test "authored/6 returns the operation at the limit and refuses the next byte", ctx do
    assert {:ok, op} =
             Op.authored(ctx.identity, ctx.replica.("fits"), [], :command, ctx.body)

    assert op.id == ctx.vector["fits"]["id"]
    assert frame_bytes(op) == 63_450

    assert {:error, :op_too_large} =
             Op.authored(ctx.identity, ctx.replica.("over"), [], :command, ctx.body)
  end

  test "an over-limit operation is still valid, accepted and read back", ctx do
    replica = ctx.replica.("over")
    op = Op.new(ctx.identity, replica, [], :command, ctx.body)

    assert op.id == ctx.vector["over"]["id"]
    assert Base.encode64(op.sig) == ctx.vector["over"]["sig"]
    assert frame_bytes(op) == 63_451
    assert Op.valid?(op)
    assert {:ok, log} = Log.accept(Log.new(replica), op)
    assert Map.fetch!(log.ops, op.id) == op

    frame = op |> Wire.encode_op() |> Jason.encode!() |> Jason.decode!()
    assert {:ok, ^op} = Wire.decode_op(frame)
  end

  # A replica that is not UTF-8 has no JSON frame; the size measure must not raise on it.
  test "an operation the frame encoder cannot measure authors as before", ctx do
    assert {:ok, %Op{}} =
             Op.authored(ctx.identity, <<"replica:", 0xFF>>, [], :command, {:post, ["x"]})
  end

  defp frame_bytes(op), do: op |> Wire.encode_op() |> Jason.encode!() |> byte_size()
end
