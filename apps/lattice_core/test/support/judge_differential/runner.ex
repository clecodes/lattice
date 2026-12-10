defmodule JudgeDifferential.Runner do
  @moduledoc """
  Entry point of the differential judge check (`scripts/judge_differential.exs`).

  The BEAM generates the corpus, both runtimes judge the same bytes, and the runner
  compares the two reports, applies the allowlist, prints a summary and returns an exit
  code: 0 when every disagreement is pinned, 1 for a disagreement or count outside the
  allowlist, 2 for a harness failure.

  The summary holds only class labels, dimensions, counts and recorded digests. Case ids
  and values go to `detail.json` in the output directory, which the workflow does not upload.
  """

  alias JudgeDifferential.{BeamJudge, Corpus, Json, PlantedPeer}

  @dimensions ~w(crash decode verdict reason state)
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

    corpus =
      Corpus.build(seeds,
        classes: opts[:class],
        case: opts[:case],
        planted: opts[:peer] == "planted"
      )

    fixed = fixed_corpus(opts, filtered)

    corpus_path = Path.join(work, "corpus.json")
    File.write!(corpus_path, Corpus.encode(corpus))

    beam = BeamJudge.judge_file(corpus_path, Path.join(work, "beam.jsonl"))
    {peer, peer_status} = peer_lines(opts, corpus_path, beam, Path.join(work, "peer.jsonl"))

    {chain_beam, chain_peer, chain_status} = chain_lines(fixed, opts, work)

    result = compare(corpus, beam, peer)
    chain_result = if fixed, do: compare(fixed, chain_beam, chain_peer), else: empty_result()
    result = merge_results(result, chain_result)

    known = load_known(opts[:known])
    digests = digest_report(corpus, fixed, seeds, opts, filtered)
    peer_problems = Enum.reject([peer_status, chain_status], &(&1 == :ok))
    verdict = decide(result, known, digests, filtered, peer_problems)

    write_atomically(Path.join(out_dir, "detail.json"), Json.encode(detail(result, verdict)))
    lines = summary(result, known, verdict, digests)
    {verdict.exit, lines}
  end

  @doc "Run and print; used by the script. Returns the exit code."
  @spec main([String.t()]) :: 0 | 1 | 2
  def main(argv) do
    {code, lines} = run(argv)
    Enum.each(lines, &IO.puts/1)
    code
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

  # Every run works in a directory of its own below the output directory, so two runs that
  # share `--out` cannot replace the bytes the other is about to read.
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
  # `custody` run whenever they are asked for by class or by case id.
  defp fixed_corpus(opts, filtered) do
    kinds =
      cond do
        opts[:case] != nil ->
          for kind <- [:chain, :custody], String.starts_with?(opts[:case], "#{kind}/"), do: kind

        opts[:class] != nil ->
          for kind <- [:chain, :custody], "#{kind}" in opts[:class], do: kind

        not filtered and opts[:peer] == "node" ->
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

  defp load_known(nil), do: load_known(Path.join(@here, "known.json"))
  defp load_known("none"), do: []

  defp load_known(path) do
    if File.exists?(path), do: path |> File.read!() |> Jason.decode!(), else: []
  end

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
      {[], "peer did not start: node is not on PATH"}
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

  # The deadline is fixed when the peer starts: output from a wedged peer does not extend it.
  defp await_port(port, os_pid, deadline) do
    remaining = max(deadline - System.monotonic_time(:millisecond), 0)

    receive do
      {^port, {:data, _}} ->
        await_port(port, os_pid, deadline)

      {^port, {:exit_status, status}} ->
        status
    after
      remaining ->
        if os_pid, do: System.cmd("kill", [Integer.to_string(os_pid)])

        try do
          Port.close(port)
        rescue
          ArgumentError -> :ok
        end

        :timeout
    end
  end

  @doc """
  Read a JSON Lines report. A line that does not decode (the peer died while writing it) is
  dropped, so the complete lines before it still count and the lost case reports as `crash`.
  """
  @spec read_lines(Path.t()) :: [map()]
  def read_lines(path) do
    if File.exists?(path) do
      path
      |> File.stream!()
      |> Stream.map(&String.trim/1)
      |> Stream.reject(&(&1 == ""))
      |> Enum.flat_map(fn line ->
        case Jason.decode(line) do
          {:ok, %{"case" => _, "variant" => _} = decoded} -> [decoded]
          _ -> []
        end
      end)
    else
      []
    end
  end

  # --- Comparison --------------------------------------------------------------------

  defp empty_result, do: %{cases: %{}, reach: %{}, disagreements: %{}, beam_crashes: 0}

  defp merge_results(a, b) do
    %{
      cases: Map.merge(a.cases, b.cases),
      reach:
        Map.merge(a.reach, b.reach, fn _k, x, y -> Map.merge(x, y, fn _, p, q -> p + q end) end),
      disagreements: Map.merge(a.disagreements, b.disagreements),
      beam_crashes: a.beam_crashes + b.beam_crashes
    }
  end

  defp compare(%{"cases" => cases}, beam, peer) do
    beam_by = index(beam)
    peer_by = index(peer)

    Enum.reduce(cases, empty_result(), fn kase, acc ->
      dimension = case_dimension(kase, beam_by, peer_by)
      acc = tally(acc, kase, dimension)
      reach(acc, kase, beam_by)
    end)
  end

  defp index(lines), do: Map.new(lines, &{{&1["case"], &1["variant"]}, &1})

  defp tally(acc, kase, dimension) do
    class = kase["class"]
    cases = Map.update(acc.cases, class, 1, &(&1 + 1))
    crashes = acc.beam_crashes

    case dimension do
      nil ->
        %{acc | cases: cases, beam_crashes: crashes}

      dim ->
        key = {class, dim}
        found = Map.update(acc.disagreements, key, [kase["id"]], &[kase["id"] | &1])
        %{acc | cases: cases, disagreements: found, beam_crashes: crashes}
    end
  end

  defp case_dimension(kase, beam_by, peer_by) do
    names = Enum.map(kase["variants"], & &1["name"])

    across =
      for name <- names do
        runtime_dimension(beam_by[{kase["id"], name}], peer_by[{kase["id"], name}])
      end

    base = hd(names)

    within =
      for name <- tl(names), side <- [beam_by, peer_by] do
        within_dimension(side[{kase["id"], base}], side[{kase["id"], name}])
      end

    (across ++ within)
    |> Enum.reject(&is_nil/1)
    |> Enum.min_by(&Enum.find_index(@dimensions, fn d -> d == &1 end), fn -> nil end)
  end

  # A variant missing from either report is a crash, including one missing from both.
  defp runtime_dimension(nil, _peer), do: "crash"
  defp runtime_dimension(_beam, nil), do: "crash"

  defp runtime_dimension(beam, peer) do
    cond do
      beam["crash"] != nil or peer["crash"] != nil -> "crash"
      frame_keys(beam) != frame_keys(peer) -> "decode"
      verdicts(beam) != verdicts(peer) -> "verdict"
      reasons(beam) != reasons(peer) -> "reason"
      beam["state"] != peer["state"] -> "state"
      true -> nil
    end
  end

  defp within_dimension(nil, _), do: nil
  defp within_dimension(_, nil), do: "crash"

  defp within_dimension(base, other) do
    cond do
      base["crash"] != other["crash"] -> "crash"
      verdicts(base) != verdicts(other) -> "verdict"
      reasons(base) != reasons(other) -> "reason"
      base["state"] != other["state"] -> "state"
      true -> nil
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

  # --- Decision ----------------------------------------------------------------------

  defp decide(result, known, digests, filtered, peer_problems) do
    pinned = Map.new(known, &{{&1["class"], &1["dimension"]}, &1})
    counts = Map.new(result.disagreements, fn {k, ids} -> {k, length(ids)} end)

    unpinned = for {k, n} <- counts, not Map.has_key?(pinned, k), do: {k, n}
    wrong = for {k, n} <- counts, p = pinned[k], p["cases"] != n, do: {k, n, p["cases"]}
    stale = for {k, _} <- pinned, not Map.has_key?(counts, k), do: k

    harness =
      baseline_failures(counts) ++
        reach_failures(result, filtered) ++
        digest_failures(digests) ++
        empty_failures(result) ++ peer_problems

    exit =
      cond do
        harness != [] -> 2
        unpinned != [] or wrong != [] or stale != [] -> 1
        true -> 0
      end

    %{
      exit: exit,
      unpinned: unpinned,
      wrong: wrong,
      stale: stale,
      harness: harness,
      counts: counts
    }
  end

  defp baseline_failures(counts),
    do: for({{"baseline", dim}, n} <- counts, do: "baseline disagreement in #{dim}: #{n} cases")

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

  defp summary(result, known, verdict, digests) do
    pinned = Map.new(known, &{{&1["class"], &1["dimension"]}, &1["row"]})
    wrong = Enum.map(verdict.wrong, fn {key, _found, _want} -> key end)

    class_lines =
      for {class, total} <- Enum.sort(result.cases) do
        bad =
          for {{c, _}, ids} <- result.disagreements, c == class, reduce: 0 do
            n -> n + length(ids)
          end

        "class #{class}: #{total} cases, #{bad} disagreements"
      end

    dim_lines =
      for {{class, dim}, ids} <- Enum.sort(result.disagreements) do
        status =
          case pinned[{class, dim}] do
            nil -> "unpinned"
            row -> "pinned row #{row}"
          end

        line = "disagreement class=#{class} dimension=#{dim} cases=#{length(ids)} #{status}"

        if status == "unpinned" or {class, dim} in wrong,
          do: [line | case_id_lines(ids)],
          else: [line]
      end
      |> List.flatten()

    reach_lines =
      for {class, outcomes} <- Enum.sort(result.reach) do
        "reach class=#{class} " <>
          Enum.map_join(Enum.sort(outcomes), " ", fn {k, v} -> "#{k}=#{v}" end)
      end

    digest_lines =
      for {label, d} <- Enum.sort(digests.computed), do: "digest #{label} #{d}"

    problems =
      Enum.map(verdict.unpinned, fn {{c, d}, n} -> "unpinned: #{c} #{d} #{n}" end) ++
        Enum.map(verdict.wrong, fn {{c, d}, n, want} ->
          "count: #{c} #{d} found #{n} pinned #{want}"
        end) ++
        Enum.map(verdict.stale, fn {c, d} -> "stale entry: #{c} #{d}" end) ++
        Enum.map(verdict.harness, &"harness: #{&1}")

    class_lines ++
      dim_lines ++ reach_lines ++ digest_lines ++ problems ++ ["exit #{verdict.exit}"]
  end

  # Case ids only: a case is reproduced from its id, and the id names no input.
  defp case_id_lines(ids) do
    sorted = Enum.sort(ids)
    shown = Enum.take(sorted, 100)
    more = length(sorted) - length(shown)

    Enum.map(shown, &"  case #{&1}") ++ if(more > 0, do: ["  (and #{more} more)"], else: [])
  end

  defp detail(result, verdict) do
    %{
      "disagreements" =>
        for(
          {{c, d}, ids} <- result.disagreements,
          do: %{"class" => c, "dimension" => d, "cases" => Enum.sort(ids)}
        ),
      "harness" => verdict.harness
    }
  end
end
