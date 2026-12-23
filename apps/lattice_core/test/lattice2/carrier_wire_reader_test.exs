defmodule Lattice.CarrierWireReaderTest do
  # Row 807: in an op frame a map names each key once and a mapset each element once,
  # compared by value.
  use ExUnit.Case, async: true

  alias Lattice.Carrier.Wire

  @post ["atom", "post"]
  @title ["atom", "title"]
  @one ["int", 1]
  @one_text ["int", "1"]
  @two ["int", 2]

  defp frame(body, cap \\ ["nil"]) do
    %{
      "v" => 1,
      "id" => "id",
      "replica" => "replica",
      "author" => Base.encode64(<<1::256>>),
      "deps" => [],
      "kind" => "command",
      "body" => body,
      "cap" => cap,
      "sig" => Base.encode64(<<1::512>>)
    }
  end

  defp delegation(ops, roles) do
    [
      "delegation",
      %{
        "id" => "d",
        "replica" => "replica",
        "issuer" => Base.encode64(<<1::256>>),
        "audience" => Base.encode64(<<2::256>>),
        "parent_id" => nil,
        "ops" => ops,
        "roles" => roles,
        "live" => false,
        "sig" => Base.encode64(<<3::512>>)
      }
    ]
  end

  @repeated [
    {"a map entry written twice", ["map", [[@post, @one], [@post, @one]]]},
    {"a map key with two values", ["map", [[@post, @one], [@post, @two]]]},
    {"a map key in two integer spellings", ["map", [[@one, @post], [@one_text, @title]]]},
    {"a repeated key inside a list", ["list", [["map", [[@post, @one], [@post, @two]]]]]},
    {"a repeated key inside a map key", ["map", [[["map", [[@one, @one], [@one, @one]]], @two]]]},
    {"a mapset element written twice", ["mapset", [@one, @one]]},
    {"a mapset element in two integer spellings", ["mapset", [@one, @one_text]]},
    {"a repeated element inside a tuple", ["tuple", [["mapset", [@post, @post]]]]}
  ]

  for {name, term} <- @repeated, position <- [:body, :cap] do
    test "#{name} refuses the frame (#{position})" do
      term = unquote(Macro.escape(term))

      frame =
        case unquote(position) do
          :body -> frame(term)
          :cap -> frame(["nil"], term)
        end

      assert {:error, :malformed_op} = Wire.decode_op(frame)
    end
  end

  test "delegations that differ only in the order of their names are one element" do
    set = ["mapset", [delegation(["post", "admit"], []), delegation(["admit", "post"], [])]]
    assert {:error, :malformed_op} = Wire.decode_op(frame(set))
  end

  test "distinct keys and elements are read" do
    for term <- [
          ["map", [[@post, @one], [@title, @one]]],
          ["map", [[@one, @post], [@two, @post]]],
          ["mapset", [@one, @two]],
          ["mapset", [["list", [@one, @two]], ["list", [@two, @one]]]],
          ["mapset", [["list", [@one]], ["tuple", [@one]]]],
          ["mapset", [delegation(["post"], []), delegation(["admit"], [])]]
        ] do
      assert {:ok, _op} = Wire.decode_op(frame(term))
    end
  end

  test "a delegation's own name lists are still read as sets" do
    term = delegation(["post", "post"], ["moderator", "moderator"])
    assert {:ok, op} = Wire.decode_op(frame(term))
    assert MapSet.to_list(op.body.ops) == [:post]
    assert MapSet.to_list(op.body.roles) == [:moderator]
  end

  test "standalone values are read as before" do
    assert {:ok, %{1 => 2}} = Wire.decode_value(["map", [[@one, @one], [@one, @two]]])
    assert {:ok, set} = Wire.decode_value(["mapset", [@one, @one]])
    assert set == MapSet.new([1])
  end
end
