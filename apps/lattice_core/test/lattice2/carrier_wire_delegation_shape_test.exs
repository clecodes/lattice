defmodule Lattice.CarrierWireDelegationShapeTest do
  # Row 214: an op frame carries a delegation only in the one shape TypeScript admits, and
  # every base64 field in canonical form. Each defect refuses the whole batch on the BEAM.
  use ExUnit.Case, async: true

  alias Lattice.Carrier.Wire
  alias Lattice.Op
  alias Lattice.Sim
  alias Township.Matter

  @safe 9_007_199_254_740_991
  @high [@safe + 1, 18_446_744_073_709_551_615]

  defp posted_sim do
    sim = Sim.new(Matter, "replica:matter:portable-integer", ["clerk", "resident"], seed: "pi")
    {sim, _} = Sim.create_replica(sim, "clerk")
    {sim, grant} = Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: 3)
    sim = Sim.sync_all(sim)
    {sim, p1} = Sim.command(sim, "resident", :post, ["on"], cap: grant.id)
    {sim, p2} = Sim.command(sim, "resident", :post, ["two"], cap: grant.id)
    log = Sim.log(sim, "clerk")
    grant_op = Enum.find(Lattice.Log.topo_ops(log), &match?({:grant, _}, &1.body))
    {Wire.encode_op(p1), Wire.encode_op(p2), Wire.encode_op(grant_op), sim}
  end

  defp with_body(frame, body), do: Map.put(frame, "body", body)

  defp post_with(frame, term),
    do: with_body(frame, ["tuple", [["atom", "post"], ["list", [term]]]])

  defp refused?(frame, good) do
    match?({:error, :malformed_op}, Wire.decode_ops([frame, good])) and
      match?({:error, :malformed_op}, Wire.decode_ops([good, frame]))
  end

  describe "row 214 authoring refuses a lease the wire cannot carry" do
    test "encode_op_checked and Op.authored refuse expires_epoch above 2^53-1" do
      {_, _, _, sim} = posted_sim()

      for {epoch, expected} <- [
            {@safe, :ok},
            {@safe + 1, :error},
            {18_446_744_073_709_551_615, :error}
          ] do
        {sim, delegation} =
          Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: epoch)

        id = delegation.id
        log = Sim.log(sim, "clerk")
        op = Enum.find(Lattice.Log.topo_ops(log), &match?({:grant, %{id: ^id}}, &1.body))
        clerk = Sim.identity(sim, "clerk")

        case expected do
          :ok ->
            assert {:ok, frame} = Wire.encode_op_checked(op)
            assert {:ok, [_]} = Wire.decode_ops([frame])
            assert {:ok, %Op{}} = Op.authored(clerk, op.replica, op.deps, :authority, op.body)

          :error ->
            assert {:error, :unportable_integer} = Wire.encode_op_checked(op)
            assert {:error, :malformed_op} = Wire.decode_ops([Wire.encode_op(op)])

            assert {:error, :unportable_integer} =
                     Op.authored(clerk, op.replica, op.deps, :authority, op.body)
        end
      end
    end

    test "a high lease nested only in cap is refused too" do
      {_, _, _, sim} = posted_sim()

      {sim, delegation} =
        Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: @safe + 1)

      resident = Sim.identity(sim, "resident")
      body = {:post, ["cap only"]}

      assert {:error, :unportable_integer} =
               Op.authored(resident, "replica:matter:portable-integer", [], :command, body,
                 cap: delegation
               )

      op =
        Op.new(resident, "replica:matter:portable-integer", [], :command, body, cap: delegation)

      assert {:error, :unportable_integer} = Wire.encode_op_checked(op)
      assert {:error, :malformed_op} = Wire.decode_ops([Wire.encode_op(op)])
    end

    test "standalone values keep the uint64 lease range" do
      {_, _, _, sim} = posted_sim()

      for epoch <- @high do
        {_sim, delegation} =
          Sim.grant(sim, "clerk", "resident", ops: [:post], expires_epoch: epoch)

        assert {:ok, ^delegation} = Wire.decode_value(Wire.encode_value(delegation))
      end
    end

    test "body integers keep their uint64 range" do
      {good1, _, _, _} = posted_sim()

      for v <- @high do
        assert {:ok, [_]} = Wire.decode_ops([post_with(good1, ["int", Integer.to_string(v)])])
      end
    end
  end

  describe "row 214 delegation shape" do
    defp delegation_frame(grant_frame), do: grant_frame["body"] |> find_delegation()

    defp find_delegation(["delegation", d]), do: d

    defp find_delegation([_tag, items]) when is_list(items),
      do: Enum.find_value(items, &find_delegation/1)

    defp find_delegation(items) when is_list(items),
      do: Enum.find_value(items, &find_delegation/1)

    defp find_delegation(_), do: nil

    defp put_delegation(["delegation", _], d), do: ["delegation", d]
    defp put_delegation([tag, items], d) when is_list(items), do: [tag, put_delegation(items, d)]
    defp put_delegation(items, d) when is_list(items), do: Enum.map(items, &put_delegation(&1, d))
    defp put_delegation(other, _d), do: other

    defp mutate(grant_frame, fun),
      do:
        with_body(
          grant_frame,
          put_delegation(grant_frame["body"], fun.(delegation_frame(grant_frame)))
        )

    test "the unmutated grant is admitted" do
      {_, _, grant, _} = posted_sim()
      assert %{"expires_epoch" => 3} = delegation_frame(grant)
      assert {:ok, [_]} = Wire.decode_ops([grant])
    end

    test "expires_epoch above 2^53-1, null, or negative" do
      {good1, _, grant, _} = posted_sim()

      for v <- @high ++ [nil, -1, "3"] do
        assert refused?(mutate(grant, &Map.put(&1, "expires_epoch", v)), good1)
      end

      assert {:ok, _} = Wire.decode_ops([mutate(grant, &Map.put(&1, "expires_epoch", @safe))])
      assert {:ok, _} = Wire.decode_ops([mutate(grant, &Map.delete(&1, "expires_epoch"))])
    end

    test "parent_id must be present (null or text)" do
      {good1, _, grant, _} = posted_sim()
      assert refused?(mutate(grant, &Map.delete(&1, "parent_id")), good1)
      assert refused?(mutate(grant, &Map.put(&1, "parent_id", 5)), good1)
    end

    test "non-canonical base64 in delegation keys and signature" do
      {good1, _, grant, _} = posted_sim()

      for key <- ["issuer", "audience", "sig"] do
        assert refused?(
                 mutate(grant, &Map.update!(&1, key, fn b64 -> noncanonical(b64) end)),
                 good1
               )
      end
    end
  end

  describe "row 214 canonical base64 across the op frame" do
    test "author, signature and bin terms" do
      {good1, good2, _, _} = posted_sim()

      for key <- ["author", "sig"] do
        assert refused?(Map.update!(good1, key, &noncanonical/1), good2)
      end

      ["tuple", [_, ["list", [["bin", text]]]]] = good1["body"]
      assert refused?(post_with(good1, ["bin", noncanonical(text)]), good2)
    end
  end

  describe "row 214 leaves observation mode alone" do
    test "an explicit null lease still authenticates and fingerprints as the absent one" do
      sim = Sim.new(Matter, "replica:matter:observation-null", ["clerk", "resident"], seed: "on")
      {sim, _} = Sim.create_replica(sim, "clerk")
      {sim, _} = Sim.grant(sim, "clerk", "resident", ops: [:post])
      log = Sim.log(sim, "clerk")
      grant = log |> Lattice.Log.topo_ops() |> Enum.find(&match?({:grant, _}, &1.body))
      frame = Wire.encode_op(grant)
      ["tuple", [tag, ["delegation", d]]] = frame["body"]
      refute Map.has_key?(d, "expires_epoch")

      aliased =
        with_body(frame, ["tuple", [tag, ["delegation", Map.put(d, "expires_epoch", nil)]]])

      assert {:error, :malformed_op} = Wire.decode_ops([aliased])
      assert {:ok, %{id: id}} = Wire.authenticate_observation(aliased)
      assert id == grant.id
      assert {:ok, payload} = Wire.observation_payload(aliased)
      assert {:ok, ^payload} = Wire.observation_payload(frame)
      assert payload == Op.canonical_encoding(grant)
    end
  end

  # Flip the last unused bit before the padding, so the bytes decode the same but the text
  # is not the canonical encoding. Every value here ends in "=" or "==".
  def noncanonical(b64) do
    {stem, pad} = String.split_at(String.trim_trailing(b64, "="), -1)
    alphabet = ~c"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    index = Enum.find_index(alphabet, &(&1 == :binary.first(pad)))
    padding = String.duplicate("=", byte_size(b64) - byte_size(String.trim_trailing(b64, "=")))
    flipped = <<Enum.at(alphabet, Bitwise.bxor(index, 1))>>
    result = stem <> flipped <> padding
    true = padding != "" and Base.decode64!(result) == Base.decode64!(b64)
    result
  end
end
