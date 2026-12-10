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
        {:ok, doc} -> Map.merge(base, doc)
        {:crash, stage, doc} -> Map.merge(base, Map.put(doc, "crash", stage))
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

  # Each stage adds to the document; a crash keeps what the stages before it concluded.
  defp stages(module, replica, texts) do
    frames = Enum.map(texts, &frame_entry/1)
    ops = for {_entry, {:ok, op}} <- frames, do: op
    doc = %{"frames" => Enum.map(frames, &elem(&1, 0)), "ops" => %{}, "state" => nil}

    with {:ok, log, report} <- guarded("deliver", doc, fn -> deliver(replica, ops) end),
         doc = %{doc | "ops" => encode_verdicts(delivered(report))},
         {:ok, analysis} <- guarded("analyze", doc, fn -> Authority.analyze(module, log) end),
         doc = %{doc | "ops" => encode_verdicts(verdicts(log, report, analysis))},
         {:ok, state} <- guarded("state", doc, fn -> project(module, log, analysis) end) do
      {:ok, %{doc | "state" => state}}
    end
  end

  defp guarded(stage, doc, fun) do
    {:ok, fun.()} |> unwrap_pair()
  rescue
    _error -> {:crash, stage, doc}
  catch
    _kind, _reason -> {:crash, stage, doc}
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

  # The verdicts the log decided on delivery, before any judging.
  defp delivered(report) do
    rejected = Map.new(report.rejected, fn {id, reason} -> {id, {"rejected", reason}} end)
    structural = Map.new(report.quarantined, fn {id, reason} -> {id, {"quarantined", reason}} end)
    pending = Map.new(report.pending, &{&1, {"pending", nil}})

    pending
    |> Map.merge(rejected)
    |> Map.merge(structural)
  end

  defp verdicts(log, report, analysis) do
    log
    |> Log.ops()
    |> Map.keys()
    |> Map.new(fn id ->
      if MapSet.member?(analysis.quarantine, id),
        do: {id, {"quarantined", Map.get(analysis.reasons, id)}},
        else: {id, {"honoured", nil}}
    end)
    |> Map.merge(delivered(report))
  end

  defp encode_verdicts(verdicts) do
    Map.new(verdicts, fn {id, {verdict, reason}} ->
      {id, %{"verdict" => verdict, "reason" => reason && Atom.to_string(reason)}}
    end)
  end

  # --- State projection --------------------------------------------------------------

  defp project(module, log, analysis) do
    project_state(Lattice.state(module, log), analysis.holders)
  end

  # Representation table, BEAM side. Each entry turns a BEAM name into the name the
  # TypeScript projection uses for the same value; the values themselves are not changed.
  # Every other key of the state map passes through under its own name, so a field only
  # one runtime has shows as a difference.
  @representation %{
    # An Elixir field name may end in `?` (`clerk_locked?`); the TypeScript schema names
    # the same field without it. Elixir naming, not a different field.
    predicate_suffix: "?",
    # The BEAM keeps each role's holder in the authority analysis, not in the state map;
    # TypeScript keeps it in the state under the schema's authority field. Both are
    # emitted as `holder:<role>`. Where a holder is kept, not what it is.
    holder_prefix: "holder:"
  }

  @doc false
  @spec representation() :: map()
  def representation, do: @representation

  @doc """
  The state projection: every key of `state` and every role in `holders`, each value as a
  typed tree. Nothing is filtered by a schema, and a missing key is simply not there.
  """
  @spec project_state(map(), map()) :: map()
  def project_state(state, holders) do
    fields = Map.new(state, fn {name, value} -> {state_key(name), tree(value)} end)

    holders =
      Map.new(holders, fn {role, pub} ->
        {@representation.holder_prefix <> to_text(role), tree(pub)}
      end)

    Map.merge(fields, holders)
  end

  defp state_key(name),
    do: name |> to_text() |> String.trim_trailing(@representation.predicate_suffix)

  defp to_text(name) when is_atom(name), do: Atom.to_string(name)
  defp to_text(name) when is_binary(name), do: name
  defp to_text(name), do: inspect(name)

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
