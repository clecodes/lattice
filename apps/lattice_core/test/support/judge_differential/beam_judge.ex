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
      case stages(module, kase["replica"], texts, steps()) do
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

  # The production stage functions; a test may replace one to make it fail.
  @doc false
  @spec steps() :: map()
  def steps do
    %{
      deliver: &deliver/2,
      analyze: &Authority.analyze/2,
      state: &Lattice.state/2,
      project: &project_state/3
    }
  end

  @doc """
  Judge the frame texts of one variant with `steps` (see `steps/0`). Returns the document
  without its case and variant names. Each stage adds to the document; a crash names the
  stage that threw and keeps what the stages before it concluded.
  """
  @spec judge_texts(module(), String.t(), [String.t()], map()) :: map()
  def judge_texts(module, replica, texts, steps) do
    case stages(module, replica, texts, steps) do
      {:ok, doc} -> Map.put(doc, "crash", nil)
      {:crash, stage, doc} -> Map.put(doc, "crash", stage)
    end
  end

  defp stages(module, replica, texts, steps) do
    frames = Enum.map(texts, &frame_entry/1)
    ops = for {_entry, {:ok, op}} <- frames, do: op
    doc = %{"frames" => Enum.map(frames, &elem(&1, 0)), "ops" => %{}, "state" => nil}

    with {:ok, log, report} <- guarded("deliver", doc, fn -> steps.deliver.(replica, ops) end),
         doc = %{doc | "ops" => encode_verdicts(delivered(log, report))},
         {:ok, analysis} <- guarded("analyze", doc, fn -> steps.analyze.(module, log) end),
         doc = %{doc | "ops" => encode_verdicts(verdicts(log, report, analysis))},
         {:ok, state} <- guarded("state", doc, fn -> steps.state.(module, log) end),
         {:ok, projected} <-
           guarded("project", doc, fn -> steps.project.(module, state, analysis.holders) end) do
      {:ok, %{doc | "state" => projected}}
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

  # What delivery decided, before any judging: every op the log accepted is `accepted`,
  # and the rest are rejected, structurally quarantined or pending.
  defp delivered(log, report) do
    accepted = log |> Log.ops() |> Map.keys() |> Map.new(&{&1, {"accepted", nil}})
    rejected = Map.new(report.rejected, fn {id, reason} -> {id, {"rejected", reason}} end)
    structural = Map.new(report.quarantined, fn {id, reason} -> {id, {"quarantined", reason}} end)
    pending = Map.new(report.pending, &{&1, {"pending", nil}})

    accepted
    |> Map.merge(pending)
    |> Map.merge(rejected)
    |> Map.merge(structural)
  end

  # Judging replaces `accepted` with `honoured` or `quarantined`.
  defp verdicts(log, report, analysis) do
    log
    |> delivered(report)
    |> Map.new(fn
      {id, {"accepted", nil}} ->
        if MapSet.member?(analysis.quarantine, id),
          do: {id, {"quarantined", Map.get(analysis.reasons, id)}},
          else: {id, {"honoured", nil}}

      other ->
        other
    end)
  end

  defp encode_verdicts(verdicts) do
    Map.new(verdicts, fn {id, {verdict, reason}} ->
      {id, %{"verdict" => verdict, "reason" => reason && Atom.to_string(reason)}}
    end)
  end

  # --- State projection --------------------------------------------------------------

  # Representation table, BEAM side. Each entry changes only the form in which this runtime
  # holds a value, never which value it holds. State fields and role holders are kept in two
  # separate maps (`field` and `holder`), so a field can never be read as a holder.
  @representation %{
    # An Elixir field name may end in `?` (`clerk_locked?`); the TypeScript schema names
    # the same field without it. Elixir naming, not a different field. Two state keys that
    # would share one name are a `project` crash, never merged.
    predicate_suffix: "?",
    # A public key: a holder, or a 32-byte binary in an authority-gated field, is tagged
    # `k` (TypeScript holds the same key as base64 text and tags it `k` too), so a key can
    # only equal a key, never text or other bytes.
    key_bytes: 32
  }

  @doc false
  @spec representation() :: map()
  def representation, do: @representation

  @doc """
  The state projection of `module`'s `state` and the analysis `holders`:
  `%{"field" => %{name => tree}, "holder" => %{role => tree}}`. Every key is kept, nothing
  is filtered by the schema, and a missing key is simply not there. Raises when two keys
  would share one name, and for a key or a value of a kind `tree/1` has no exact form for.
  """
  @spec project_state(module(), map(), map()) :: map()
  def project_state(module, state, holders) do
    gated = for {name, %{kind: :authority}} <- module.__lattice_fields__(), do: name

    fields =
      for {name, value} <- state do
        {state_key(name), if(name in gated, do: key_tree(value), else: tree(value))}
      end

    holders = for {role, pub} <- holders, do: {to_text(role), key_tree(pub)}
    %{"field" => unique(fields), "holder" => unique(holders)}
  end

  defp unique(pairs) do
    map = Map.new(pairs)
    if map_size(map) != length(pairs), do: raise(ArgumentError, "two keys share one name")
    map
  end

  defp key_tree(value) when is_binary(value) and byte_size(value) == @representation.key_bytes,
    do: ["k", Base.encode16(value, case: :lower)]

  defp key_tree(value), do: tree(value)

  defp state_key(name),
    do: name |> to_text() |> String.trim_trailing(@representation.predicate_suffix)

  defp to_text(name) when is_atom(name), do: Atom.to_string(name)
  defp to_text(name) when is_binary(name), do: name
  defp to_text(_name), do: raise(ArgumentError, "a state key that is not a name")

  # Typed tree of a value. A value of any other kind has no exact form here, so it raises
  # and the variant is a `project` crash, as in the TypeScript peer: never a best guess.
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

  def tree(_value), do: raise(ArgumentError, "a value the projection cannot represent")
end
