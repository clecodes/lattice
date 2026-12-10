defmodule Lattice2.JudgeDifferentialTest do
  @moduledoc """
  Row 767. The differential harness must report a difference before it is trusted to
  report none: the planted peer changes six honest cases, one per kind of difference, and
  these tests drive it through the same runner entry point and exit path as the Node peer.
  Stand-in peer processes write prepared reports to check the harness failures. Only the
  tests tagged `judge_differential_node` run the real TypeScript judge.
  """
  use ExUnit.Case, async: true

  alias JudgeDifferential.{BeamJudge, Corpus, Json, Runner}
  alias Lattice.Carrier.Wire

  @moduletag :tmp_dir

  @planted_buckets %{
    {"cross", "decode"} => ["planted/decode/0:base"],
    {"cross", "verdict"} => ["planted/verdict/1:base"],
    {"cross", "reason"} => ["planted/reason/2:base"],
    {"cross", "state"} => ["planted/state/3:base", "planted/variant/5:spaced"],
    {"cross", "crash"} => ["planted/crash/4:base"],
    {"peer_variant", "state"} => ["planted/variant/5:spaced"]
  }

  @planted_argv ["--peer", "planted", "--class", "baseline", "--seeds", "101"]
  @baseline_argv ["--class", "baseline", "--seeds", "101"]

  defp run(dir, argv) do
    {code, lines} = Runner.run(argv ++ ["--out", dir])
    ["detail " <> path] = Enum.filter(lines, &String.starts_with?(&1, "detail "))
    assert Path.dirname(Path.dirname(path)) == Path.expand(dir)
    detail = path |> File.read!() |> Jason.decode!()
    {code, lines, detail}
  end

  defp known(dir, entries) do
    path = Path.join(dir, "known-#{System.unique_integer([:positive])}.json")
    File.write!(path, Jason.encode!(entries))
    path
  end

  # The pins a run's detail file would need: one per bucket, with its count and digest.
  defp pins_from(detail) do
    for b <- detail["buckets"] do
      %{
        "class" => b["class"],
        "kind" => b["kind"],
        "label" => b["label"],
        "row" => 767,
        "records" => b["records"],
        "digest" => b["digest"]
      }
    end
  end

  defp planted_pins(dir) do
    {1, _, detail} = run(Path.join(dir, "pins"), @planted_argv ++ ["--known", "none"])
    pins_from(detail)
  end

  # A stand-in for Node: copies `report` over the report path, its last argument, and
  # exits with `status`.
  defp stub_peer(dir, report, status \\ 0) do
    sh = System.find_executable("sh") || flunk("sh is required")
    prepared = Path.join(dir, "prepared-#{System.unique_integer([:positive])}.jsonl")
    File.write!(prepared, report)
    script = Path.join(dir, "stub-#{System.unique_integer([:positive])}.sh")

    File.write!(
      script,
      "#!#{sh}\nfor last; do :; done\ncp '#{prepared}' \"$last\"\nexit #{status}\n"
    )

    File.chmod!(script, 0o755)
    script
  end

  defp report(lines), do: Enum.map_join(lines, "", &(Json.encode(&1) <> "\n"))

  defp baseline_lines,
    do: BeamJudge.judge_corpus(Corpus.build([101], classes: ["baseline"]))

  defp stub_argv(script, rest),
    do: ["--peer", "node", "--node", script, "--known", "none"] ++ rest

  # The baseline report with `fun` applied to the line of one case, the first with at
  # least two ops.
  defp baseline_with(fun) do
    lines = baseline_lines()
    target = Enum.find(lines, &(map_size(&1["ops"]) >= 2))["case"]
    Enum.map(lines, fn line -> if line["case"] == target, do: fun.(line), else: line end)
  end

  defp with_reason(line, index) do
    op = line["ops"] |> Map.keys() |> Enum.sort() |> Enum.at(index)
    put_in(line, ["ops", op, "reason"], "planted_reason")
  end

  test "the BEAM judge as its own peer agrees with itself", %{tmp_dir: dir} do
    {code, _lines, detail} =
      run(dir, ["--peer", "beam", "--class", "baseline", "--seeds", "101", "--known", "none"])

    assert code == 0
    assert detail["records"] == []
  end

  test "the planted peer yields exactly the planted differences, one on a non-base variant",
       %{tmp_dir: dir} do
    {code, _lines, detail} = run(dir, @planted_argv ++ ["--known", "none"])

    assert code == 1
    refute Enum.any?(detail["records"], &(&1["class"] == "baseline"))
    assert Enum.all?(detail["records"], &(&1["class"] == "planted"))

    found = Map.new(detail["buckets"], &{{&1["kind"], &1["label"]}, &1["ids"]})
    assert found == @planted_buckets
  end

  test "an allowlist that pins the planted differences exits 0", %{tmp_dir: dir} do
    pins = planted_pins(dir)
    {code, _lines, _detail} = run(dir, @planted_argv ++ ["--known", known(dir, pins)])
    assert code == 0
  end

  test "a pinned count raised by one, and an extra entry, each exit 1", %{tmp_dir: dir} do
    pins = planted_pins(dir)

    raised =
      Enum.map(pins, fn
        %{"kind" => "cross", "label" => "decode"} = pin -> %{pin | "records" => 2}
        pin -> pin
      end)

    {code, _, _} = run(dir, @planted_argv ++ ["--known", known(dir, raised)])
    assert code == 1

    extra = %{hd(pins) | "class" => "baseline", "label" => "state"}
    {code, lines, _} = run(dir, @planted_argv ++ ["--known", known(dir, [extra | pins])])

    assert code == 1
    assert "stale entry: baseline #{extra["kind"]} state" in lines
  end

  test "the pin digest is SHA-256 over the sorted entry lines" do
    # printf 'a/0:base cc dd\nb/1:base aa bb' | shasum -a 256
    assert Runner.pin_digest([{"b/1:base", "aa", "bb"}, {"a/0:base", "cc", "dd"}]) ==
             "e07c3bbb053315021bde3e661f8b62821aafa01d9947e151033a89c7ee2edb84"
  end

  test "an allowlist entry without the pin fields is a harness failure", %{tmp_dir: dir} do
    old_style = [%{"class" => "planted", "dimension" => "decode", "row" => 767, "cases" => 1}]

    {code, lines, _} =
      run(dir, @planted_argv ++ ["--known", known(dir, old_style ++ planted_pins(dir))])

    assert code == 2
    assert "harness: allowlist has 1 malformed entries" in lines
  end

  test "--class checks only that class's pins", %{tmp_dir: dir} do
    pins = planted_pins(dir)
    other = %{hd(pins) | "class" => "text"}

    {code, _lines, _} = run(dir, @planted_argv ++ ["--known", known(dir, [other | pins])])

    # Neither `baseline` nor `planted` is the class of the extra pin, so it is not stale.
    assert code == 0
  end

  test "the same seed gives the same corpus, report and detail twice", %{tmp_dir: dir} do
    classes = ["baseline", "text"]
    first = Corpus.build([101], classes: classes) |> Corpus.encode()
    second = Corpus.build([101], classes: classes) |> Corpus.encode()
    assert first == second

    # Another seed changes the frame bytes themselves, not only the case ids.
    assert frames_of(Corpus.build([101], classes: classes)) !=
             frames_of(Corpus.build([202], classes: classes))

    argv = @planted_argv ++ ["--known", "none"]
    {code_a, lines_a, detail_a} = run(Path.join(dir, "a"), argv)
    {code_b, lines_b, detail_b} = run(Path.join(dir, "b"), argv)
    without_path = &Enum.reject(&1, fn line -> String.starts_with?(line, "detail ") end)

    assert code_a == code_b
    assert without_path.(lines_a) == without_path.(lines_b)
    assert detail_a == detail_b
    assert Enum.any?(lines_a, &String.starts_with?(&1, "disagreement "))
  end

  test "two runs that share an output directory keep separate detail files", %{tmp_dir: dir} do
    argv = ["--peer", "beam", "--class", "baseline", "--seeds", "101", "--known", "none"]
    {_, lines_a} = Runner.run(argv ++ ["--out", dir])
    {_, lines_b} = Runner.run(argv ++ ["--out", dir])
    paths = for lines <- [lines_a, lines_b], "detail " <> p <- lines, do: p

    assert length(Enum.uniq(paths)) == 2
    assert Enum.all?(paths, &File.exists?/1)
    refute File.exists?(Path.join(dir, "detail.json"))
  end

  test "a case does not depend on where its seed sits in the list" do
    classes = ["text", "uint"]
    together = Corpus.build([101, 202, 303], classes: classes)
    alone = Corpus.build([202], classes: classes)
    pick = fn corpus -> Enum.filter(corpus["cases"], &String.starts_with?(&1["id"], "202/")) end

    assert pick.(together) == alone["cases"]
    assert pick.(together) != []

    one = Corpus.build([202], classes: classes, case: "202/text/0")
    assert one["cases"] == Enum.filter(alone["cases"], &(&1["id"] == "202/text/0"))
  end

  test "a slot whose mutation changes nothing is left out and counted" do
    corpus = Corpus.build([202], classes: ["uint"])
    ids = MapSet.new(corpus["cases"], & &1["id"])

    assert corpus["skipped"]["uint"] > 0
    assert MapSet.size(ids) + corpus["skipped"]["uint"] == 16
    refute MapSet.member?(ids, "202/uint/10")

    # Every case that is kept differs from the honest form somewhere, and every non-base
    # variant differs from its base.
    for kase <- Corpus.build([101], classes: ["deps", "map"])["cases"],
        [base | rest] = Enum.map(kase["variants"], & &1["frames"]),
        other <- rest do
      assert other != base
    end
  end

  test "byte-identical cases of one class are kept once, the earliest seed's" do
    corpus = Corpus.build([808, 505, 101], classes: ["deps"])
    {kept, dropped} = Corpus.dedupe(corpus)

    assert "808/deps/1" in dropped
    assert "505/deps/0" in dropped
    refute "101/deps/11" in dropped
    assert length(kept["cases"]) + length(dropped) == length(corpus["cases"])

    digests = Enum.map(kept["cases"], &:crypto.hash(:sha256, Json.encode(&1["variants"])))
    assert digests == Enum.uniq(digests)
    # The same cases survive whatever the order of the seed list.
    {kept_again, dropped_again} = Corpus.dedupe(Corpus.build([101, 505, 808], classes: ["deps"]))
    assert dropped_again == dropped

    assert Enum.sort(Enum.map(kept_again["cases"], & &1["id"])) ==
             Enum.sort(Enum.map(kept["cases"], & &1["id"]))
  end

  # In the committed corpus only `deps` histories collide, so the runner path is checked
  # on that class.
  test "the runner judges a duplicate history once and says so", %{tmp_dir: dir} do
    argv = ["--peer", "beam", "--class", "deps", "--seeds", "101,505", "--known", "none"]
    {code, lines, detail} = run(dir, argv)

    # The kept history differs between its variants inside the BEAM (row 717), once.
    assert code == 1
    assert "corpus duplicates dropped=2" in lines
    assert detail["dropped"] == ["505/deps/0", "505/deps/15"]
    assert "class deps: 30 cases, 1 disagreements" in lines
  end

  test "a negative seed builds a corpus the BEAM judge agrees with itself on", %{tmp_dir: dir} do
    assert Corpus.build([-1], classes: ["baseline"])["cases"] != []

    {code, lines, _} =
      run(dir, ["--peer", "beam", "--class", "baseline", "--seeds", "-1", "--known", "none"])

    assert code == 0
    assert "class baseline: 8 cases, 0 disagreements" in lines
  end

  test "a repeated seed is one seed", %{tmp_dir: dir} do
    classes = ["baseline", "text"]
    assert Corpus.build([101, 101], classes: classes) == Corpus.build([101], classes: classes)

    {code, lines, _} =
      run(dir, ["--peer", "beam", "--class", "baseline", "--seeds", "101,101", "--known", "none"])

    assert code == 0
    assert "class baseline: 8 cases, 0 disagreements" in lines
  end

  test "a fixed chain case is replayed through the case selector", %{tmp_dir: dir} do
    # The cheapest chain case; the selector must run it and not compare zero cases.
    {code, lines, _} = run(dir, ["--peer", "beam", "--case", "chain/chain/0"])

    assert code == 0
    assert "class chain: 1 cases, 0 disagreements" in lines

    assert "case chain/chain/0: no cross-runtime disagreement (allowlist not consulted)" in lines

    # A class list and a case id must both match.
    {code, _lines, detail} =
      run(dir, ["--peer", "beam", "--class", "baseline", "--case", "chain/chain/0"])

    assert code == 2
    assert detail["harness"] == ["no cases were selected"]

    {code, _lines, detail} = run(dir, ["--peer", "beam", "--case", "nothing/here/0"])
    assert code == 2
    assert detail["harness"] == ["no cases were selected"]
  end

  @tag timeout: 300_000
  test "--class chain runs every chain case", %{tmp_dir: dir} do
    # The planted peer judges the deep chains once (it reuses the BEAM report); its own
    # planted cases disagree on purpose, so only the chain class is checked here.
    {code, lines, detail} =
      run(dir, ["--peer", "planted", "--class", "chain", "--known", "none"])

    assert code == 1
    assert "class chain: #{length(Corpus.chain_spec())} cases, 0 disagreements" in lines
    assert detail["harness"] == []
  end

  test "an unpinned disagreement prints the record ids needed to replay it", %{tmp_dir: dir} do
    {code, lines, detail} = run(dir, @planted_argv ++ ["--known", "none"])

    assert code == 1

    ids = detail["buckets"] |> Enum.flat_map(& &1["ids"])
    assert length(ids) == 7
    assert Enum.all?(ids, &(("  record " <> &1) in lines))
  end

  test "a replayed case is not judged against the allowlist, even one that pins it",
       %{tmp_dir: dir} do
    # This allowlist pins the planted differences: a pinned run exits 0 with it.
    pins = known(dir, planted_pins(dir))
    assert {0, _, _} = run(dir, @planted_argv ++ ["--known", pins])

    {code, lines, _} =
      run(dir, ["--peer", "planted", "--case", "planted/variant/5", "--known", pins])

    assert code == 1
    assert "record case=planted/variant/5 variant=spaced kind=cross label=state" in lines

    assert "case planted/variant/5: 1 cross-runtime disagreements (allowlist not consulted)" in lines
  end

  test "a report cut off mid-line keeps the complete lines before it and says so",
       %{tmp_dir: dir} do
    path = Path.join(dir, "cut.jsonl")
    good = ~s({"case":"a","variant":"base","crash":null})
    File.write!(path, good <> "\n" <> ~s({"case":"b","vari))

    assert {[%{"case" => "a"}], problems} = Runner.read_lines(path)
    assert "1 report lines do not decode" in problems
    assert "the report ends inside a line" in problems
  end

  test "a variant that cannot be read does not stop the variants after it" do
    corpus = Corpus.build([101], classes: ["baseline"])
    [first | rest] = corpus["cases"]

    broken = %{
      first
      | "variants" => [%{"name" => "base", "frames" => ["@@ not base64 @@"]}]
    }

    lines = BeamJudge.judge_corpus(%{corpus | "cases" => [broken | rest]})
    assert length(lines) == length(corpus["cases"])
    assert hd(lines)["crash"] != nil
    assert Enum.all?(tl(lines), &(&1["crash"] == nil))
  end

  test "the custody handoff case is honoured and puts the recipient's key in state" do
    corpus = Corpus.build_fixed([:custody])
    [line] = BeamJudge.judge_corpus(corpus)

    assert line["crash"] == nil
    assert line["ops"] |> Map.values() |> Enum.all?(&(&1["verdict"] == "honoured"))

    # The recipient is read from the transfer frame, not assumed.
    [recipient] =
      for frame <- hd(hd(corpus["cases"])["variants"])["frames"],
          {:ok, op} = frame |> Base.decode64!() |> Jason.decode!() |> Wire.decode_op(),
          {:custody_transfer, [to_pub | _]} <- [op.body],
          do: to_pub

    assert line["state"]["holder"] == BeamJudge.tree(recipient)
  end

  test "the BEAM projection keeps every key, and tells a missing key from nil" do
    projected =
      BeamJudge.project_state(%{:clerk_locked? => true, :surprise => 1, :holder => nil}, %{
        clerk: nil
      })

    assert projected == %{
             "clerk_locked" => ["a", "true"],
             "surprise" => ["i", "1"],
             "holder" => ["a", "nil"],
             "holder:clerk" => ["a", "nil"]
           }

    refute Map.has_key?(BeamJudge.project_state(%{}, %{}), "holder")
  end

  describe "a stand-in peer process" do
    test "that writes no result lines is a harness failure", %{tmp_dir: dir} do
      script = stub_peer(dir, "")

      {code, lines, detail} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert "harness: peer report: 8 variants with no line" in lines
      assert [%{"kind" => "cross", "label" => "crash", "records" => 8}] = detail["buckets"]
    end

    test "that writes a line that does not decode is a harness failure", %{tmp_dir: dir} do
      script = stub_peer(dir, report(baseline_lines()) <> "{not json\n")

      {code, lines, detail} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert "harness: peer report: 1 report lines do not decode" in lines
      assert detail["records"] == []
    end

    test "that writes a blank line is a harness failure", %{tmp_dir: dir} do
      [first | rest] = baseline_lines()
      script = stub_peer(dir, report([first]) <> "\n" <> report(rest))

      {code, lines, _} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert "harness: peer report: 1 blank lines" in lines
    end

    test "that writes a line without the report shape is a harness failure", %{tmp_dir: dir} do
      [first | rest] = baseline_lines()
      script = stub_peer(dir, report([%{first | "frames" => "none"} | rest]))

      {code, lines, _} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert "harness: peer report: 1 lines without the report shape" in lines
    end

    test "that omits a key whose value is null is a harness failure", %{tmp_dir: dir} do
      [first | rest] = baseline_lines()
      assert first["crash"] == nil

      for line <- [
            Map.delete(first, "crash"),
            update_in(first, ["ops"], fn ops ->
              {id, entry} = Enum.min(ops)
              Map.put(ops, id, Map.delete(entry, "reason"))
            end)
          ] do
        script = stub_peer(dir, report([line | rest]))
        {code, lines, _} = run(dir, stub_argv(script, @baseline_argv))

        assert code == 2
        assert "harness: peer report: 1 lines without the report shape" in lines
      end
    end

    test "that adds an unknown key is a harness failure", %{tmp_dir: dir} do
      [first | rest] = baseline_lines()

      for line <- [
            Map.put(first, "extra", nil),
            update_in(first, ["frames"], fn [f | fs] -> [Map.put(f, "extra", true) | fs] end)
          ] do
        script = stub_peer(dir, report([line | rest]))
        {code, lines, _} = run(dir, stub_argv(script, @baseline_argv))

        assert code == 2
        assert "harness: peer report: 1 lines without the report shape" in lines
      end
    end

    test "that exits 0 with its last line cut off is a harness failure", %{tmp_dir: dir} do
      text = report(baseline_lines())
      script = stub_peer(dir, binary_part(text, 0, byte_size(text) - 20))

      {code, lines, _} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert "harness: peer report: the report ends inside a line" in lines
      assert "harness: peer report: 1 variants with no line" in lines
    end

    # Decided: a final line with no newline after it is cut off, even when the JSON before
    # the cut is complete and matches. The peer always ends a line with a newline.
    test "whose complete last line lost only its newline is a harness failure",
         %{tmp_dir: dir} do
      text = report(baseline_lines())
      script = stub_peer(dir, binary_part(text, 0, byte_size(text) - 1))

      {code, lines, detail} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert "harness: peer report: the report ends inside a line" in lines
      assert detail["records"] == []
    end

    test "that writes a complete matching report and exits nonzero is a harness failure",
         %{tmp_dir: dir} do
      script = stub_peer(dir, report(baseline_lines()), 3)

      {code, lines, detail} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert detail["records"] == []
      assert "harness: peer exited with status 3" in lines
    end

    test "a different peer document under an already pinned record fails the pin",
         %{tmp_dir: dir} do
      # First run: one op of one case carries another reason. Pin exactly that. (Any
      # baseline difference is also a harness failure, so every run here exits 2; what is
      # checked is whether the pin matches.)
      first = stub_peer(dir, report(baseline_with(&with_reason(&1, 0))))
      {2, _, detail} = run(dir, stub_argv(first, @baseline_argv))
      assert [%{"label" => "reason", "records" => 1}] = detail["buckets"]

      pins = known(dir, Enum.map(pins_from(detail), &%{&1 | "class" => "baseline"}))
      argv = ["--peer", "node", "--node", first, "--known", pins] ++ @baseline_argv
      {2, lines, _} = run(dir, argv)
      refute Enum.any?(lines, &String.starts_with?(&1, "pin mismatch"))

      # Second run: same record, same label, but the other reason is on a second op.
      second = stub_peer(dir, report(baseline_with(&with_reason(&1, 1))))
      argv = ["--peer", "node", "--node", second, "--known", pins] ++ @baseline_argv
      {2, lines, detail} = run(dir, argv)

      assert [%{"label" => "reason", "records" => 1}] = detail["buckets"]
      assert Enum.any?(lines, &String.starts_with?(&1, "pin mismatch: baseline cross reason"))
    end

    test "an extra state field on one side is a difference", %{tmp_dir: dir} do
      peer = baseline_with(&put_in(&1, ["state", "surprise"], ["i", "1"]))
      script = stub_peer(dir, report(peer))

      {_code, _lines, detail} = run(dir, stub_argv(script, @baseline_argv))

      assert [%{"kind" => "cross", "label" => "state", "records" => 1}] = detail["buckets"]
    end

    test "a crash does not hide a difference in a stage before it", %{tmp_dir: dir} do
      peer =
        baseline_with(fn line ->
          line
          |> Map.put("crash", "state")
          |> Map.put("state", nil)
          |> update_in(["frames"], fn [f | fs] -> [%{f | "admit" => not f["admit"]} | fs] end)
        end)

      script = stub_peer(dir, report(peer))
      {_code, _lines, detail} = run(dir, stub_argv(script, @baseline_argv))

      assert [%{"kind" => "cross", "label" => "crash+decode+state"}] = detail["buckets"]
    end

    test "a cross-runtime difference is reported beside a within-BEAM variant difference",
         %{tmp_dir: dir} do
      # A deps case whose base and some other variant already differ inside the BEAM.
      lines = BeamJudge.judge_corpus(Corpus.build([101], classes: ["deps"]))
      by = Enum.group_by(lines, & &1["case"])

      {id, variant} =
        Enum.find_value(by, fn {id, [base | rest]} ->
          Enum.find_value(rest, fn other ->
            if verdicts(other) != verdicts(base), do: {id, other["variant"]}
          end)
        end) || flunk("no deps case differs between variants inside the BEAM")

      # The stand-in agrees with the BEAM everywhere except one verdict and one state field
      # of that variant.
      peer =
        Enum.map(by[id], fn
          %{"variant" => ^variant} = line ->
            [op | _] = line["ops"] |> Map.keys() |> Enum.sort()
            [field | _] = line["state"] |> Map.keys() |> Enum.sort()

            line
            |> put_in(["state", field], ["b", "00"])
            |> update_in(
              ["ops", op, "verdict"],
              &if(&1 == "honoured", do: "pending", else: "honoured")
            )

          line ->
            line
        end)

      script = stub_peer(dir, report(peer))
      {code, out, detail} = run(dir, stub_argv(script, ["--seeds", "101", "--case", id]))

      assert code == 1
      kinds = MapSet.new(detail["records"], &{&1["variant"], &1["kind"], &1["label"]})
      assert Enum.any?(kinds, &match?({^variant, "beam_variant", _}, &1))
      assert MapSet.member?(kinds, {variant, "cross", "verdict+state"})

      assert "record case=#{id} variant=#{variant} kind=cross label=verdict+state" in out
    end

    test "that cannot be started is a harness failure", %{tmp_dir: dir} do
      missing = Path.join(dir, "no-such-peer")

      {code, lines, _} = run(dir, stub_argv(missing, @baseline_argv))

      assert code == 2
      assert Enum.any?(lines, &String.starts_with?(&1, "harness: peer did not start"))
    end
  end

  describe "the TypeScript peer" do
    @describetag :judge_differential_node
    @describetag timeout: 300_000

    setup do
      node = System.find_executable("node")
      tsx = Path.expand("../../../../clients/lattice-client/node_modules/tsx", __DIR__)

      if node && File.dir?(tsx), do: {:ok, node: node}, else: {:ok, skip: true}
    end

    test "agrees with the BEAM on a honoured custody handoff", ctx do
      unless ctx[:skip] do
        {code, lines, detail} = run(ctx.tmp_dir, ["--case", "custody/handoff/0"])

        assert detail["records"] == []
        assert code == 0
        assert "class custody: 1 cases, 0 disagreements" in lines
      end
    end

    test "agrees with the BEAM on honest histories, with a relative output path", ctx do
      unless ctx[:skip] do
        # A relative `--out` is resolved before the peer, which starts in another directory.
        relative = Path.relative_to_cwd(ctx.tmp_dir)

        {code, lines, detail} =
          run(relative, ["--class", "baseline", "--seeds", "101", "--known", "none"])

        assert code == 0
        assert detail["records"] == []
        assert "class baseline: 8 cases, 0 disagreements" in lines
      end
    end

    test "projects every key, and keys and text in authority and gated fields, as the BEAM does",
         ctx do
      unless ctx[:skip] do
        schema = Corpus.build_fixed([:custody])["profiles"]["tool"]["schema"]
        key = :binary.copy(<<7>>, 32)

        states = [
          %{},
          %{"holder" => nil},
          %{"holder" => "abcd"},
          %{"holder" => Base.encode64(key)},
          %{"custody" => Base.encode64(key)},
          %{"surprise" => 1}
        ]

        input = Path.join(ctx.tmp_dir, "projection.json")
        File.write!(input, Jason.encode!(%{"schema" => schema, "states" => states}))

        script = """
        const {readFileSync} = await import("node:fs");
        const peer = await import("./test/support/judge_differential_peer.ts");
        const {schema, states} = JSON.parse(readFileSync(process.argv[1], "utf8"));
        console.log(JSON.stringify(states.map((s) => peer.projectState(schema, s))));
        """

        client = Path.expand("../../../../clients/lattice-client", __DIR__)

        {out, 0} =
          System.cmd(
            ctx.node,
            ["--import", "tsx", "--input-type=module", "-e", script, input],
            cd: client
          )

        assert Jason.decode!(out) == [
                 BeamJudge.project_state(%{}, %{}),
                 BeamJudge.project_state(%{holder: nil}, %{}),
                 BeamJudge.project_state(%{holder: "abcd"}, %{}),
                 BeamJudge.project_state(%{holder: key}, %{}),
                 BeamJudge.project_state(%{}, %{custody: key}),
                 BeamJudge.project_state(%{surprise: 1}, %{})
               ]
      end
    end

    test "leaves out a key whose value is undefined, as a missing key", ctx do
      unless ctx[:skip] do
        script = """
        const peer = await import("./test/support/judge_differential_peer.ts");
        const schema = {name: "T", fields: {title: {merge: "lww"}}};
        console.log(JSON.stringify(peer.projectState(schema, {title: undefined})));
        """

        client = Path.expand("../../../../clients/lattice-client", __DIR__)

        {out, 0} =
          System.cmd(ctx.node, ["--import", "tsx", "--input-type=module", "-e", script],
            cd: client
          )

        assert Jason.decode!(out) == BeamJudge.project_state(%{}, %{})
      end
    end
  end

  defp verdicts(line), do: Map.new(line["ops"], fn {id, v} -> {id, v["verdict"]} end)

  defp frames_of(corpus),
    do: for(c <- corpus["cases"], do: Enum.map(c["variants"], & &1["frames"]))
end
