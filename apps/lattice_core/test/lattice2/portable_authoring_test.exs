defmodule Lattice.PortableAuthoringTest do
  # Row 769 (D-1004): `Op.authored/6` refuses what a carrier would not admit, before signing.
  use ExUnit.Case, async: true

  alias Lattice.Carrier.Wire
  alias Lattice.Authority.Delegation
  alias Lattice.{Identity, Op}

  @replica "replica:portable-authoring"
  @safe 9_007_199_254_740_991
  @high [@safe + 1, 18_446_744_073_709_551_615]

  setup_all do
    {:ok, author: Identity.from_seed("author", "portable-authoring")}
  end

  test "an integer above 2^53-1 in a command argument or a cap is refused", %{author: author} do
    for value <- @high do
      for args <- [
            [value],
            ["x", [value]],
            [%{"k" => value}],
            [{:post, value}],
            [MapSet.new([value])]
          ] do
        assert {:error, :unportable_integer} =
                 Op.authored(author, @replica, [], :command, {:post, args}),
               inspect(args)
      end

      for kind <- [:command, :authority, :inbox, :tombstone] do
        assert {:error, :unportable_integer} =
                 Op.authored(author, @replica, [], kind, {:post, ["x"]}, cap: value)
      end
    end

    assert {:ok, %Op{}} =
             Op.authored(author, @replica, [], :command, {:post, [@safe]}, cap: @safe)
  end

  test "ticks keep the uint64 range and reading keeps every stored shape", %{author: author} do
    for value <- @high do
      assert {:ok, %Op{} = op} =
               Op.authored(author, @replica, [], :authority, {:heartbeat, :clerk, value})

      assert Wire.portable_admission?(op)

      stored = Op.new(author, @replica, [], :command, {:post, [value]}, cap: value)
      refute Wire.portable_admission?(stored)
      assert {:ok, frame} = Wire.encode_op_checked(stored)
      assert {:ok, ^stored} = frame |> Jason.encode!() |> Jason.decode!() |> Wire.decode_op()
    end
  end

  test "a delegation key or signature of another width is refused before signing",
       %{author: author} do
    good = Delegation.genesis(author, @replica, ops: [:post], roles: [])

    for bad <- [
          %{good | issuer: good.issuer <> <<0>>},
          %{good | audience: binary_part(good.audience, 0, 31)},
          %{good | sig: good.sig <> <<0>>},
          %{good | sig: nil}
        ] do
      for {kind, body, opts} <- [
            {:authority, {:grant, bad}, []},
            {:inbox, {:message, "server", [%{"held" => bad}]}, []},
            {:command, {:post, ["x"]}, [cap: [bad]]}
          ] do
        assert {:error, :unportable_delegation} =
                 Op.authored(author, @replica, [], kind, body, opts)

        refute Wire.portable_admission?(Op.new(author, @replica, [], kind, body, opts))
      end
    end

    assert {:ok, %Op{}} = Op.authored(author, @replica, [], :authority, {:grant, good})
  end
end
