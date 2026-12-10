defmodule Lattice2.JudgeDifferentialTest do
  @moduledoc """
  Row 767. The differential harness must report a difference before it is trusted to
  report none: the planted peer changes six honest cases, one per kind of difference, and
  these tests drive it through the same runner entry point and exit path as the Node peer.
  Stand-in peer processes write prepared reports to check the harness failures. Only the
  tests under "the TypeScript peer" need Node.
  """
  use ExUnit.Case, async: true

  alias JudgeDifferential.{BeamJudge, Corpus, Json, Runner}
  alias Lattice.Carrier.Wire

  @moduletag :tmp_dir

  @planted_buckets %{
    {"cross", "decode"} => ["planted/decode/0:base"],
    {"cross", "verdict"} => ["planted/verdict/1:base"],
    {"cross", "reason"} => ["planted/reason/2:base"],
    {"cross", "state"} => ["planted/state/3:base", "planted/variant/5:reversed"],
    {"cross", "crash"} => ["planted/crash/4:base"],
    {"peer_variant", "state"} => ["planted/variant/5:reversed"]
  }

  @planted_argv ["--peer", "planted", "--class", "baseline", "--seeds", "101"]

  defp pin({kind, dim}, ids, overrides \\ %{}) do
    Map.merge(
      %{
        "class" => "planted",
        "kind" => kind,
        "dimension" => dim,
        "row" => 767,
        "records" => length(ids),
        "ids_sha256" => Runner.ids_digest(ids)
      },
      overrides
    )
  end

  defp planted_pins, do: for({key, ids} <- @planted_buckets, do: pin(key, ids))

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

  defp by_bucket(detail), do: Map.new(detail["buckets"], &{{&1["kind"], &1["dimension"]}, &1})

  # A stand-in for Node: copies `report` over the report path, its last argument.
  defp stub_peer(dir, report) do
    sh = System.find_executable("sh") || flunk("sh is required")
    prepared = Path.join(dir, "prepared-#{System.unique_integer([:positive])}.jsonl")
    File.write!(prepared, report)
    script = Path.join(dir, "stub-#{System.unique_integer([:positive])}.sh")
    File.write!(script, "#!#{sh}\nfor last; do :; done\ncp '#{prepared}' \"$last\"\n")
    File.chmod!(script, 0o755)
    script
  end

  defp report(lines), do: Enum.map_join(lines, "", &(Json.encode(&1) <> "\n"))

  defp baseline_lines,
    do: BeamJudge.judge_corpus(Corpus.build([101], classes: ["baseline"]))

  defp stub_argv(script, rest),
    do: ["--peer", "node", "--node", script, "--known", "none"] ++ rest

  defp tree_digest(value),
    do: :crypto.hash(:sha256, Json.encode(value)) |> Base.encode16(case: :lower)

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

    found = Map.new(detail["buckets"], &{{&1["kind"], &1["dimension"]}, &1["ids"]})
    assert found == @planted_buckets
  end

  test "an allowlist that pins the planted differences exits 0", %{tmp_dir: dir} do
    {code, _lines, _detail} = run(dir, @planted_argv ++ ["--known", known(dir, planted_pins())])
    assert code == 0
  end

  test "a pinned count raised by one, and an extra entry, each exit 1", %{tmp_dir: dir} do
    raised =
      Enum.map(planted_pins(), fn
        %{"kind" => "cross", "dimension" => "decode"} = pin -> %{pin | "records" => 2}
        pin -> pin
      end)

    {code, _, _} = run(dir, @planted_argv ++ ["--known", known(dir, raised)])
    assert code == 1

    extra = [pin({"cross", "state"}, ["101/baseline/0:base"], %{"class" => "baseline"})]

    {code, lines, _} =
      run(dir, @planted_argv ++ ["--known", known(dir, extra ++ planted_pins())])

    assert code == 1
    assert "stale entry: baseline cross state" in lines
  end

  test "a pin with the right count but another id set exits 1", %{tmp_dir: dir} do
    swapped =
      Enum.map(planted_pins(), fn
        %{"kind" => "cross", "dimension" => "state"} = pin ->
          ids = ["planted/state/3:base", "planted/verdict/1:base"]
          %{pin | "ids_sha256" => Runner.ids_digest(ids)}

        pin ->
          pin
      end)

    {code, lines, _} = run(dir, @planted_argv ++ ["--known", known(dir, swapped)])

    assert code == 1
    assert Enum.any?(lines, &String.starts_with?(&1, "pin mismatch: planted cross state"))
  end

  test "an allowlist entry without the pin fields is a harness failure", %{tmp_dir: dir} do
    old_style = [%{"class" => "planted", "dimension" => "decode", "row" => 767, "cases" => 1}]

    {code, lines, _} =
      run(dir, @planted_argv ++ ["--known", known(dir, old_style ++ planted_pins())])

    assert code == 2
    assert "harness: allowlist has 1 malformed entries" in lines
  end

  test "--class checks only that class's pins", %{tmp_dir: dir} do
    other = pin({"cross", "state"}, ["101/text/0:base"], %{"class" => "text"})

    {code, _lines, _} =
      run(dir, @planted_argv ++ ["--known", known(dir, [other | planted_pins()])])

    # Neither `baseline` nor `planted` is the class of the extra pin, so it is not stale.
    assert code == 0
  end

  test "the same seed gives the same corpus and the same report twice", %{tmp_dir: dir} do
    classes = ["baseline", "text"]
    first = Corpus.build([101], classes: classes) |> Corpus.encode()
    second = Corpus.build([101], classes: classes) |> Corpus.encode()
    assert first == second

    # Another seed changes the frame bytes themselves, not only the case ids.
    assert frames_of(Corpus.build([101], classes: classes)) !=
             frames_of(Corpus.build([202], classes: classes))

    argv = @planted_argv ++ ["--known", "none"]
    {code_a, lines_a, _} = run(Path.join(dir, "a"), argv)
    {code_b, lines_b, _} = run(Path.join(dir, "b"), argv)
    without_path = &Enum.reject(&1, fn line -> String.starts_with?(line, "detail ") end)

    assert code_a == code_b
    assert without_path.(lines_a) == without_path.(lines_b)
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

  test "a replayed case is not judged against the allowlist", %{tmp_dir: dir} do
    {code, lines, _} =
      run(dir, ["--peer", "planted", "--case", "planted/variant/5", "--known", "/nonexistent"])

    assert code == 1
    assert "record case=planted/variant/5 variant=reversed kind=cross dimension=state" in lines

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

    assert line["state"]["fields"]["holder"] == tree_digest(BeamJudge.tree(recipient))
    refute line["state"]["fields"]["holder"] == tree_digest(BeamJudge.absent())
  end

  test "the BEAM projection hashes an absent field and a nil field differently" do
    state = %{description: "", condition_notes: [], holder: nil}
    with_nil = BeamJudge.project_state(Toolshed.Tool, state, %{custody: nil})
    missing = BeamJudge.project_state(Toolshed.Tool, Map.delete(state, :holder), %{})

    assert with_nil["fields"]["holder"] == tree_digest(["a", "nil"])
    assert missing["fields"]["holder"] == tree_digest(["absent"])
    assert with_nil["fields"]["holder:custody"] == tree_digest(["a", "nil"])
    assert missing["fields"]["holder:custody"] == tree_digest(["absent"])
    refute with_nil["digest"] == missing["digest"]
  end

  describe "a stand-in peer process" do
    test "that writes no result lines is a harness failure", %{tmp_dir: dir} do
      script = stub_peer(dir, "")

      {code, lines, detail} =
        run(dir, stub_argv(script, ["--class", "baseline", "--seeds", "101"]))

      assert code == 2
      assert "harness: peer report: 8 variants with no line" in lines
      assert [%{"kind" => "cross", "dimension" => "crash", "records" => 8}] = detail["buckets"]
    end

    test "that writes a line that does not decode is a harness failure", %{tmp_dir: dir} do
      script = stub_peer(dir, report(baseline_lines()) <> "{not json\n")

      {code, lines, detail} =
        run(dir, stub_argv(script, ["--class", "baseline", "--seeds", "101"]))

      assert code == 2
      assert "harness: peer report: 1 report lines do not decode" in lines
      assert detail["records"] == []
    end

    test "that writes a line without the report shape is a harness failure", %{tmp_dir: dir} do
      [first | rest] = baseline_lines()
      script = stub_peer(dir, report([%{first | "frames" => "none"} | rest]))

      {code, lines, _} = run(dir, stub_argv(script, ["--class", "baseline", "--seeds", "101"]))

      assert code == 2
      assert "harness: peer report: 1 lines without the report shape" in lines
    end

    test "that exits 0 with its last line cut off is a harness failure", %{tmp_dir: dir} do
      text = report(baseline_lines())
      script = stub_peer(dir, binary_part(text, 0, byte_size(text) - 20))

      {code, lines, _} = run(dir, stub_argv(script, ["--class", "baseline", "--seeds", "101"]))

      assert code == 2
      assert "harness: peer report: the report ends inside a line" in lines
      assert "harness: peer report: 1 variants with no line" in lines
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

      # The stand-in agrees with the BEAM everywhere except one verdict and the state of
      # that variant; both differences must be kept, not only the earlier one.
      peer =
        Enum.map(by[id], fn
          %{"variant" => ^variant} = line ->
            [op | _] = line["ops"] |> Map.keys() |> Enum.sort()

            line
            |> put_in(["state", "digest"], String.duplicate("0", 64))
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
      kinds = MapSet.new(detail["records"], &{&1["variant"], &1["kind"], &1["dimension"]})
      assert MapSet.member?(kinds, {variant, "beam_variant", "verdict"})
      assert MapSet.member?(kinds, {variant, "cross", "state"})
      assert MapSet.member?(kinds, {variant, "cross", "verdict"})

      assert "record case=#{id} variant=#{variant} kind=cross dimension=state" in out
    end

    test "that exits with a failure is a harness failure", %{tmp_dir: dir} do
      false_path = System.find_executable("false") || flunk("false is required")

      {code, lines, _} =
        run(dir, stub_argv(false_path, ["--class", "baseline", "--seeds", "101"]))

      assert code == 2
      assert Enum.any?(lines, &String.starts_with?(&1, "harness: peer exited"))
    end
  end

  describe "the TypeScript peer" do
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

    test "projects absent, null, text and a key in a gated field as the BEAM does", ctx do
      unless ctx[:skip] do
        schema = Corpus.build_fixed([:custody])["profiles"]["tool"]["schema"]
        key = :binary.copy(<<7>>, 32)

        states = [
          %{},
          %{"holder" => nil},
          %{"holder" => "abcd"},
          %{"holder" => Base.encode64(key)}
        ]

        input = Path.join(ctx.tmp_dir, "projection.json")
        File.write!(input, Jason.encode!(%{"schema" => schema, "states" => states}))

        script = """
        const {readFileSync} = await import("node:fs");
        const peer = await import("./test/support/judge_differential_peer.ts");
        const {schema, states} = JSON.parse(readFileSync(process.argv[1], "utf8"));
        console.log(JSON.stringify(states.map((s) => peer.projectState(schema, s).fields.holder)));
        """

        client = Path.expand("../../../../clients/lattice-client", __DIR__)

        {out, 0} =
          System.cmd(
            ctx.node,
            ["--import", "tsx", "--input-type=module", "-e", script, input],
            cd: client
          )

        assert Jason.decode!(out) == [
                 tree_digest(BeamJudge.absent()),
                 tree_digest(BeamJudge.tree(nil)),
                 tree_digest(BeamJudge.tree("abcd")),
                 tree_digest(BeamJudge.tree(key))
               ]
      end
    end
  end

  defp verdicts(line), do: Map.new(line["ops"], fn {id, v} -> {id, v["verdict"]} end)

  defp frames_of(corpus),
    do: for(c <- corpus["cases"], do: Enum.map(c["variants"], & &1["frames"]))
end
