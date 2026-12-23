defmodule JudgeDifferential.Runner do
  @moduledoc """
  Entry point of the differential judge check (`scripts/judge_differential.exs`).

  The BEAM generates the corpus, both runtimes judge the same bytes, and the runner
  compares the two reports, applies the allowlist, prints a summary and returns an exit
  code: 0 when every disagreement is pinned, 1 for a disagreement, count or pinned document
  digest outside the allowlist, 2 for a harness failure.

  Each judge writes one document per case variant holding everything it concluded: the
  decode result of each frame, each op's verdict and reason, the materialized state, and
  the stage that crashed, if one did (the stages before a crash stay in the document). Two
  documents agree when their SHA-256 digests are equal; nothing else decides agreement.

  A disagreement is a record: one case variant and one kind of comparison. `cross` compares
  the BEAM and TypeScript documents of the same variant; `beam_variant` and `peer_variant`
  compare the base variant's document with another variant's inside one runtime. Each
  record carries both document digests, and a label naming the parts that differ (`crash`,
  `decode`, `verdict`, `reason`, `state`), which is computed afterwards for the summary.

  What this tool does not compare, so a green run says nothing about it:

    * the decoded operation's content (the document holds each frame's decode result and
      id, not the term each runtime decoded);
    * why a frame is not authentic: a hash mismatch, a bad signature and a verifier that
      threw all appear as `authentic: false`;
    * the authority side tables (`holder_epochs`, `policies`, `audit`, `requests`);
    * the materializer's winners and canonical order;
    * ops that do not depend on an op only one runtime admits: every later op of a case waits
      for the odd op, so where one runtime refuses it, the later ones are pending there;
    * the state an op wrote when a later op of the same case overwrites it.

  The summary holds only class labels, kinds, labels, counts, digests and case ids.
  Case ids go to `detail.json` in the run's own directory, whose path the summary prints;
  the workflow does not upload it.
  """

  alias JudgeDifferential.{BeamJudge, Corpus, Json, PlantedPeer}

  @line_keys ~w(case crash frames ops state variant)
  @frame_keys ~w(admit authentic id parse)
  @op_keys ~w(reason verdict)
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

  @doc """
  Run with command-line style `argv`. Returns `{exit_code, output_lines}`. `clock` gives the
  milliseconds the peer's deadline is measured in; a test passes its own. An argument that is
  not understood is a harness failure and nothing is judged: a mistyped option must not run
  as the default.
  """
  @spec run([String.t()], (-> integer())) :: {0 | 1 | 2, [String.t()]}
  def run(argv, clock \\ fn -> System.monotonic_time(:millisecond) end) do
    case parse(argv) do
      {opts, []} -> run_checked(Keyword.put(opts, :clock, clock))
      {_opts, problems} -> {2, Enum.map(problems, &"harness: #{&1}") ++ ["exit 2"]}
    end
  end

  defp run_checked(opts) do
    out_dir = opts |> out_dir() |> Path.expand()
    work = work_dir(out_dir)

    seeds = Enum.uniq(opts[:seeds] || case_seeds(opts[:case]) || load_seeds().seeds)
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
        do: decide_case(result, opts[:case], peer_problems),
        else: decide(result, opts, digests, filtered, peer_problems)

    detail_path = Path.join(work, "detail.json")
    write_atomically(detail_path, Json.encode(detail(result, verdict, corpus, dropped)))
    lines = summary(result, verdict, digests, corpus, dropped) ++ ["detail #{detail_path}"]
    {verdict.exit, lines ++ ["exit #{verdict.exit}"]}
  end

  @doc "Run and print; used by the script. Returns the exit code."
  @spec main([String.t()]) :: 0 | 1 | 2
  def main(argv) do
    {code, lines} = run(argv)
    Enum.each(lines, &IO.puts/1)
    code
  end

  @doc """
  The pin digest of one bucket: SHA-256 hex over its entries sorted, each entry
  `"<record id> <digest a> <digest b>"`, one per line with no newline after the last.
  """
  @spec pin_digest([{String.t(), String.t(), String.t()}]) :: String.t()
  def pin_digest(entries) do
    entries
    |> Enum.map(fn {id, a, b} -> "#{id} #{a} #{b}" end)
    |> Enum.sort()
    |> Enum.join("\n")
    |> sha256()
  end

  @doc "The digest of a document: everything in it except the case and variant names."
  @spec document_digest(map()) :: String.t()
  def document_digest(line),
    do: line |> Map.drop(["case", "variant"]) |> Json.encode() |> sha256()

  defp sha256(bytes), do: :crypto.hash(:sha256, bytes) |> Base.encode16(case: :lower)

  # --- Options and files -------------------------------------------------------------

  # Returns `{opts, problems}`.
  defp parse(argv) do
    {opts, rest, invalid} =
      OptionParser.parse(argv,
        strict: [
          seeds: [:string, :keep],
          class: [:string, :keep],
          case: [:string, :keep],
          known: [:string, :keep],
          out: [:string, :keep],
          peer: [:string, :keep],
          node: [:string, :keep]
        ]
      )

    keys = Keyword.keys(opts)

    problems =
      Enum.map(invalid, fn {name, _value} -> "option #{name} is unknown or has no value" end) ++
        Enum.map(rest, &"argument #{&1} is not an option") ++
        Enum.map(Enum.uniq(keys -- Enum.uniq(keys)), &"option --#{&1} is given twice") ++
        Enum.flat_map(opts, &value_problems/1)

    if problems == [], do: {values(opts), []}, else: {opts, problems}
  end

  defp values(opts) do
    opts
    |> Keyword.update(:seeds, nil, fn s ->
      s |> String.split(",") |> Enum.map(&String.to_integer/1) |> Enum.uniq()
    end)
    |> Keyword.update(:class, nil, &String.split(&1, ","))
    |> Keyword.put_new(:peer, "node")
  end

  defp value_problems({:seeds, text}) do
    for part <- String.split(text, ","),
        not match?({_, ""}, Integer.parse(part)),
        do: "--seeds: #{inspect(part)} is not an integer"
  end

  defp value_problems({:class, text}) do
    known = Corpus.classes() ++ ~w(chain custody planted)

    for part <- String.split(text, ","),
        part not in known,
        do: "--class: no class #{inspect(part)}"
  end

  defp value_problems({:peer, peer}) when peer not in ~w(node planted beam),
    do: ["--peer: no peer #{inspect(peer)}"]

  defp value_problems({:known, path}) when path != "none",
    do: if(File.regular?(path), do: [], else: ["--known: no such file"])

  defp value_problems(_), do: []

  # A seeded case id starts with its seed, so the id alone is enough to replay a case, also
  # one of a seed outside the committed list. A fixed or planted case needs no seed.
  defp case_seeds(nil), do: nil

  defp case_seeds(id) do
    case Integer.parse(id) do
      {seed, "/" <> _} -> [seed]
      _ -> []
    end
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
    with true <- File.regular?(path),
         {:ok, entries} when is_list(entries) <- path |> File.read!() |> Jason.decode() do
      bad = Enum.reject(entries, &pin?/1)
      keys = entries |> Enum.filter(&pin?/1) |> Enum.map(&pin_key/1)
      repeated = length(keys) - length(Enum.uniq(keys))

      problems =
        if(bad == [], do: [], else: ["allowlist has #{length(bad)} malformed entries"]) ++
          if repeated == 0, do: [], else: ["allowlist repeats #{repeated} buckets"]

      {Enum.filter(entries, &pin?/1), problems}
    else
      false -> {[], ["there is no allowlist file"]}
      _ -> {[], ["allowlist does not decode as a list"]}
    end
  end

  defp pin?(%{"class" => c, "kind" => k, "label" => l, "row" => r} = entry)
       when is_binary(c) and k in @kinds and is_binary(l) and is_integer(r) do
    map_size(entry) == 6 and is_integer(entry["records"]) and entry["records"] > 0 and
      is_binary(entry["digest"]) and String.match?(entry["digest"], ~r/\A[0-9a-f]{64}\z/)
  end

  defp pin?(_), do: false

  defp pin_key(entry), do: {entry["class"], entry["kind"], entry["label"]}

  # --- Peers -------------------------------------------------------------------------

  # Returns `{report lines, :ok | problem text}`. A peer that did not exit cleanly is a
  # harness failure even when its report is complete.
  defp peer_lines(opts, corpus_path, beam, out_path) do
    case opts[:peer] do
      "beam" -> {BeamJudge.judge_file(corpus_path, out_path), :ok}
      "planted" -> {PlantedPeer.transform(beam), :ok}
      "node" -> run_node(opts, corpus_path, out_path)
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

  defp run_node(opts, corpus_path, out_path) do
    File.rm(out_path)
    clock = opts[:clock]
    node = opts[:node] || System.find_executable("node")

    case node && spawn_peer(node, corpus_path, out_path) do
      nil ->
        {{[], []}, "peer did not start: node is not on PATH"}

      {:error, reason} ->
        {{[], []}, "peer did not start: #{reason}"}

      {:ok, port} ->
        os_pid =
          case Port.info(port, :os_pid) do
            {:os_pid, pid} -> pid
            _ -> nil
          end

        status = await_port(port, os_pid, clock.() + @peer_timeout, clock)

        problem =
          case status do
            0 -> :ok
            :late -> "peer exited after the deadline"
            other -> "peer exited with status #{inspect(other)}"
          end

        {read_lines(out_path), problem}
    end
  end

  defp spawn_peer(node, corpus_path, out_path) do
    {:ok,
     Port.open({:spawn_executable, node}, [
       :binary,
       :exit_status,
       :stderr_to_stdout,
       {:cd, @client},
       {:args,
        ["--import", "tsx", "test/support/judge_differential_peer.ts", corpus_path, out_path]}
     ])}
  rescue
    error -> {:error, Exception.message(error)}
  end

  # The deadline is fixed when the peer starts and checked on every pass, and again when
  # the exit status arrives, so output already queued from a wedged peer cannot carry the
  # loop past it and a status seen after the deadline is not a clean exit.
  defp await_port(port, os_pid, deadline, clock) do
    remaining = deadline - clock.()

    if remaining <= 0 do
      stop_port(port, os_pid)
    else
      receive do
        {^port, {:data, _}} ->
          await_port(port, os_pid, deadline, clock)

        {^port, {:exit_status, status}} ->
          if clock.() > deadline, do: :late, else: status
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
  Read a JSON Lines report. Returns `{lines, problems}`. A blank line, a line that does
  not decode, and a report whose last line has no newline after it (the peer stopped
  while writing it, even if what it wrote happens to be complete) are problems that fail
  the run as a harness failure. The lines that do decode are still returned.
  """
  @spec read_lines(Path.t()) :: {[map()], [String.t()]}
  def read_lines(path) do
    if File.exists?(path) do
      bytes = File.read!(path)
      cut? = bytes != "" and not String.ends_with?(bytes, "\n")
      pieces = String.split(bytes, "\n")
      # Only the empty piece after the final newline is not a line.
      pieces = if cut?, do: pieces, else: Enum.drop(pieces, -1)
      blank = Enum.count(pieces, &(&1 == ""))

      {lines, bad} =
        pieces
        |> Enum.reject(&(&1 == ""))
        |> Enum.reduce({[], 0}, fn line, {acc, bad} ->
          case Jason.decode(line) do
            {:ok, decoded} -> {[decoded | acc], bad}
            _ -> {acc, bad + 1}
          end
        end)

      problems =
        if(blank > 0, do: ["#{blank} blank lines"], else: []) ++
          if(bad > 0, do: ["#{bad} report lines do not decode"], else: []) ++
          if cut?, do: ["the report ends inside a line"], else: []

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

  # A report line has exactly the document keys: every key present (a key whose value may
  # be null must still be there) and no other key, at every level.
  defp line?(%{"case" => c, "variant" => v, "frames" => frames, "ops" => ops} = line)
       when is_binary(c) and is_binary(v) and is_list(frames) and is_map(ops) do
    closed?(line, @line_keys) and (line["crash"] == nil or is_binary(line["crash"])) and
      Enum.all?(frames, &frame_entry?/1) and Enum.all?(ops, &op_entry?/1) and
      state?(line["state"])
  end

  defp line?(_), do: false

  defp closed?(map, keys), do: map |> Map.keys() |> Enum.sort() == keys

  defp frame_entry?(%{"parse" => p, "admit" => a, "authentic" => au, "id" => id} = entry)
       when is_boolean(p) and is_boolean(a),
       do:
         closed?(entry, @frame_keys) and (is_boolean(au) or au == nil) and
           (is_binary(id) or id == nil)

  defp frame_entry?(_), do: false

  defp op_entry?({id, %{"verdict" => v} = entry}) when is_binary(id) and is_binary(v),
    do: closed?(entry, @op_keys) and (entry["reason"] == nil or is_binary(entry["reason"]))

  defp op_entry?(_), do: false

  # The state is two maps, `field` and `holder`, from a name to a typed tree: text and
  # lists of trees only.
  defp state?(nil), do: true

  defp state?(%{"field" => field, "holder" => holder} = state)
       when is_map(field) and is_map(holder),
       do: map_size(state) == 2 and named_trees?(field) and named_trees?(holder)

  defp state?(_), do: false

  defp named_trees?(map), do: Enum.all?(map, fn {k, v} -> is_binary(k) and tree?(v) end)

  defp tree?(value) when is_binary(value), do: true
  defp tree?(value) when is_list(value), do: Enum.all?(value, &tree?/1)
  defp tree?(_), do: false

  # --- Comparison --------------------------------------------------------------------

  defp empty_result,
    do: %{cases: %{}, reach: %{}, records: [], refusals: [], beam_crashes: 0}

  defp merge_results(a, b) do
    %{
      cases: Map.merge(a.cases, b.cases),
      reach:
        Map.merge(a.reach, b.reach, fn _k, x, y -> Map.merge(x, y, fn _, p, q -> p + q end) end),
      records: a.records ++ b.records,
      refusals: a.refusals ++ b.refusals,
      beam_crashes: a.beam_crashes + b.beam_crashes
    }
  end

  # Public for the test that both kinds of record are kept for one variant.
  @doc false
  def compare(%{"cases" => cases}, beam, peer) do
    beam_by = index(beam)
    peer_by = index(peer)

    Enum.reduce(cases, empty_result(), fn kase, acc ->
      records = case_records(kase, beam_by, peer_by)
      cases = Map.update(acc.cases, kase["class"], 1, &(&1 + 1))
      crashes = Enum.count(kase["variants"], &(beam_by[{kase["id"], &1["name"]}]["crash"] != nil))

      acc = %{
        acc
        | cases: cases,
          records: acc.records ++ records,
          refusals: acc.refusals ++ refusal_failures(kase, beam_by, peer_by),
          beam_crashes: acc.beam_crashes + crashes
      }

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
          record = differ(beam_by[{id, name}], peer_by[{id, name}]),
          do: {name, "cross", record}

    # A variant both readers must refuse is held to that (`refusal_failures/3`), not to the
    # base variant's verdicts and state.
    kept = Enum.reject(tl(kase["variants"]), &(&1["name"] in Corpus.refused()))

    within =
      for %{"name" => name} <- kept,
          {side, kind} <- [{beam_by, "beam_variant"}, {peer_by, "peer_variant"}],
          record = differ(side[{id, base}], side[{id, name}]),
          do: {name, kind, record}

    for {variant, kind, {label, a, b}} <- across ++ within do
      %{
        "case" => id,
        "class" => kase["class"],
        "variant" => variant,
        "kind" => kind,
        "label" => label,
        "a" => a,
        "b" => b
      }
    end
  end

  # Every way a variant that must be refused is not: a harness failure, so no pin can absorb it.
  defp refusal_failures(kase, beam_by, peer_by) do
    base = hd(kase["variants"])

    for variant <- tl(kase["variants"]),
        variant["name"] in Corpus.refused(),
        {side, by} <- [{"beam", beam_by}, {"peer", peer_by}],
        lines = {by[{kase["id"], base["name"]}], by[{kase["id"], variant["name"]}]},
        not refused?(base["frames"], variant["frames"], lines),
        do: "#{side} did not refuse only the changed frames of #{kase["id"]}:#{variant["name"]}"
  end

  # The changed frames parse, were admitted in the base and are refused here; every other
  # frame reads as it did in the base; nothing crashed.
  defp refused?(base, variant, {%{"crash" => nil} = was, %{"crash" => nil} = now}) do
    sizes = Enum.map([base, variant, was["frames"], now["frames"]], &length/1)

    length(Enum.uniq(sizes)) == 1 and base != variant and
      [base, variant, was["frames"], now["frames"]]
      |> Enum.zip()
      |> Enum.all?(fn
        {same, same, before, entry} ->
          entry == before

        {_, _, before, entry} ->
          match?(%{"admit" => true}, before) and
            match?(%{"parse" => true, "admit" => false}, entry)
      end)
  end

  defp refused?(_base, _variant, _lines), do: false

  # `nil` when the two documents agree, which is when their digests are equal. Otherwise
  # `{label, digest a, digest b}`. A missing document (already a harness failure) differs
  # from everything and is labelled `crash`.
  defp differ(nil, nil), do: {"crash", "missing", "missing"}
  defp differ(nil, b), do: {"crash", "missing", document_digest(b)}
  defp differ(a, nil), do: {"crash", document_digest(a), "missing"}

  defp differ(a, b) do
    {da, db} = {document_digest(a), document_digest(b)}
    if da == db, do: nil, else: {label(a, b), da, db}
  end

  # The label is for the summary only: every part that differs, in a fixed order. Each part
  # is compared on its own, so a crash does not hide a difference in a stage before it.
  @doc false
  @spec label(map(), map()) :: String.t()
  def label(a, b) do
    parts =
      [
        {"crash", a["crash"] != b["crash"]},
        {"decode", a["frames"] != b["frames"]},
        {"verdict", verdicts(a) != verdicts(b)},
        {"reason", reasons(a) != reasons(b)},
        {"state", a["state"] != b["state"]}
      ]
      |> Enum.filter(&elem(&1, 1))
      |> Enum.map(&elem(&1, 0))

    if parts == [], do: "other", else: Enum.join(parts, "+")
  end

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

  # Bucket key `{class, kind, label}` to its entries `{record id, digest a, digest b}`.
  defp buckets(records) do
    records
    |> Enum.group_by(&{&1["class"], &1["kind"], &1["label"]}, &{record_id(&1), &1["a"], &1["b"]})
    |> Map.new(fn {key, entries} -> {key, Enum.sort(entries)} end)
  end

  defp bucket_ids(entries), do: Enum.map(entries, &elem(&1, 0))

  # --- Decision ----------------------------------------------------------------------

  # A single case is a replay: the allowlist is not consulted, and any record fails it,
  # between the runtimes or between the variants inside one. Public for its test.
  @doc false
  def decide_case(result, id, peer_problems) do
    harness =
      baseline_failures(result) ++ result.refusals ++ empty_failures(result) ++ peer_problems

    count = length(result.records)
    found = if count == 0, do: "no disagreement", else: "#{count} disagreements"

    exit =
      cond do
        harness != [] -> 2
        count > 0 -> 1
        true -> 0
      end

    message = "case #{id}: #{found} (allowlist not consulted)"
    %{exit: exit, mode: :case, message: message, harness: harness}
  end

  defp decide(result, opts, digests, filtered, peer_problems) do
    {known, known_problems} = load_known(opts[:known])

    # With `--class`, only the selected classes' pins are checked; `--peer planted` selects
    # the `planted` class as well.
    selected = (opts[:class] || []) ++ if(opts[:peer] == "planted", do: ["planted"], else: [])
    known = if opts[:class], do: Enum.filter(known, &(&1["class"] in selected)), else: known

    pinned = Map.new(known, &{pin_key(&1), &1})
    found = buckets(result.records)

    unpinned = for {k, entries} <- found, not Map.has_key?(pinned, k), do: {k, length(entries)}

    wrong =
      for {k, entries} <- found,
          p = pinned[k],
          p["records"] != length(entries) or p["digest"] != pin_digest(entries),
          do: {k, length(entries), p["records"]}

    stale = for {k, _} <- pinned, not Map.has_key?(found, k), do: k

    harness =
      baseline_failures(result) ++
        result.refusals ++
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
    |> Enum.frequencies_by(&{&1["kind"], &1["label"]})
    |> Enum.sort()
    |> Enum.map(fn {{kind, label}, n} ->
      "baseline disagreement #{kind} #{label}: #{n} records"
    end)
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

  defp summary(result, verdict, digests, corpus, dropped) do
    class_lines(result) ++
      corpus_lines(corpus, dropped) ++
      crash_lines(result) ++
      record_lines(result, verdict) ++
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

  # Two documents that crashed in the same stage agree; a BEAM crash is still worth knowing.
  defp crash_lines(result), do: ["beam crashes=#{result.beam_crashes}"]

  defp corpus_lines(corpus, dropped) do
    skipped =
      for {class, n} <- Enum.sort(Map.get(corpus, "skipped", %{})),
          do: "corpus skipped class=#{class} slots=#{n} (mutation not applied)"

    skipped ++ ["corpus duplicates dropped=#{length(dropped)}"]
  end

  defp record_lines(result, %{mode: :case} = verdict) do
    records =
      result.records
      |> Enum.sort_by(&{&1["case"], &1["variant"], &1["kind"]})
      |> Enum.map(fn r ->
        "record case=#{r["case"]} variant=#{r["variant"]} kind=#{r["kind"]} label=#{r["label"]}"
      end)

    records ++ [verdict.message]
  end

  defp record_lines(result, verdict) do
    bad =
      MapSet.new(
        Enum.map(verdict.unpinned, &elem(&1, 0)) ++ Enum.map(verdict.wrong, &elem(&1, 0))
      )

    for {{class, kind, label} = key, entries} <- Enum.sort(buckets(result.records)) do
      ids = bucket_ids(entries)

      status =
        cond do
          verdict.pinned[key] == nil -> "unpinned"
          MapSet.member?(bad, key) -> "pin failed row #{verdict.pinned[key]["row"]}"
          true -> "pinned row #{verdict.pinned[key]["row"]}"
        end

      line =
        "disagreement class=#{class} kind=#{kind} label=#{label} records=#{length(ids)} " <>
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
        "pin mismatch: #{c} #{k} #{d} found #{n} records pinned #{want}, or other documents"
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
        for {{c, k, l}, entries} <- Enum.sort(buckets(result.records)) do
          %{
            "class" => c,
            "kind" => k,
            "label" => l,
            "records" => length(entries),
            "digest" => pin_digest(entries),
            "ids" => bucket_ids(entries)
          }
        end,
      "records" => Enum.sort_by(result.records, &{&1["case"], &1["variant"], &1["kind"]}),
      "beam_crashes" => result.beam_crashes,
      "skipped" => Map.get(corpus, "skipped", %{}),
      "dropped" => dropped,
      "harness" => verdict.harness
    }
  end
end
