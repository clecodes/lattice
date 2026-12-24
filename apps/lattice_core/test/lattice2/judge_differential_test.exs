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

    {code, lines, _} = run(dir, @planted_argv ++ ["--known", known(dir, raised)])
    assert code == 1

    assert "disagreement class=planted kind=cross label=decode records=1 pin failed row 767" in lines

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

    assert code == 0
    assert "corpus duplicates dropped=2" in lines
    assert detail["dropped"] == ["505/deps/0", "505/deps/15"]
    assert "class deps: 30 cases, 0 disagreements" in lines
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

    assert "case chain/chain/0: no disagreement (allowlist not consulted)" in lines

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

  test "a case id of a seed outside the committed list is enough to replay it", %{tmp_dir: dir} do
    refute 909 in seed_list()

    for id <- ["909/text/3", "-1/baseline/0"] do
      {code, lines, _} = run(dir, ["--peer", "beam", "--case", id])

      assert code == 0
      assert "case #{id}: no disagreement (allowlist not consulted)" in lines
    end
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

    assert "case planted/variant/5: 2 disagreements (allowlist not consulted)" in lines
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

    assert line["state"]["field"]["holder"] == ["k", Base.encode16(recipient, case: :lower)]
  end

  test "the BEAM projection keeps every key, in separate field and holder maps" do
    key = :binary.copy(<<7>>, 32)

    projected =
      BeamJudge.project_state(
        Township.Matter,
        %{:clerk_locked? => true, :surprise => 1, "holder:clerk" => nil},
        %{clerk: key}
      )

    assert projected == %{
             "field" => %{
               "clerk_locked" => ["a", "true"],
               "surprise" => ["i", "1"],
               "holder:clerk" => ["a", "nil"]
             },
             "holder" => %{"clerk" => ["k", Base.encode16(key, case: :lower)]}
           }

    refute Map.has_key?(BeamJudge.project_state(Toolshed.Tool, %{}, %{})["field"], "holder")
  end

  test "two state keys that share a projected name are a project crash, not a merge" do
    texts = baseline_texts()
    colliding = fn _module, _log -> %{:clerk_locked? => true, :clerk_locked => false} end
    steps = %{BeamJudge.steps() | state: colliding}

    doc = BeamJudge.judge_texts(Township.Matter, texts.replica, texts.frames, steps)

    assert doc["crash"] == "project"
    assert doc["state"] == nil
    assert doc["ops"] |> Map.values() |> Enum.all?(&(&1["verdict"] in ~w(honoured quarantined)))
  end

  test "a value or key the BEAM projection cannot represent is a project crash, not a guess" do
    texts = baseline_texts()

    for state <- [%{title: 1.5}, %{title: [make_ref()]}, %{title: ~D[2026-01-01]}, %{7 => "x"}] do
      steps = %{BeamJudge.steps() | state: fn _module, _log -> state end}
      doc = BeamJudge.judge_texts(Township.Matter, texts.replica, texts.frames, steps)

      assert doc["crash"] == "project"
      assert doc["state"] == nil
      assert doc["ops"] != %{}
    end
  end

  test "a key is tagged apart from text and other bytes, on the BEAM" do
    key = :binary.copy(<<7>>, 32)
    gated = BeamJudge.project_state(Toolshed.Tool, %{holder: key}, %{})["field"]["holder"]

    plain =
      BeamJudge.project_state(Toolshed.Tool, %{description: key}, %{})["field"]["description"]

    assert gated == ["k", Base.encode16(key, case: :lower)]
    assert plain == ["b", Base.encode16(key, case: :lower)]
  end

  test "a crash names the stage that threw and keeps what the stages before it decided" do
    texts = baseline_texts()
    boom = fn _module, _log -> raise "stage failed" end
    run = &BeamJudge.judge_texts(Township.Matter, texts.replica, texts.frames, &1)

    complete = run.(BeamJudge.steps())
    in_state = run.(%{BeamJudge.steps() | state: boom})
    in_analyze = run.(%{BeamJudge.steps() | analyze: boom})

    # A state failure keeps every verdict judging reached.
    assert in_state["crash"] == "state"
    assert in_state["ops"] == complete["ops"]

    # An analyze failure keeps what delivery decided: each op it accepted is `accepted`.
    assert in_analyze["crash"] == "analyze"
    assert Map.keys(in_analyze["ops"]) == Map.keys(complete["ops"])

    assert in_analyze["ops"] |> Map.values() |> Enum.map(& &1["verdict"]) |> Enum.uniq() ==
             ["accepted"]
  end

  test "a cross-runtime difference is kept beside the variant differences inside each runtime" do
    line = fn variant, title ->
      state = %{"field" => %{"title" => ["b", title]}, "holder" => %{}}

      %{"case" => "a/b/0", "variant" => variant, "crash" => nil}
      |> Map.merge(%{"state" => state})
      |> Map.merge(%{"frames" => [], "ops" => %{}})
    end

    variants = [%{"name" => "base"}, %{"name" => "other"}]
    kase = %{"id" => "a/b/0", "class" => "baseline", "variants" => variants}
    beam = [line.("base", "00"), line.("other", "01")]
    peer = [line.("base", "00"), line.("other", "02")]

    records = Runner.compare(%{"cases" => [kase]}, beam, peer).records

    assert Enum.sort(Enum.map(records, &{&1["variant"], &1["kind"], &1["label"]})) == [
             {"other", "beam_variant", "state"},
             {"other", "cross", "state"},
             {"other", "peer_variant", "state"}
           ]
  end

  test "a repeated map entry must be refused by both runtimes, and no pin can absorb it" do
    frame = fn
      :ok -> %{"parse" => true, "admit" => true, "authentic" => true, "id" => "i"}
      :refused -> %{"parse" => true, "admit" => false, "authentic" => nil, "id" => nil}
      :unparsed -> %{"parse" => false, "admit" => false, "authentic" => nil, "id" => nil}
    end

    line = fn variant, frames, crash ->
      %{"case" => "a/b/0", "variant" => variant, "crash" => crash, "state" => nil}
      |> Map.merge(%{"frames" => Enum.map(frames, frame), "ops" => %{}})
    end

    corpus = fn frames ->
      variants = [
        %{"name" => "base", "frames" => ["g", "m"]},
        %{"name" => "map_repeated", "frames" => frames}
      ]

      %{"cases" => [%{"id" => "a/b/0", "class" => "custody", "variants" => variants}]}
    end

    report = fn base, variant, crash ->
      [line.("base", base, nil), line.("map_repeated", variant, crash)]
    end

    exit_of = fn frames, beam, peer ->
      Runner.decide_case(Runner.compare(corpus.(frames), beam, peer), "a/b/0", []).exit
    end

    good = report.([:ok, :ok], [:ok, :refused], nil)
    assert Runner.compare(corpus.(["g", "mm"]), good, good).records == []
    assert exit_of.(["g", "mm"], good, good) == 0

    # In each of these the runtimes agree with each other, so only this expectation fails.
    for {frames, bad} <- [
          {["g", "mm"], report.([:ok, :ok], [:ok, :ok], nil)},
          {["g", "mm"], report.([:ok, :ok], [:refused, :refused], nil)},
          {["g", "mm"], report.([:ok, :ok], [:refused, :ok], nil)},
          {["g", "mm"], report.([:ok, :ok], [:ok, :unparsed], nil)},
          {["g", "mm"], report.([:ok, :refused], [:ok, :refused], nil)},
          {["g", "mm"], report.([:ok, :ok], [:ok, :refused], "project")},
          {["g", "mm", "x"], report.([:ok, :ok], [:ok, :refused, :ok], nil)},
          {["g", "m"], report.([:ok, :ok], [:ok, :ok], nil)}
        ] do
      result = Runner.compare(corpus.(frames), bad, bad)
      assert result.records == []
      assert length(result.refusals) == 2
      assert exit_of.(frames, bad, bad) == 2
    end

    admitted = report.([:ok, :ok], [:ok, :ok], nil)

    assert ["peer did not refuse" <> _] =
             Runner.compare(corpus.(["g", "mm"]), good, admitted).refusals
  end

  # No committed case differs only between its variants, so this one is written by hand: the
  # two runtimes agree on both variants, and the variants differ.
  test "a replayed case that differs only between its variants fails" do
    line = fn variant, title ->
      state = %{"field" => %{"title" => ["b", title]}, "holder" => %{}}

      %{"case" => "a/b/0", "variant" => variant, "crash" => nil, "state" => state}
      |> Map.merge(%{"frames" => [], "ops" => %{}})
    end

    variants = [%{"name" => "base"}, %{"name" => "other"}]
    corpus = %{"cases" => [%{"id" => "a/b/0", "class" => "custody", "variants" => variants}]}
    report = [line.("base", "00"), line.("other", "01")]
    result = Runner.compare(corpus, report, report)

    assert Enum.sort(Enum.map(result.records, & &1["kind"])) == ["beam_variant", "peer_variant"]

    verdict = Runner.decide_case(result, "a/b/0", [])
    assert verdict.exit == 1
    assert verdict.message == "case a/b/0: 2 disagreements (allowlist not consulted)"

    same = [line.("base", "00"), line.("other", "00")]
    verdict = Runner.decide_case(Runner.compare(corpus, same, same), "a/b/0", [])
    assert verdict.exit == 0
    assert verdict.message == "case a/b/0: no disagreement (allowlist not consulted)"
  end

  test "an argument that is not understood is a harness failure, not the default run",
       %{tmp_dir: dir} do
    base = ["--peer", "beam", "--case", "101/baseline/0", "--out", Path.join(dir, "out")]
    assert {0, _} = Runner.run(base)

    for {extra, problem} <- [
          {["--sedes", "101"], "option --sedes is unknown or has no value"},
          {["--class"], "option --class is unknown or has no value"},
          {["extra"], "argument extra is not an option"},
          {["--case", "101/baseline/1"], "option --case is given twice"},
          {["--seeds", "101,x"], ~s(--seeds: "x" is not an integer)},
          {["--class", "baseline,txt"], ~s(--class: no class "txt")},
          {["--known", Path.join(dir, "missing.json")], "--known: no such file"},
          {["--known", dir], "--known: no such file"}
        ] do
      assert Runner.run(base ++ extra) == {2, ["harness: " <> problem, "exit 2"]}
    end

    assert Runner.run(["--peer", "nod"]) == {2, [~s(harness: --peer: no peer "nod"), "exit 2"]}
  end

  test "a missing node or tsx fails the tests that ask for the TypeScript judge",
       %{tmp_dir: dir} do
    assert node!("node", dir) == "node"
    assert_raise ExUnit.AssertionError, ~r/node is not on PATH/, fn -> node!(nil, dir) end

    assert_raise ExUnit.AssertionError, ~r/tsx is not installed/, fn ->
      node!("node", Path.join(dir, "missing"))
    end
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

    test "that repeats a line is a harness failure", %{tmp_dir: dir} do
      lines = baseline_lines()
      script = stub_peer(dir, report(lines ++ [hd(lines)]))

      {code, out, detail} = run(dir, stub_argv(script, @baseline_argv))

      assert code == 2
      assert detail["harness"] == ["peer report: 1 repeated variant lines"]
      assert "harness: peer report: 1 repeated variant lines" in out
    end

    test "that writes a line for a variant not in the corpus is a harness failure",
         %{tmp_dir: dir} do
      lines = baseline_lines()

      for unknown <- [%{"case" => "nothing/here/0"}, %{"variant" => "other"}] do
        script = stub_peer(dir, report(lines ++ [Map.merge(hd(lines), unknown)]))
        {code, _out, detail} = run(dir, stub_argv(script, @baseline_argv))

        assert code == 2
        assert detail["harness"] == ["peer report: 1 lines for no variant of the corpus"]
      end
    end

    # The clock is the test's own, so neither test waits for or depends on real time.
    test "whose exit status arrives after the deadline is a harness failure", %{tmp_dir: dir} do
      script = stub_peer(dir, report(baseline_lines()))
      argv = stub_argv(script, @baseline_argv) ++ ["--out", dir]

      # Readings: the start, the wait for output, and the arrival of the exit status.
      {code, lines} = Runner.run(argv, clock([0, 0, 600_001]))
      assert code == 2
      assert "harness: peer exited after the deadline" in lines

      {code, _lines} = Runner.run(argv, clock([0, 0, 600_000]))
      assert code == 0
    end

    test "that never stops writing is stopped at the deadline", %{tmp_dir: dir} do
      script = Path.join(dir, "endless.sh")
      sh = System.find_executable("sh")
      File.write!(script, "#!#{sh}\nwhile echo output; do :; done\n")
      File.chmod!(script, 0o755)

      # Each reading is 100 seconds after the one before it, and output is always waiting.
      argv = stub_argv(script, @baseline_argv) ++ ["--out", dir]
      {code, lines} = Runner.run(argv, clock(Enum.map(0..7, &(&1 * 100_000))))

      assert code == 2
      assert "harness: peer exited with status :timeout" in lines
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
      peer = baseline_with(&put_in(&1, ["state", "field", "surprise"], ["i", "1"]))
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

    # These tests run only when they are asked for, so a missing prerequisite fails them.
    setup do
      tsx = Path.expand("../../../../clients/lattice-client/node_modules/tsx", __DIR__)
      {:ok, node: node!(System.find_executable("node"), tsx)}
    end

    test "agrees with the BEAM on a honoured custody handoff", ctx do
      {code, lines, detail} = run(ctx.tmp_dir, ["--case", "custody/handoff/0"])

      assert detail["records"] == []
      assert code == 0
      assert "class custody: 1 cases, 0 disagreements" in lines
    end

    test "agrees with the BEAM on honest histories, with a relative output path", ctx do
      # A relative `--out` is resolved before the peer, which starts in another directory.
      relative = Path.relative_to_cwd(ctx.tmp_dir)

      {code, lines, detail} =
        run(relative, ["--class", "baseline", "--seeds", "101", "--known", "none"])

      assert code == 0
      assert detail["records"] == []
      assert "class baseline: 8 cases, 0 disagreements" in lines
    end

    test "reads a number spelling in a frame as the BEAM does", ctx do
      corpus = Corpus.build([101], classes: ["baseline"])
      kase = Enum.find(corpus["cases"], &(&1["profile"] == "matter"))
      [first | rest] = hd(kase["variants"])["frames"]
      text = Base.decode64!(first)
      spelled = String.replace(text, ~s("v":1}), ~s("v":1.0}))
      assert spelled != text

      variant = %{"name" => "base", "frames" => [Base.encode64(spelled) | rest]}
      corpus = %{corpus | "cases" => [%{kase | "variants" => [variant]}]}

      [beam] = BeamJudge.judge_corpus(corpus)
      [peer] = run_peer(ctx, corpus)

      assert hd(beam["frames"])["admit"] == false
      assert peer["frames"] == beam["frames"]
    end

    test "names the stage that threw, and keeps the verdicts delivery reached", ctx do
      corpus = Corpus.build([101], classes: ["baseline"])
      kase = Enum.find(corpus["cases"], &(&1["profile"] == "matter"))
      [honest] = run_peer(ctx, %{corpus | "cases" => [kase]})
      assert honest["crash"] == nil

      # A schema of a product whose command decoders were not used is refused by the
      # judging; one with no fields at all breaks the call where no error names the stage.
      for {schema, stage} <- [
            {%{"name" => "Treehouse.Space", "fields" => %{}}, "analyze"},
            {%{"name" => "T"}, "materialize"}
          ] do
        profiles = %{"matter" => %{"schema" => schema}}
        [line] = run_peer(ctx, %{corpus | "cases" => [kase], "profiles" => profiles})

        assert line["crash"] == stage
        assert line["frames"] == honest["frames"]
        assert line["state"] == nil
        assert Map.keys(line["ops"]) == Map.keys(honest["ops"])
        assert line["ops"] |> Map.values() |> Enum.all?(&(&1["verdict"] == "accepted"))
      end
    end

    test "projects every key, and keys and text in authority and gated fields, as the BEAM does",
         ctx do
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

      out =
        run_ts(ctx, %{"schema" => schema, "states" => states}, """
        console.log(JSON.stringify(input.states.map((s) => peer.projectState(input.schema, s))));
        """)

      assert out == [
               BeamJudge.project_state(Toolshed.Tool, %{}, %{}),
               BeamJudge.project_state(Toolshed.Tool, %{holder: nil}, %{}),
               BeamJudge.project_state(Toolshed.Tool, %{holder: "abcd"}, %{}),
               BeamJudge.project_state(Toolshed.Tool, %{holder: key}, %{}),
               BeamJudge.project_state(Toolshed.Tool, %{}, %{custody: key}),
               BeamJudge.project_state(Toolshed.Tool, %{surprise: 1}, %{})
             ]
    end

    test "tags a key apart from 32 characters of text", ctx do
      schema = Corpus.build_fixed([:custody])["profiles"]["tool"]["schema"]
      text = String.duplicate("a", 32)

      [as_text, as_key] =
        run_ts(
          ctx,
          %{
            "schema" => schema,
            "states" => [%{"holder" => text}, %{"holder" => Base.encode64(text)}]
          },
          """
          console.log(JSON.stringify(input.states.map((s) => peer.projectState(input.schema, s).field.holder)));
          """
        )

      assert as_text == ["b", Base.encode16(text, case: :lower)]
      assert as_key == ["k", Base.encode16(text, case: :lower)]
    end

    test "tells a key present with an undefined value from a missing key", ctx do
      [present, missing] =
        run_ts(ctx, %{}, """
        const schema = {name: "T", fields: {title: {merge: "lww"}}};
        console.log(JSON.stringify([peer.projectState(schema, {title: undefined}), peer.projectState(schema, {})]));
        """)

      assert present == %{"field" => %{"title" => ["undefined"]}, "holder" => %{}}
      assert missing == %{"field" => %{}, "holder" => %{}}
    end

    test "tells a byte array from a record, and refuses an object of an unknown class", ctx do
      out =
        run_ts(ctx, %{}, """
        class Unknown {}
        let refused = false;
        try { peer.tree(new Unknown()); } catch (e) { refused = e instanceof peer.ProjectionError; }
        console.log(JSON.stringify([peer.tree(Uint8Array.of(65)), peer.tree({"0": 65}), refused]));
        """)

      assert out == [["y", "41"], ["m", [[["b", "30"], ["i", "65"]]]], true]
    end

    test "refuses two authority fields that name one role, instead of merging them", ctx do
      out =
        run_ts(ctx, %{}, """
        const schema = {name: "T", fields: {a: {authority: "r"}, b: {authority: "r"}}};
        let refused = false;
        try { peer.projectState(schema, {a: "x", b: "y"}); } catch (e) { refused = e instanceof peer.ProjectionError; }
        console.log(JSON.stringify(refused));
        """)

      assert out == true
    end
  end

  defp node!(node, tsx) do
    unless node, do: flunk("node is not on PATH")
    unless File.dir?(tsx), do: flunk("tsx is not installed: run npm ci in clients/lattice-client")
    node
  end

  # The report lines of the peer script itself for `corpus`.
  defp run_peer(ctx, corpus) do
    base = Path.join(ctx.tmp_dir, "peer-#{System.unique_integer([:positive])}")
    File.write!(base <> ".json", Json.encode(Map.take(corpus, ["format", "cases", "profiles"])))
    client = Path.expand("../../../../clients/lattice-client", __DIR__)
    script = "test/support/judge_differential_peer.ts"
    args = ["--import", "tsx", script, base <> ".json", base <> ".jsonl"]
    {"", 0} = System.cmd(ctx.node, args, cd: client, stderr_to_stdout: true)
    {lines, []} = Runner.read_lines(base <> ".jsonl")
    lines
  end

  # A clock that returns `readings` in turn, then its last one again and again.
  defp clock(readings) do
    {:ok, agent} = Agent.start_link(fn -> readings end)

    fn ->
      Agent.get_and_update(agent, fn
        [last] -> {last, [last]}
        [now | rest] -> {now, rest}
      end)
    end
  end

  defp seed_list do
    path = Path.expand("../support/judge_differential/seeds.json", __DIR__)
    path |> File.read!() |> Jason.decode!() |> Map.fetch!("seeds")
  end

  # Runs `body` in Node with `peer` (the peer module) and `input` (decoded from `input`)
  # bound, and decodes the JSON it prints.
  defp run_ts(ctx, input, body) do
    path = Path.join(ctx.tmp_dir, "ts-input-#{System.unique_integer([:positive])}.json")
    File.write!(path, Jason.encode!(input))

    script = """
    const {readFileSync} = await import("node:fs");
    const peer = await import("./test/support/judge_differential_peer.ts");
    const input = JSON.parse(readFileSync(process.argv[1], "utf8"));
    #{body}
    """

    client = Path.expand("../../../../clients/lattice-client", __DIR__)

    {out, 0} =
      System.cmd(ctx.node, ["--import", "tsx", "--input-type=module", "-e", script, path],
        cd: client
      )

    Jason.decode!(out)
  end

  # The frame texts and replica of one honest `matter` history.
  defp baseline_texts do
    kase =
      Enum.find(Corpus.build([101], classes: ["baseline"])["cases"], &(&1["profile"] == "matter"))

    frames = Enum.map(hd(kase["variants"])["frames"], &Base.decode64!/1)
    %{replica: kase["replica"], frames: frames}
  end

  defp frames_of(corpus),
    do: for(c <- corpus["cases"], do: Enum.map(c["variants"], & &1["frames"]))
end
