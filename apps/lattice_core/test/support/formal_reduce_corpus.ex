defmodule Lattice.FormalReduceCorpus do
  @moduledoc """
  Builds and reads `formal/vectors/reduce_v1.json`: operation sets with a quarantine
  set and an optional frontier, and the state `Lattice.Reduce` computes for each.

  The Lean model in `formal/lean` reduces the same cases. Operations are listed in a
  shuffled order, so the model is exercised on an order BEAM never iterates in.

  Operations here are bare structs with synthetic fixed-length ids. `Lattice.Reduce`
  reads only `id`, `deps`, `kind` and `body`, so nothing is signed. Values and set
  elements are binaries only.
  """

  alias Lattice.Crdt.CausalList
  alias Lattice.{Log, Op, Reduce}

  defmodule Replica do
    @moduledoc false
    use Lattice.Replica

    state do
      field(:title, merge: :lww)
      field(:summary, authority: :moderator)
      field(:members, merge: :or_set)
      field(:participants, merge: :or_set)
      field(:messages, merge: :causal_list)
      field(:notes, merge: :causal_list)
    end

    # Names are borrowed from the closed carrier vocabulary, which a test requires of
    # every replica module, test-only ones included. Only the merge kinds matter here.
    command(:post, [:effects], do: effects)
  end

  @generated 300
  @values ~w(a b c d)

  @typedoc "A decoded JSON value: hex strings, lists of them, or `nil`."
  @type json :: nil | String.t() | [json()]

  @typedoc """
  One case in its JSON shape: `"name"`, `"ops"`, `"quarantine"`, `"frontier"`, and,
  once BEAM has answered, `"expect"`.
  """
  @type corpus_case :: %{required(String.t()) => term()}

  @typedoc "The state for a case: field name to its JSON value."
  @type expectation :: %{required(String.t()) => json()}

  @spec path() :: Path.t()
  def path, do: Path.expand("../../../../formal/vectors/reduce_v1.json", __DIR__)

  @doc "Field names and kinds in declaration order."
  @spec fields() :: [{atom(), String.t()}]
  def fields do
    for {name, spec} <- Replica.__lattice_fields__() do
      {name, kind(spec)}
    end
  end

  defp kind(%{kind: :authority}), do: "lww"
  defp kind(%{crdt: :lww}), do: "lww"
  defp kind(%{crdt: :or_set}), do: "or_set"
  defp kind(%{crdt: :causal_list}), do: "causal_list"

  # --- Running BEAM on a case ---------------------------------------------

  @doc "The state BEAM computes for a decoded case, in the JSON shape of `expect`."
  @spec expect(corpus_case()) :: expectation()
  def expect(%{"ops" => ops, "quarantine" => quarantine, "frontier" => frontier}) do
    log = Log.from_ops("formal:reduce", Map.new(ops, &{unhex(&1["id"]), to_op(&1)}))
    opts = [quarantine: MapSet.new(quarantine, &unhex/1)]
    opts = if frontier, do: [{:frontier, Enum.map(frontier, &unhex/1)} | opts], else: opts

    state = Reduce.reduce(Replica, log, opts)
    {crdts, _scope} = Reduce.reduce_crdts(Replica, log, opts)

    for {name, kind} <- fields(), into: %{} do
      value =
        case kind do
          "lww" ->
            state[name] && hex(state[name])

          "or_set" ->
            Enum.map(state[name], &hex/1)

          "causal_list" ->
            crdts[name] |> CausalList.entries() |> Enum.map(&[hex(&1.id), hex(&1.value)])
        end

      {Atom.to_string(name), value}
    end
  end

  defp to_op(%{"id" => id, "deps" => deps, "kind" => kind, "effects" => effects}) do
    {kind, body} =
      case kind do
        "command" -> {:command, {:post, [Enum.map(effects, &to_effect/1)]}}
        "authority" -> {:authority, {:noop}}
      end

    %Op{
      id: unhex(id),
      replica: "formal:reduce",
      author: <<0::256>>,
      deps: Enum.map(deps, &unhex/1),
      kind: kind,
      body: body,
      cap: nil,
      sig: <<>>
    }
  end

  defp to_effect([field, "edit", target, value]),
    do: {String.to_existing_atom(field), {:edit, unhex(target), unhex(value)}}

  defp to_effect([field, kind, value])
       when kind in ~w(write add remove append insert delete),
       do: {String.to_existing_atom(field), {String.to_existing_atom(kind), unhex(value)}}

  # --- Building the corpus ------------------------------------------------

  @doc "Hand-picked cases followed by seeded generated ones, each with BEAM's answer."
  @spec build() :: [corpus_case()]
  def build do
    generated = for i <- 1..@generated, do: generated_case(i)

    for c <- hand_cases() ++ generated do
      Map.put(c, "expect", expect(c))
    end
  end

  defp hand_cases do
    [
      hand("empty log", [], [], nil),
      hand(
        "concurrent writes: the greater id wins",
        [{"a", [], [w(:title, "from-a")]}, {"b", [], [w(:title, "from-b")]}],
        [],
        nil
      ),
      hand(
        "a causally later write wins over a greater id",
        [{"z", [], [w(:title, "old")]}, {"a", ["z"], [w(:title, "new")]}],
        [],
        nil
      ),
      hand(
        "the last write in one operation wins",
        [{"a", [], [w(:title, "first"), w(:summary, "x"), w(:title, "second")]}],
        [],
        nil
      ),
      hand(
        "a quarantined write is ignored but still raises its descendants",
        [
          {"a", [], [w(:title, "a")]},
          {"q", ["a"], [w(:title, "q")]},
          {"b", ["q"], [w(:title, "low-id-high")]},
          {"z", ["a"], [w(:title, "high-id-low")]}
        ],
        ["q"],
        nil
      ),
      hand(
        "an authority operation in the chain raises height",
        [
          {"a", [], :authority},
          {"b", ["a"], [w(:title, "deep")]},
          {"z", [], [w(:title, "shallow")]}
        ],
        [],
        nil
      ),
      hand(
        "observed remove retires the add; a concurrent add survives",
        [
          {"a", [], [add(:members, "x"), add(:members, "y")]},
          {"b", ["a"], [remove(:members, "x"), remove(:members, "y")]},
          {"c", [], [add(:members, "x")]}
        ],
        [],
        nil
      ),
      hand(
        "inside one operation a remove sees only earlier adds",
        [
          {"a", [],
           [
             add(:members, "x"),
             remove(:members, "x"),
             remove(:participants, "y"),
             add(:participants, "y")
           ]}
        ],
        [],
        nil
      ),
      hand(
        "a quarantined add is never observed or shown",
        [{"a", [], [add(:members, "x")]}, {"b", ["a"], [add(:members, "y")]}],
        ["a"],
        nil
      ),
      hand(
        "several inserts in one operation get indexed ids",
        [
          {"a", [], [app(:messages, "one"), app(:notes, "n"), app(:messages, "two")]},
          {"b", ["a"],
           [del(:messages, eid("a", 2)), del(:messages, id("a")), del(:notes, id("a"))]}
        ],
        [],
        nil
      ),
      hand(
        "concurrent inserts order by id; a later insert follows",
        [
          {"b", [], [app(:messages, "b")]},
          {"a", [], [app(:messages, "a")]},
          {"0", ["a", "b"], [{:messages, "insert", "after"}]}
        ],
        [],
        nil
      ),
      hand(
        "edits: later wins, the last edit in an operation wins, a missing target is inert",
        [
          {"a", [], [app(:messages, "v0")]},
          {"b", ["a"], [edit(:messages, id("a"), "b1")]},
          {"c", ["a"],
           [
             edit(:messages, id("a"), "c1"),
             edit(:messages, id("zz"), "none"),
             edit(:messages, id("a"), "c2")
           ]},
          {"d", ["a"], [del(:messages, id("zz"))]}
        ],
        [],
        nil
      ),
      hand(
        "a causally later edit wins over a greater id",
        [
          {"a", [], [app(:messages, "v0")]},
          {"z", ["a"], [edit(:messages, id("a"), "old")]},
          {"b", ["z"], [edit(:messages, id("a"), "new")]}
        ],
        [],
        nil
      ),
      hand(
        "a frontier hides later operations and a dangling dependency is ignored",
        [
          {"a", ["gone"], [w(:title, "a"), app(:messages, "a")]},
          {"b", ["a"], [w(:title, "b"), app(:messages, "b")]},
          {"c", ["b"], [w(:title, "c"), del(:messages, id("a"))]}
        ],
        [],
        ["b", "absent"]
      )
    ]
  end

  defp w(field, value), do: {field, "write", value}
  defp add(field, value), do: {field, "add", value}
  defp remove(field, value), do: {field, "remove", value}
  defp app(field, value), do: {field, "append", value}
  defp del(field, target), do: {field, "delete", target}
  defp edit(field, target, value), do: {field, "edit", target, value}

  # Hand-case ids are the name padded to eight bytes.
  defp id(name), do: String.pad_trailing(name, 8, ".")
  defp eid(name, index), do: effect_id(id(name), index)

  defp effect_id(id, index),
    do: id <> "#effect:" <> String.pad_leading(Integer.to_string(index), 10, "0")

  defp hand(name, ops, quarantine, frontier) do
    ops =
      for {op_name, deps, effects} <- ops do
        {kind, effects} =
          if effects == :authority, do: {"authority", []}, else: {"command", effects}

        %{
          "id" => hex(id(op_name)),
          "deps" => Enum.map(deps, &hex(id(&1))),
          "kind" => kind,
          "effects" => Enum.map(effects, &effect_json/1)
        }
      end

    %{
      "name" => name,
      "ops" => Enum.reverse(ops),
      "quarantine" => Enum.map(quarantine, &hex(id(&1))),
      "frontier" => frontier && Enum.map(frontier, &hex(id(&1)))
    }
  end

  defp effect_json({field, "edit", target, value}),
    do: [Atom.to_string(field), "edit", hex(target), hex(value)]

  defp effect_json({field, kind, value}), do: [Atom.to_string(field), kind, hex(value)]

  defp generated_case(index) do
    :rand.seed(:exsss, {index, 20_261_130, 7})
    count = :rand.uniform(10)

    ops =
      Enum.reduce(1..count, [], fn _, earlier ->
        id = :rand.bytes(8)
        deps = earlier |> Enum.take_random(:rand.uniform(3) - 1) |> Enum.map(& &1.id)
        deps = if chance(10), do: [:rand.bytes(8) | deps], else: deps

        effects =
          if chance(85),
            do: for(_ <- 1..:rand.uniform(5), :rand.uniform(5) > 1, do: effect(earlier)),
            else: :authority

        [%{id: id, deps: deps, effects: effects} | earlier]
      end)

    ids = Enum.map(ops, & &1.id)
    quarantine = Enum.filter(ids, fn _ -> chance(15) end)
    quarantine = if chance(10), do: [:rand.bytes(8) | quarantine], else: quarantine

    frontier =
      if chance(30) do
        picked = Enum.take_random(ids, :rand.uniform(2))
        if chance(20), do: [:rand.bytes(8) | picked], else: picked
      end

    %{
      "name" => "generated #{index}",
      "ops" =>
        for op <- Enum.shuffle(ops) do
          {kind, effects} =
            if op.effects == :authority, do: {"authority", []}, else: {"command", op.effects}

          %{
            "id" => hex(op.id),
            "deps" => Enum.map(op.deps, &hex/1),
            "kind" => kind,
            "effects" => Enum.map(effects, &effect_json/1)
          }
        end,
      "quarantine" => Enum.map(quarantine, &hex/1),
      "frontier" => frontier && Enum.map(frontier, &hex/1)
    }
  end

  defp chance(percent), do: :rand.uniform(100) <= percent

  defp effect(earlier) do
    value = Enum.random(@values)

    case :rand.uniform(3) do
      1 ->
        {Enum.random([:title, :summary]), "write", value}

      2 ->
        {Enum.random([:members, :participants]), Enum.random(~w(add add remove)), value}

      3 ->
        field = Enum.random([:messages, :notes])

        case :rand.uniform(6) do
          n when n <= 3 -> {field, Enum.random(~w(append insert)), value}
          4 -> {field, "delete", target(earlier, field)}
          _ -> {field, "edit", target(earlier, field), value}
        end
    end
  end

  # Mostly the id of an element an earlier operation really inserted into this field,
  # sometimes a plausible id that names nothing.
  defp target(earlier, field) do
    real =
      for %{effects: effects} = op when is_list(effects) <- earlier,
          inserts =
            for(
              {{^field, kind, _}, i} when kind in ~w(append insert) <- Enum.with_index(effects),
              do: i
            ),
          index <- inserts do
        if length(inserts) == 1, do: op.id, else: effect_id(op.id, index)
      end

    case {real, earlier, :rand.uniform(10)} do
      {[_ | _], _, n} when n <= 7 -> Enum.random(real)
      {_, [_ | _], n} when n <= 9 -> near_miss(Enum.random(earlier).id)
      _ -> :rand.bytes(8)
    end
  end

  defp near_miss(id), do: Enum.random([id, effect_id(id, :rand.uniform(5) - 1)])

  # --- File format --------------------------------------------------------

  @doc "Writes the cases to `path/0` with a fixed key order."
  @spec write!([corpus_case()]) :: :ok
  def write!(cases) do
    fields = for {name, kind} <- fields(), do: [Atom.to_string(name), kind]
    lines = Enum.map_join(cases, ",\n", &case_line/1)
    File.mkdir_p!(Path.dirname(path()))

    File.write!(
      path(),
      ~s({"version": 1, "fields": #{Jason.encode!(fields)}, "cases": [\n) <> lines <> "\n]}\n"
    )
  end

  # Fixed key order keeps the committed file stable across Jason versions.
  defp case_line(c) do
    ops =
      Enum.map_join(c["ops"], ", ", fn op ->
        ~s({"id": #{Jason.encode!(op["id"])}, "deps": #{Jason.encode!(op["deps"])}, ) <>
          ~s("kind": #{Jason.encode!(op["kind"])}, "effects": #{Jason.encode!(op["effects"])}})
      end)

    expect =
      Enum.map_join(fields(), ", ", fn {name, _} ->
        ~s("#{name}": #{Jason.encode!(c["expect"][Atom.to_string(name)])})
      end)

    ~s({"name": #{Jason.encode!(c["name"])}, "ops": [#{ops}], ) <>
      ~s("quarantine": #{Jason.encode!(c["quarantine"])}, ) <>
      ~s("frontier": #{Jason.encode!(c["frontier"])}, "expect": {#{expect}}})
  end

  @doc "The committed file, decoded: `\"version\"`, `\"fields\"` and `\"cases\"`."
  @spec read!() :: %{required(String.t()) => term()}
  def read! do
    path() |> File.read!() |> Jason.decode!()
  end

  defp hex(binary), do: Base.encode16(binary, case: :lower)
  defp unhex(string), do: Base.decode16!(string, case: :lower)
end
