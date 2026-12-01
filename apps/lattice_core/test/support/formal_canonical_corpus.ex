defmodule Lattice.FormalCanonicalCorpus do
  @moduledoc """
  The committed corpus that ties `Lattice.Canonical` to its Lean model
  (`formal/lean`). Each case is a term in a small JSON form plus either the bytes
  the BEAM encoder produced or the fact that it refused. The Lean `oracle` binary
  re-encodes the same terms and must agree.

  JSON term form: `["nil"]`, `["bool", b]`, `["int", decimal]`, `["bin", hex]`,
  `["atom", hex]` (a real atom), `["token", hex]` (a `Lattice.Canonical.Atom`),
  `["list", [...]]`, `["tuple", [...]]`, `["map", [[k, v], ...]]`, `["set", [...]]`.
  The Lean reader treats `atom` and `token` as one value, which is the encoder's
  documented design; the two tags exist so the BEAM side can rebuild the alias.
  """

  import StreamData

  alias Lattice.Canonical
  alias Lattice.Canonical.Atom, as: Token

  @atoms [:admit, :clerk, :join, :leave, :moderator, :post, :set_summary, :set_title]
  @generated 400
  @seed 20_261_129

  @typedoc "A term in the JSON form described in the moduledoc."
  @type json_term :: [String.t() | boolean() | list()]

  @typedoc "One corpus case: `name`, `term`, and either `bytes` or `reject`."
  @type corpus_case :: %{required(String.t()) => String.t() | json_term()}

  @spec path() :: Path.t()
  def path, do: Path.expand("../../../../formal/vectors/canonical_v1.json", __DIR__)

  @spec atoms() :: [atom()]
  def atoms, do: @atoms

  # --- generators (shared with canonical_encoding_test.exs) -------------------

  @spec signable_term_gen() :: StreamData.t(term())
  def signable_term_gen do
    tree(signable_leaf_gen(), fn child ->
      one_of([
        list_of(child, max_length: 6),
        map(list_of(child, max_length: 4), &List.to_tuple/1),
        signable_map_gen(child),
        map(list_of(child, max_length: 6), &MapSet.new/1)
      ])
    end)
  end

  @spec signable_map_gen(StreamData.t(term())) :: StreamData.t(map())
  def signable_map_gen(value_gen) do
    # Mixed leaf keys frequently repeat nil/booleans. Constructing a map from
    # bounded entries preserves every key type without uniqueness retries.
    map(list_of(tuple({signable_leaf_gen(), value_gen}), max_length: 6), &Map.new/1)
  end

  @spec signable_leaf_gen() ::
          StreamData.t(nil | boolean() | non_neg_integer() | binary() | atom())
  def signable_leaf_gen do
    one_of([
      constant(nil),
      boolean(),
      integer(0..1000),
      binary(max_length: 12),
      member_of(@atoms)
    ])
  end

  # --- JSON term form ---------------------------------------------------------

  @spec to_json(term()) :: json_term()
  def to_json(nil), do: ["nil"]
  def to_json(b) when is_boolean(b), do: ["bool", b]
  def to_json(n) when is_integer(n), do: ["int", Integer.to_string(n)]
  def to_json(b) when is_binary(b), do: ["bin", hex(b)]
  def to_json(a) when is_atom(a), do: ["atom", hex(Atom.to_string(a))]
  def to_json(%Token{name: name}), do: ["token", hex(name)]
  def to_json(l) when is_list(l), do: ["list", Enum.map(l, &to_json/1)]
  def to_json(t) when is_tuple(t), do: ["tuple", t |> Tuple.to_list() |> Enum.map(&to_json/1)]

  def to_json(%MapSet{} = s),
    do: ["set", s |> MapSet.to_list() |> Enum.reverse() |> Enum.map(&to_json/1)]

  # Entries go out in reverse iteration order so the reader has to sort them.
  def to_json(m) when is_map(m) do
    [
      "map",
      m |> Map.to_list() |> Enum.reverse() |> Enum.map(fn {k, v} -> [to_json(k), to_json(v)] end)
    ]
  end

  @spec from_json(json_term()) :: term()
  def from_json(["nil"]), do: nil
  def from_json(["bool", b]) when is_boolean(b), do: b
  def from_json(["int", s]), do: String.to_integer(s)
  def from_json(["bin", h]), do: unhex(h)
  def from_json(["atom", h]), do: h |> unhex() |> String.to_atom()
  def from_json(["token", h]), do: %Token{name: unhex(h)}
  def from_json(["list", xs]), do: Enum.map(xs, &from_json/1)
  def from_json(["tuple", xs]), do: xs |> Enum.map(&from_json/1) |> List.to_tuple()

  def from_json(["set", xs]) do
    set = xs |> Enum.map(&from_json/1) |> MapSet.new()
    # A literal repeat would be dropped here and rejected by the Lean reader.
    true = MapSet.size(set) == length(xs)
    set
  end

  def from_json(["map", pairs]) do
    map = Map.new(pairs, fn [k, v] -> {from_json(k), from_json(v)} end)
    true = map_size(map) == length(pairs)
    map
  end

  @spec hex(binary()) :: String.t()
  def hex(bin), do: Base.encode16(bin, case: :lower)

  @spec unhex(String.t()) :: binary()
  def unhex(h), do: Base.decode16!(h, case: :lower)

  # --- cases ------------------------------------------------------------------

  @doc "What the BEAM encoder does with `term` today, as corpus fields."
  @spec outcome(term()) :: %{required(String.t()) => String.t()}
  def outcome(term) do
    %{"bytes" => hex(Canonical.term(term))}
  rescue
    e in ArgumentError -> %{"reject" => Exception.message(e) |> String.split(":") |> hd()}
  end

  @doc "The cases the hand list and the seeded generator define now. Reads nothing from disk."
  @spec build() :: [corpus_case()]
  def build do
    hand = for {name, term} <- hand_cases(), do: case_for("hand/" <> name, term)

    # One seeded draw per case at a cycling size; a single seeded stream repeats itself.
    generated =
      1..(@generated * 4)
      |> Enum.map(fn i ->
        signable_term_gen()
        |> resize(rem(i, 40) + 1)
        |> seeded(@seed + i)
        |> Enum.at(0)
      end)
      |> Enum.uniq_by(&Canonical.term/1)
      |> Enum.take(@generated)
      |> Enum.with_index(1)
      |> Enum.map(fn {term, i} ->
        case_for("gen/" <> String.pad_leading(Integer.to_string(i), 4, "0"), term)
      end)

    hand ++ generated
  end

  defp case_for(name, term) do
    Map.merge(%{"name" => name, "term" => to_json(term)}, outcome(term))
  end

  @spec write!([corpus_case()]) :: :ok
  def write!(cases) do
    lines = Enum.map_join(cases, ",\n", &("  " <> encode_case(&1)))
    File.mkdir_p!(Path.dirname(path()))
    File.write!(path(), ~s({"suite": "#{Canonical.suite()}", "cases": [\n) <> lines <> "\n]}\n")
  end

  # Fixed key order keeps the committed file stable across Jason versions.
  defp encode_case(%{"name" => name, "term" => term} = c) do
    result =
      case c do
        %{"bytes" => b} -> ~s("bytes": #{Jason.encode!(b)})
        %{"reject" => r} -> ~s("reject": #{Jason.encode!(r)})
      end

    ~s({"name": #{Jason.encode!(name)}, "term": #{Jason.encode!(term)}, #{result}})
  end

  @doc "The committed cases."
  @spec read!() :: [corpus_case()]
  def read! do
    path() |> File.read!() |> Jason.decode!() |> Map.fetch!("cases")
  end

  @doc "The encoding suite the committed file says its bytes belong to."
  @spec suite!() :: String.t()
  def suite! do
    path() |> File.read!() |> Jason.decode!() |> Map.fetch!("suite")
  end

  defp hand_cases do
    two32 = Integer.pow(2, 32)
    two64 = Integer.pow(2, 64)
    token = fn name -> %Token{name: name} end

    ints =
      for n <- [0, 1, 23, 24, 255, 256, 65_535, 65_536, two32 - 1, two32, two64 - 1, two64] do
        {"int_#{n}", n}
      end

    bins =
      for n <- [0, 1, 23, 24, 255, 256, 65_535, 65_536] do
        {"bin_len_#{n}", :binary.copy(<<0xA5>>, n)}
      end

    lists =
      for n <- [0, 1, 23, 24, 255, 256] do
        {"list_len_#{n}", List.duplicate(nil, n)}
      end

    ints ++
      bins ++
      lists ++
      [
        {"nil", nil},
        {"true", true},
        {"false", false},
        {"empty_tuple", {}},
        {"empty_map", %{}},
        {"empty_set", MapSet.new()},
        {"tuple_len_24", List.to_tuple(Enum.to_list(0..23))},
        {"map_len_24", Map.new(0..23, &{&1, &1})},
        {"set_len_24", MapSet.new(0..23)},
        {"set_len_256", MapSet.new(0..255)},
        {"atom_post", :post},
        {"atom_empty_name", :""},
        {"atom_utf8", :é},
        {"atom_long_name", String.to_atom(String.duplicate("a", 255))},
        # The encoder gives nil/true/false their own bytes, so a token with one of
        # those names is a different value from the literal.
        {"token_named_nil", token.("nil")},
        {"token_named_true", token.("true")},
        {"token_named_false", token.("false")},
        {"token_post", token.("post")},
        {"token_invalid_utf8", token.(<<0xFF, 0xFE>>)},
        {"atom_vs_list_shape", ["atom", "post"]},
        {"tuple_vs_list_shape", ["tuple", [:post, "hello"]]},
        {"tuple_post", {:post, "hello"}},
        # Encoded order differs from raw order: "b" encodes as 41 62, "aa" as 42 61 61.
        {"map_keys_length_prefix_order", %{"aa" => 1, "b" => 2}},
        {"set_length_prefix_order", MapSet.new(["aa", "b", "", "a"])},
        {"map_mixed_key_types",
         %{nil => 0, true => 1, false => 2, 7 => 3, "a" => 4, :a => 5, {1} => 6, [1] => 7}},
        {"set_mixed_types", MapSet.new([1, :a, "a"])},
        {"map_key_is_map", %{%{b: 2, a: 1} => %{z: "z", a: "a"}}},
        {"set_of_sets", MapSet.new([MapSet.new([2, 1]), MapSet.new([1]), MapSet.new()])},
        {"map_int_keys_across_header_widths",
         Map.new([23, 24, 255, 256, 65_535, 65_536, two32], &{&1, nil})},
        {"nested_order", [%{b: [MapSet.new(["b", "aa"])], a: {%{2 => 1, 1 => 2}}}]},
        {"op_payload_shape",
         [
           "lattice-op-v2",
           "replica:m2",
           :binary.copy(<<7>>, 32),
           ["a", "b"],
           :command,
           {:post, ["hi"]},
           %{d: "cap"}
         ]},
        {"reject_alias_map", %{:collision => 1, token.("collision") => 2}},
        {"reject_alias_set", MapSet.new([:collision, token.("collision")])},
        {"reject_alias_nested", [{:ok, %{1 => MapSet.new([:collision, token.("collision")])}}]},
        {"reject_alias_in_map_key", %{MapSet.new([:x, token.("x")]) => 1}},
        {"reject_int_nested", %{a: [two64]}},
        # Any map with an atom :__struct__ key is refused as an unknown struct.
        {"reject_struct_key", Map.put(%{}, :__struct__, :x)},
        {"reject_struct_key_nested", [Map.put(%{a: 1}, :__struct__, nil)]},
        {"struct_key_as_binary", %{"__struct__" => :x}},
        {"struct_key_as_token", %{token.("__struct__") => :x}}
      ]
  end
end
