defmodule JudgeDifferential.Runner do
  @moduledoc """
  Entry point of the differential judge check (`scripts/judge_differential.exs`).

  The BEAM generates the corpus, both runtimes judge the same bytes, and the runner
  compares the two reports, applies the allowlist, prints a summary and returns an exit
  code: 0 when every disagreement is pinned, 1 for a disagreement, count or id set outside
  the allowlist, 2 for a harness failure.

  A disagreement is a record: one case variant, one kind of comparison and one dimension.
  `cross` compares the BEAM and TypeScript reports of the same variant and keeps every
  dimension that differs; `beam_variant` and `peer_variant` compare the base variant with
  another variant inside one runtime. Records of one kind never hide records of another.

  The summary holds only class labels, kinds, dimensions, counts, digests and case ids.
  Case ids go to `detail.json` in the run's own directory, whose path the summary prints;
  the workflow does not upload it.
  """

  alias JudgeDifferential.{BeamJudge, Corpus, Json, PlantedPeer}

  @dimensions ~w(crash decode verdict reason state)
  @kinds ~w(cross beam_variant peer_variant)
  @peer_timeout 600_000
  @here __DIR__
  @repo Path.expand("../../../../..", @here)
  @client Path.join(@repo, "clients/lattice-client")

  # The BEAM outcomes each odd class is built to reach at its odd op.
  @declared %{
    "text" => ~w(refused quarantined honoured),
    "uint" => ~w(refused quarantined honoured),
    "arity" => ~w(quarantined honoured),
    "deps" => ~w(honoured),
    "map" => ~w(quarantined honoured),
    "delegation" => ~w(refused quarantined honoured),
    "cap" => ~w(quarantined honoured),
    "genesis" => ~w(quarantined honoured)
  }

  @spec declared() :: map()
  def declared, do: @declared

  @doc "Run with command-line style `argv`. Returns `{exit_code, output_lines}`."
  @spec run([String.t()]) :: {0 | 1 | 2, [String.t()]}
  def run(argv) do
    opts = parse(argv)
    out_dir = opts |> out_dir() |> Path.expand()
    work = work_dir(out_dir)

    seeds = Enum.uniq(opts[:seeds] || load_seeds().seeds)
    filtered = opts[:class] != nil or opts[:case] != nil

    built =
      Corpus.build(seeds,
        classes: opts[:class],
        case: opts[:case],
        planted: opts[:peer] == "planted"
      )

    fixed = fixed_corpus(opts)

    # The recorded digests cover each seed's cases before duplicates are dropped, so a
    # seed run alone still matches its digest.
    digests = digest_report(built, fixed, seeds, opts, filtered)
    {corpus, dropped} = Corpus.dedupe(built)

    corpus_path = Path.join(work, "corpus.json")
    File.write!(corpus_path, Corpus.encode(corpus))

    beam = BeamJudge.judge_file(corpus_path, Path.join(work, "beam.jsonl"))
    {peer, peer_status} = peer_lines(opts, corpus_path, beam, Path.join(work, "peer.jsonl"))
    {chain_beam, chain_peer, chain_status} = chain_lines(fixed, opts, work)

    {beam, beam_bad} = checked("BEAM", corpus, beam)
    {peer, peer_bad} = checked("peer", corpus, peer)
    {chain_beam, chain_beam_bad} = checked("chain BEAM", fixed, chain_beam)
    {chain_peer, chain_peer_bad} = checked("chain peer", fixed, chain_peer)

    result = compare(corpus, beam, peer)
    chain_result = if fixed, do: compare(fixed, chain_beam, chain_peer), else: empty_result()
    result = merge_results(result, chain_result)

    peer_problems =
      Enum.reject([peer_status, chain_status], &(&1 == :ok)) ++
        beam_bad ++ peer_bad ++ chain_beam_bad ++ chain_peer_bad

    verdict =
      if opts[:case] != nil,
        do: decide_case(result, peer_problems),
        else: decide(result, opts, digests, filtered, peer_problems)

    detail_path = Path.join(work, "detail.json")
    write_atomically(detail_path, Json.encode(detail(result, verdict, corpus, dropped)))
    lines = summary(result, verdict, digests, corpus, dropped, opts) ++ ["detail #{detail_path}"]
    {verdict.exit, lines ++ ["exit #{verdict.exit}"]}
  end

  @doc "Run and print; used by the script. Returns the exit code."
  @spec main([String.t()]) :: 0 | 1 | 2
  def main(argv) do
    {code, lines} = run(argv)
    Enum.each(lines, &IO.puts/1)
    code
  end

  @doc "SHA-256 hex over the sorted record ids of one bucket, one id per line."
  @spec ids_digest([String.t()]) :: String.t()
  def ids_digest(ids) do
    ids
    |> Enum.sort()
    |> Enum.join("\n")
    |> then(&:crypto.hash(:sha256, &1))
    |> Base.encode16(case: :lower)
  end

  # --- Options and files -------------------------------------------------------------

  defp parse(argv) do
    {opts, _rest, _invalid} =
      OptionParser.parse(argv,
        strict: [
          seeds: :string,
          class: :string,
          case: :string,
          known: :string,
          out: :string,
          peer: :string,
          node: :string
        ]
      )

    opts
    |> Keyword.update(:seeds, nil, fn s ->
      s |> String.split(",") |> Enum.map(&String.to_integer/1) |> Enum.uniq()
    end)
    |> Keyword.update(:class, nil, &String.split(&1, ","))
    |> Keyword.put_new(:peer, "node")
  end

  defp out_dir(opts) do
    opts[:out] ||
      Path.join(System.tmp_dir!(), "judge-differential-#{unique_suffix()}")
  end

  # Not repeated across fresh BEAMs: `System.unique_integer/1` restarts at a low counter.
  defp unique_suffix do
    "#{System.pid()}-#{System.os_time(:microsecond)}-#{System.unique_integer([:positive])}"
  end

  # Every run works and writes its detail in a directory of its own below the output
  # directory, so two runs that share `--out` never replace each other's files.
  defp work_dir(out_dir) do
    File.mkdir_p!(out_dir)
    work = Path.join(out_dir, "run-#{unique_suffix()}")
    File.mkdir!(work)
    work
  end

  defp write_atomically(path, bytes) do
    tmp = path <> ".#{unique_suffix()}.tmp"
    File.write!(tmp, bytes)
    File.rename!(tmp, path)
  end

  # The fixed cases: `chain` runs by default with the Node peer, and both `chain` and
  # `custody` run whenever they are asked for. A case id and a class list must both match.
  defp fixed_corpus(opts) do
    selected = fn kind -> opts[:class] == nil or "#{kind}" in opts[:class] end

    kinds =
      cond do
        opts[:case] != nil ->
          for kind <- [:chain, :custody],
              String.starts_with?(opts[:case], "#{kind}/"),
              selected.(kind),
              do: kind

        opts[:class] != nil ->
          for kind <- [:chain, :custody], selected.(kind), do: kind

        opts[:peer] == "node" ->
          [:chain]

        true ->
          []
      end

    if kinds == [], do: nil, else: Corpus.build_fixed(kinds, opts[:case])
  end

  defp load_seeds do
    path = Path.join(@here, "seeds.json")

    if File.exists?(path) do
      data = path |> File.read!() |> Jason.decode!()
      %{seeds: data["seeds"], digests: data["digests"] || %{}}
    else
      %{seeds: [101, 202, 303, 404, 505, 606, 707, 808], digests: %{}}
    end
  end

  # Returns `{entries, problems}`. An entry that does not have exactly the pin fields is a
  # harness failure, never a pin.
  defp load_known(nil), do: load_known(Path.join(@here, "known.json"))
  defp load_known("none"), do: {[], []}

  defp load_known(path) do
    with true <- File.exists?(path),
         {:ok, entries} when is_list(entries) <- path |> File.read!() |> Jason.decode() do
      bad = Enum.reject(entries, &pin?/1)
      keys = entries |> Enum.filter(&pin?/1) |> Enum.map(&pin_key/1)
      repeated = length(keys) - length(Enum.uniq(keys))

      problems =
        if(bad == [], do: [], else: ["allowlist has #{length(bad)} malformed entries"]) ++
          if repeated == 0, do: [], else: ["allowlist repeats #{repeated} buckets"]

      {Enum.filter(entries, &pin?/1), problems}
    else
      false -> {[], []}
      _ -> {[], ["allowlist does not decode as a list"]}
    end
  end

  defp pin?(%{"class" => c, "kind" => k, "dimension" => d, "row" => r} = entry)
       when is_binary(c) and k in @kinds and d in @dimensions and is_integer(r) do
    map_size(entry) == 6 and is_integer(entry["records"]) and entry["records"] > 0 and
      is_binary(entry["ids_sha256"]) and String.match?(entry["ids_sha256"], ~r/\A[0-9a-f]{64}\z/)
  end

  defp pin?(_), do: false

  defp pin_key(entry), do: {entry["class"], entry["kind"], entry["dimension"]}

  # --- Peers -------------------------------------------------------------------------

  # Returns `{report lines, :ok | problem text}`. A peer that did not exit cleanly is a
  # harness failure even when its report is complete.
  defp peer_lines(opts, corpus_path, beam, out_path) do
    case opts[:peer] do
      "beam" -> {BeamJudge.judge_file(corpus_path, out_path), :ok}
      "planted" -> {PlantedPeer.transform(beam), :ok}
      "node" -> run_node(opts[:node], corpus_path, out_path)
    end
  end

  defp chain_lines(nil, _opts, _work), do: {[], [], :ok}

  defp chain_lines(chain, opts, work) do
    path = Path.join(work, "chain.json")
    File.write!(path, Corpus.encode(chain))
    beam = BeamJudge.judge_file(path, Path.join(work, "chain-beam.jsonl"))
    {peer, status} = peer_lines(opts, path, beam, Path.join(work, "chain-peer.jsonl"))
    {beam, peer, status}
  end

  defp run_node(node_path, corpus_path, out_path) do
    File.rm(out_path)
    node = node_path || System.find_executable("node")

    if node == nil do
      {{[], []}, "peer did not start: node is not on PATH"}
    else
      port =
        Port.open({:spawn_executable, node}, [
          :binary,
          :exit_status,
          :stderr_to_stdout,
          {:cd, @client},
          {:args,
           ["--import", "tsx", "test/support/judge_differential_peer.ts", corpus_path, out_path]}
        ])

      os_pid =
        case Port.info(port, :os_pid) do
          {:os_pid, pid} -> pid
          _ -> nil
        end

      status = await_port(port, os_pid, System.monotonic_time(:millisecond) + @peer_timeout)
      problem = if status == 0, do: :ok, else: "peer exited with status #{inspect(status)}"
      {read_lines(out_path), problem}
    end
  end

  # The deadline is fixed when the peer starts and checked on every pass, so output
  # already queued from a wedged peer cannot carry the loop past it.
  defp await_port(port, os_pid, deadline) do
    remaining = deadline - System.monotonic_time(:millisecond)

    if remaining <= 0 do
      stop_port(port, os_pid)
    else
      receive do
        {^port, {:data, _}} ->
          await_port(port, os_pid, deadline)

        {^port, {:exit_status, status}} ->
          status
      after
        remaining -> stop_port(port, os_pid)
      end
    end
  end

  defp stop_port(port, os_pid) do
    if os_pid, do: System.cmd("kill", [Integer.to_string(os_pid)])

    try do
      Port.close(port)
    rescue
      ArgumentError -> :ok
    end

    :timeout
  end

  @doc """
  Read a JSON Lines report. Returns `{lines, problems}`: a line that does not decode, and a
  last line with no newline after it (the peer stopped while writing it), are problems that
  fail the run as a harness failure. The complete lines before them are still returned.
  """
  @spec read_lines(Path.t()) :: {[map()], [String.t()]}
  def read_lines(path) do
    if File.exists?(path) do
      bytes = File.read!(path)
      cut = if bytes != "" and not String.ends_with?(bytes, "\n"), do: 1, else: 0

      {lines, bad} =
        bytes
        |> String.split("\n")
        |> Enum.reject(&(&1 == ""))
        |> Enum.reduce({[], 0}, fn line, {acc, bad} ->
          case Jason.decode(line) do
            {:ok, decoded} -> {[decoded | acc], bad}
            _ -> {acc, bad + 1}
          end
        end)

      problems =
        if(bad > 0, do: ["#{bad} report lines do not decode"], else: []) ++
          if cut > 0, do: ["the report ends inside a line"], else: []

      {Enum.reverse(lines), problems}
    else
      {[], []}
    end
  end

  # Every line must have the report shape and name a variant of the corpus once, and every
  # variant of the corpus must have a line. Anything else is a harness failure: a pin can
  # never absorb an incomplete or malformed report.
  defp checked(_label, nil, _report), do: {[], []}

  defp checked(label, corpus, report) do
    {lines, read_problems} =
      case report do
        {lines, problems} -> {lines, problems}
        lines when is_list(lines) -> {lines, []}
      end

    expected =
      for kase <- corpus["cases"], variant <- kase["variants"], into: MapSet.new() do
        {kase["id"], variant["name"]}
      end

    {good, malformed} = Enum.split_with(lines, &line?/1)
    keys = Enum.map(good, &{&1["case"], &1["variant"]})
    unknown = Enum.count(keys, &(not MapSet.member?(expected, &1)))
    repeated = length(keys) - length(Enum.uniq(keys))
    missing = MapSet.size(MapSet.difference(expected, MapSet.new(keys)))

    problems =
      Enum.map(read_problems, &"#{label} report: #{&1}") ++
        count_problem(label, length(malformed), "lines without the report shape") ++
        count_problem(label, unknown, "lines for no variant of the corpus") ++
        count_problem(label, repeated, "repeated variant lines") ++
        count_problem(label, missing, "variants with no line")

    {good, problems}
  end

  defp count_problem(_label, 0, _what), do: []
  defp count_problem(label, n, what), do: ["#{label} report: #{n} #{what}"]

  defp line?(%{"case" => c, "variant" => v, "frames" => frames, "ops" => ops} = line)
       when is_binary(c) and is_binary(v) and is_list(frames) and is_map(ops) do
    (line["crash"] == nil or is_binary(line["crash"])) and Enum.all?(frames, &frame_entry?/1) and
      Enum.all?(ops, &op_entry?/1) and state?(line["state"])
  end

  defp line?(_), do: false

  defp frame_entry?(%{"parse" => p, "admit" => a, "authentic" => au, "id" => id})
       when is_boolean(p) and is_boolean(a),
       do: (is_boolean(au) or au == nil) and (is_binary(id) or id == nil)

  defp frame_entry?(_), do: false

  defp op_entry?({id, %{"verdict" => v} = entry}) when is_binary(id) and is_binary(v),
    do: entry["reason"] == nil or is_binary(entry["reason"])

  defp op_entry?(_), do: false

  defp state?(nil), do: true

  defp state?(%{"digest" => d, "fields" => fields}) when is_binary(d) and is_map(fields),
    do: Enum.all?(fields, fn {k, v} -> is_binary(k) and is_binary(v) end)

  defp state?(_), do: false

  # --- Comparison --------------------------------------------------------------------

  defp empty_result, do: %{cases: %{}, reach: %{}, records: []}

  defp merge_results(a, b) do
    %{
      cases: Map.merge(a.cases, b.cases),
      reach:
        Map.merge(a.reach, b.reach, fn _k, x, y -> Map.merge(x, y, fn _, p, q -> p + q end) end),
      records: a.records ++ b.records
    }
  end

  defp compare(%{"cases" => cases}, beam, peer) do
    beam_by = index(beam)
    peer_by = index(peer)

    Enum.reduce(cases, empty_result(), fn kase, acc ->
      records = case_records(kase, beam_by, peer_by)
      cases = Map.update(acc.cases, kase["class"], 1, &(&1 + 1))
      acc = %{acc | cases: cases, records: acc.records ++ records}
      reach(acc, kase, beam_by)
    end)
  end

  defp index(lines), do: Map.new(lines, &{{&1["case"], &1["variant"]}, &1})

  defp case_records(kase, beam_by, peer_by) do
    id = kase["id"]
    names = Enum.map(kase["variants"], & &1["name"])
    base = hd(names)

    across =
      for name <- names,
          dim <- runtime_dimensions(beam_by[{id, name}], peer_by[{id, name}]),
          do: {name, "cross", dim}

    within =
      for name <- tl(names),
          {side, kind} <- [{beam_by, "beam_variant"}, {peer_by, "peer_variant"}],
          dim <- within_dimensions(side[{id, base}], side[{id, name}]),
          do: {name, kind, dim}

    for {variant, kind, dim} <- across ++ within do
      %{
        "case" => id,
        "class" => kase["class"],
        "variant" => variant,
        "kind" => kind,
        "dimension" => dim
      }
    end
  end

  # Every dimension that differs is kept. A crash, or a variant missing from either report,
  # leaves nothing else to compare.
  defp runtime_dimensions(nil, _peer), do: ["crash"]
  defp runtime_dimensions(_beam, nil), do: ["crash"]

  defp runtime_dimensions(beam, peer) do
    if beam["crash"] != nil or peer["crash"] != nil do
      ["crash"]
    else
      [
        {"decode", frame_keys(beam) != frame_keys(peer)},
        {"verdict", verdicts(beam) != verdicts(peer)},
        {"reason", reasons(beam) != reasons(peer)},
        {"state", beam["state"] != peer["state"]}
      ]
      |> Enum.filter(&elem(&1, 1))
      |> Enum.map(&elem(&1, 0))
    end
  end

  # A wire variant keeps every op id, so inside one runtime it must not change a verdict,
  # a reason or the state.
  defp within_dimensions(nil, _), do: []
  defp within_dimensions(_, nil), do: ["crash"]

  defp within_dimensions(base, other) do
    if base["crash"] != other["crash"] do
      ["crash"]
    else
      [
        {"verdict", verdicts(base) != verdicts(other)},
        {"reason", reasons(base) != reasons(other)},
        {"state", base["state"] != other["state"]}
      ]
      |> Enum.filter(&elem(&1, 1))
      |> Enum.map(&elem(&1, 0))
    end
  end

  defp frame_keys(line),
    do: Enum.map(line["frames"], &{&1["parse"], &1["admit"], &1["authentic"], &1["id"]})

  defp verdicts(line), do: Map.new(line["ops"], fn {id, v} -> {id, v["verdict"]} end)
  defp reasons(line), do: Map.new(line["ops"], fn {id, v} -> {id, v["reason"]} end)

  defp reach(acc, %{"class" => class} = kase, beam_by)
       when class not in ["baseline", "planted", "custody"] do
    outcome =
      with line when not is_nil(line) <- beam_by[{kase["id"], "base"}],
           [index] <- kase["odd"],
           entry when not is_nil(entry) <- Enum.at(line["frames"] || [], index) do
        outcome(line, entry)
      else
        _ -> nil
      end

    case outcome do
      nil ->
        acc

      name ->
        %{
          acc
          | reach:
              update_in(
                acc.reach,
                [Access.key(class, %{}), Access.key(name, 0)],
                &((&1 || 0) + 1)
              )
        }
    end
  end

  defp reach(acc, _kase, _beam_by), do: acc

  defp outcome(_line, %{"admit" => false}), do: "refused"

  defp outcome(line, %{"id" => id}) do
    case get_in(line, ["ops", id, "verdict"]) do
      "honoured" -> "honoured"
      "quarantined" -> "quarantined"
      other -> other
    end
  end

  defp record_id(record), do: "#{record["case"]}:#{record["variant"]}"

  defp buckets(records) do
    records
    |> Enum.group_by(&{&1["class"], &1["kind"], &1["dimension"]}, &record_id/1)
    |> Map.new(fn {key, ids} -> {key, Enum.sort(ids)} end)
  end

  # --- Decision ----------------------------------------------------------------------

  # A single case is a replay: the allowlist is not consulted, and any cross-runtime
  # record fails it.
  defp decide_case(result, peer_problems) do
    harness = baseline_failures(result) ++ empty_failures(result) ++ peer_problems
    cross = Enum.count(result.records, &(&1["kind"] == "cross"))

    exit =
      cond do
        harness != [] -> 2
        cross > 0 -> 1
        true -> 0
      end

    %{exit: exit, mode: :case, cross: cross, harness: harness}
  end

  defp decide(result, opts, digests, filtered, peer_problems) do
    {known, known_problems} = load_known(opts[:known])

    # With `--class`, only the selected classes' pins are checked; `--peer planted` selects
    # the `planted` class as well.
    selected = (opts[:class] || []) ++ if(opts[:peer] == "planted", do: ["planted"], else: [])
    known = if opts[:class], do: Enum.filter(known, &(&1["class"] in selected)), else: known

    pinned = Map.new(known, &{pin_key(&1), &1})
    found = buckets(result.records)

    unpinned = for {k, ids} <- found, not Map.has_key?(pinned, k), do: {k, length(ids)}

    wrong =
      for {k, ids} <- found,
          p = pinned[k],
          p["records"] != length(ids) or p["ids_sha256"] != ids_digest(ids),
          do: {k, length(ids), p["records"]}

    stale = for {k, _} <- pinned, not Map.has_key?(found, k), do: k

    harness =
      baseline_failures(result) ++
        reach_failures(result, filtered) ++
        digest_failures(digests) ++
        empty_failures(result) ++ known_problems ++ peer_problems

    exit =
      cond do
        harness != [] -> 2
        unpinned != [] or wrong != [] or stale != [] -> 1
        true -> 0
      end

    %{
      exit: exit,
      mode: :pinned,
      pinned: pinned,
      unpinned: Enum.sort(unpinned),
      wrong: Enum.sort(wrong),
      stale: Enum.sort(stale),
      harness: harness
    }
  end

  defp baseline_failures(result) do
    result.records
    |> Enum.filter(&(&1["class"] == "baseline"))
    |> Enum.frequencies_by(&{&1["kind"], &1["dimension"]})
    |> Enum.sort()
    |> Enum.map(fn {{kind, dim}, n} -> "baseline disagreement #{kind} #{dim}: #{n} records" end)
  end

  defp reach_failures(_result, true), do: []

  defp reach_failures(result, false) do
    for {class, outcomes} <- @declared,
        Map.has_key?(result.cases, class),
        name <- outcomes,
        get_in(result.reach, [class, name]) in [nil, 0],
        do: "class #{class} reaches no #{name} outcome"
  end

  defp empty_failures(%{cases: cases}) when map_size(cases) == 0, do: ["no cases were selected"]
  defp empty_failures(_), do: []

  defp digest_failures(%{mismatch: mismatch}),
    do: Enum.map(mismatch, &"corpus digest differs for #{&1}")

  defp chain_digest?(nil), do: false

  defp chain_digest?(%{"cases" => cases}),
    do: Enum.any?(cases, &String.starts_with?(&1["id"], "chain/"))

  defp digest_report(corpus, chain, seeds, opts, filtered) do
    recorded = load_seeds().digests

    labels =
      Enum.map(seeds, &Integer.to_string/1) ++
        if(chain_digest?(chain), do: ["chain"], else: [])

    computed =
      for label <- labels, into: %{} do
        source = if label == "chain", do: chain, else: corpus
        {label, Corpus.digest(source, label)}
      end

    mismatch =
      if filtered or opts[:peer] == "planted" or (opts[:seeds] != nil and recorded == %{}),
        do: [],
        else: for({label, d} <- computed, recorded[label] != nil, recorded[label] != d, do: label)

    %{computed: computed, mismatch: mismatch}
  end

  # --- Output ------------------------------------------------------------------------

  defp summary(result, verdict, digests, corpus, dropped, opts) do
    class_lines(result) ++
      corpus_lines(corpus, dropped) ++
      record_lines(result, verdict, opts) ++
      reach_lines(result) ++
      digest_lines(digests) ++ problem_lines(verdict)
  end

  defp class_lines(result) do
    by_class = Enum.group_by(result.records, & &1["class"], & &1["case"])

    for {class, total} <- Enum.sort(result.cases) do
      bad = by_class |> Map.get(class, []) |> Enum.uniq() |> length()
      "class #{class}: #{total} cases, #{bad} disagreements"
    end
  end

  defp corpus_lines(corpus, dropped) do
    skipped =
      for {class, n} <- Enum.sort(Map.get(corpus, "skipped", %{})),
          do: "corpus skipped class=#{class} slots=#{n} (mutation not applied)"

    skipped ++ ["corpus duplicates dropped=#{length(dropped)}"]
  end

  defp record_lines(result, %{mode: :case} = verdict, opts) do
    records =
      result.records
      |> Enum.sort_by(&{&1["case"], &1["variant"], &1["kind"], &1["dimension"]})
      |> Enum.map(fn r ->
        "record case=#{r["case"]} variant=#{r["variant"]} kind=#{r["kind"]} " <>
          "dimension=#{r["dimension"]}"
      end)

    tail =
      if verdict.cross == 0,
        do: "case #{opts[:case]}: no cross-runtime disagreement (allowlist not consulted)",
        else:
          "case #{opts[:case]}: #{verdict.cross} cross-runtime disagreements " <>
            "(allowlist not consulted)"

    records ++ [tail]
  end

  defp record_lines(result, verdict, _opts) do
    bad =
      MapSet.new(
        Enum.map(verdict.unpinned, &elem(&1, 0)) ++ Enum.map(verdict.wrong, &elem(&1, 0))
      )

    for {{class, kind, dim} = key, ids} <- Enum.sort(buckets(result.records)) do
      status =
        case verdict.pinned[key] do
          nil -> "unpinned"
          pin -> "pinned row #{pin["row"]}"
        end

      line =
        "disagreement class=#{class} kind=#{kind} dimension=#{dim} records=#{length(ids)} " <>
          status

      if MapSet.member?(bad, key), do: [line | record_id_lines(ids)], else: [line]
    end
    |> List.flatten()
  end

  defp reach_lines(result) do
    for {class, outcomes} <- Enum.sort(result.reach) do
      "reach class=#{class} " <>
        Enum.map_join(Enum.sort(outcomes), " ", fn {k, v} -> "#{k}=#{v}" end)
    end
  end

  defp digest_lines(digests),
    do: for({label, d} <- Enum.sort(digests.computed), do: "digest #{label} #{d}")

  defp problem_lines(%{mode: :case} = verdict), do: Enum.map(verdict.harness, &"harness: #{&1}")

  defp problem_lines(verdict) do
    Enum.map(verdict.unpinned, fn {{c, k, d}, n} -> "unpinned: #{c} #{k} #{d} #{n}" end) ++
      Enum.map(verdict.wrong, fn {{c, k, d}, n, want} ->
        "pin mismatch: #{c} #{k} #{d} found #{n} records pinned #{want}, or another id set"
      end) ++
      Enum.map(verdict.stale, fn {c, k, d} -> "stale entry: #{c} #{k} #{d}" end) ++
      Enum.map(verdict.harness, &"harness: #{&1}")
  end

  # Record ids only (case id and variant): a case is reproduced from its id, and the id
  # names no input.
  defp record_id_lines(ids) do
    shown = Enum.take(ids, 100)
    more = length(ids) - length(shown)

    Enum.map(shown, &"  record #{&1}") ++ if(more > 0, do: ["  (and #{more} more)"], else: [])
  end

  defp detail(result, verdict, corpus, dropped) do
    %{
      "buckets" =>
        for {{c, k, d}, ids} <- Enum.sort(buckets(result.records)) do
          %{
            "class" => c,
            "kind" => k,
            "dimension" => d,
            "records" => length(ids),
            "ids_sha256" => ids_digest(ids),
            "ids" => ids
          }
        end,
      "records" =>
        Enum.sort_by(result.records, &{&1["case"], &1["variant"], &1["kind"], &1["dimension"]}),
      "skipped" => Map.get(corpus, "skipped", %{}),
      "dropped" => dropped,
      "harness" => verdict.harness
    }
  end
end
