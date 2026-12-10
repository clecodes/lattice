defmodule JudgeDifferential.BeamJudge do
  @moduledoc """
  The BEAM side of the differential check. It reads the corpus file the same way the
  TypeScript peer does (base64, then the exact JSON text of each frame, parsed with
  `Jason`), judges each case variant with the production stages, and writes one JSON
  Lines report line per variant.

  Stages: parse (`Jason.decode/1`), admit (`Lattice.Carrier.Wire.decode_op/1`), authentic
  (`Lattice.Op.valid?/1`), deliver (`Lattice.Sync.deliver/3`), judge
  (`Lattice.Authority.analyze/2`) and state (`Lattice.state/2`).
  """

  alias JudgeDifferential.Json
  alias Lattice.{Authority, Log, Op, Sync}
  alias Lattice.Carrier.Wire

  @modules %{"matter" => Township.Matter, "space" => Treehouse.Space, "tool" => Toolshed.Tool}

  @doc "Judge every variant of the corpus file at `path`; write lines to `out` and return them."
  @spec judge_file(Path.t(), Path.t() | nil) :: [map()]
  def judge_file(path, out \\ nil) do
    corpus = path |> File.read!() |> Jason.decode!()
    lines = judge_corpus(corpus)
    if out, do: File.write!(out, Enum.map_join(lines, "", &(Json.encode(&1) <> "\n")))
    lines
  end

  @spec judge_corpus(map()) :: [map()]
  def judge_corpus(%{"cases" => cases}) do
    for kase <- cases, variant <- kase["variants"], do: judge_variant(kase, variant)
  end

  # One variant that cannot be read or judged is reported as a crash and never stops the
  # batch behind it.
  defp judge_variant(kase, variant) do
    base = %{"case" => kase["id"], "variant" => variant["name"], "crash" => nil}
    empty = %{"frames" => [], "ops" => %{}, "state" => nil}

    with {:ok, texts} <- decode_frames(variant["frames"]),
         {:ok, module} <- Map.fetch(@modules, kase["profile"]) do
      case stages(module, kase["replica"], texts) do
        {:ok, result} -> Map.merge(base, result)
        {:crash, stage, partial} -> Map.merge(base, Map.put(partial, "crash", stage))
      end
    else
      _ -> Map.merge(base, Map.put(empty, "crash", "corpus"))
    end
  rescue
    _error ->
      %{
        "case" => kase["id"],
        "variant" => variant["name"],
        "crash" => "judge",
        "frames" => [],
        "ops" => %{},
        "state" => nil
      }
  end

  defp decode_frames(frames) when is_list(frames) do
    Enum.reduce_while(frames, {:ok, []}, fn frame, {:ok, acc} ->
      case is_binary(frame) && Base.decode64(frame) do
        {:ok, text} -> {:cont, {:ok, [text | acc]}}
        _ -> {:halt, :error}
      end
    end)
    |> case do
      {:ok, acc} -> {:ok, Enum.reverse(acc)}
      other -> other
    end
  end

  defp decode_frames(_), do: :error

  defp stages(module, replica, texts) do
    frames = Enum.map(texts, &frame_entry/1)
    ops = for {_entry, {:ok, op}} <- frames, do: op
    entries = Enum.map(frames, &elem(&1, 0))
    partial = %{"frames" => entries, "ops" => %{}, "state" => nil}

    with {:ok, log, report} <- guarded("deliver", partial, fn -> deliver(replica, ops) end),
         {:ok, analysis} <- guarded("analyze", partial, fn -> Authority.analyze(module, log) end),
         {:ok, state} <- guarded("state", partial, fn -> project(module, log, analysis) end) do
      {:ok, %{"frames" => entries, "ops" => verdicts(log, report, analysis), "state" => state}}
    end
  end

  defp guarded(stage, partial, fun) do
    {:ok, fun.()} |> unwrap_pair()
  rescue
    _error -> {:crash, stage, partial}
  catch
    _kind, _reason -> {:crash, stage, partial}
  end

  defp unwrap_pair({:ok, {log, report}}), do: {:ok, log, report}
  defp unwrap_pair(other), do: other

  defp deliver(replica, ops) do
    Sync.deliver(Log.new(replica), ops)
  end

  defp frame_entry(text) do
    case Jason.decode(text) do
      {:ok, term} -> admit(term)
      {:error, _} -> {entry(false, false, nil, nil), :error}
    end
  end

  defp admit(term) do
    case Wire.decode_op(term) do
      {:ok, %Op{} = op} -> {entry(true, true, Op.valid?(op), op.id), {:ok, op}}
      {:error, _} -> {entry(true, false, nil, nil), :error}
    end
  end

  defp entry(parse, admit, authentic, id),
    do: %{"parse" => parse, "admit" => admit, "authentic" => authentic, "id" => id}

  defp verdicts(log, report, analysis) do
    rejected = Map.new(report.rejected, fn {id, reason} -> {id, {"rejected", reason}} end)
    structural = Map.new(report.quarantined, fn {id, reason} -> {id, {"quarantined", reason}} end)
    pending = Map.new(report.pending, &{&1, {"pending", nil}})

    held =
      log
      |> Log.ops()
      |> Map.keys()
      |> Map.new(fn id ->
        if MapSet.member?(analysis.quarantine, id),
          do: {id, {"quarantined", Map.get(analysis.reasons, id)}},
          else: {id, {"honoured", nil}}
      end)

    held
    |> Map.merge(pending)
    |> Map.merge(rejected)
    |> Map.merge(structural)
    |> Map.new(fn {id, {verdict, reason}} ->
      {id, %{"verdict" => verdict, "reason" => reason && Atom.to_string(reason)}}
    end)
  end

  # --- State projection --------------------------------------------------------------

  defp project(module, log, analysis) do
    project_state(module, Lattice.state(module, log), analysis.holders)
  end

  @doc """
  The state projection. A field missing from `state`, or a role of the module missing from
  `holders`, is `absent`, which hashes differently from an explicit `nil`.
  """
  @spec project_state(module(), map(), map()) :: map()
  def project_state(module, state, holders) do
    specs = module.__lattice_fields__()

    fields =
      for {name, spec} <- specs, spec.kind in [:crdt, :authority], into: %{} do
        {clean(name), digest(fetched(state, name))}
      end

    roles = for({_name, %{kind: :authority, role: role}} <- specs, do: role) ++ Map.keys(holders)

    holders =
      for role <- Enum.uniq(roles), into: %{} do
        {"holder:" <> Atom.to_string(role), digest(fetched(holders, role))}
      end

    fields = Map.merge(fields, holders)
    %{"digest" => digest(fields |> Enum.sort() |> Enum.map(&Tuple.to_list/1)), "fields" => fields}
  end

  defp fetched(map, key) do
    case Map.fetch(map, key) do
      {:ok, value} -> tree(value)
      :error -> absent()
    end
  end

  @doc "The tree of a value that is not there at all, as opposed to `nil`."
  @spec absent() :: list()
  def absent, do: ["absent"]

  defp clean(name), do: name |> Atom.to_string() |> String.trim_trailing("?")

  defp digest(tree),
    do: :crypto.hash(:sha256, Json.encode(tree)) |> Base.encode16(case: :lower)

  @doc false
  def tree(nil), do: ["a", "nil"]
  def tree(value) when is_boolean(value), do: ["a", Atom.to_string(value)]
  def tree(value) when is_atom(value), do: ["a", Atom.to_string(value)]
  def tree(value) when is_integer(value), do: ["i", Integer.to_string(value)]
  def tree(value) when is_binary(value), do: ["b", Base.encode16(value, case: :lower)]
  def tree(value) when is_list(value), do: ["l", Enum.map(value, &tree/1)]
  def tree(value) when is_tuple(value), do: ["t", value |> Tuple.to_list() |> Enum.map(&tree/1)]

  def tree(%MapSet{} = value),
    do: ["s", value |> MapSet.to_list() |> Enum.map(&tree/1) |> Enum.sort_by(&Json.encode/1)]

  def tree(value) when is_map(value) and not is_struct(value) do
    pairs = Enum.map(value, fn {k, v} -> [tree(k), tree(v)] end)
    ["m", Enum.sort_by(pairs, fn [k, _] -> Json.encode(k) end)]
  end

  def tree(value), do: ["x", inspect(value)]
end
