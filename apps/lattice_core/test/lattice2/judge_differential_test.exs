defmodule Lattice2.JudgeDifferentialTest do
  @moduledoc """
  Row 767. The differential harness must report a difference before it is trusted to
  report none: the planted peer changes six honest cases, one per kind of difference, and
  these tests drive it through the same runner entry point and exit path as the Node peer.
  They need no Node and use only a small seed list.
  """
  use ExUnit.Case, async: true

  alias JudgeDifferential.{Corpus, Runner}

  @moduletag :tmp_dir

  @planted_pins [
    %{"class" => "planted", "dimension" => "decode", "row" => 767, "cases" => 1},
    %{"class" => "planted", "dimension" => "verdict", "row" => 767, "cases" => 1},
    %{"class" => "planted", "dimension" => "reason", "row" => 767, "cases" => 1},
    %{"class" => "planted", "dimension" => "state", "row" => 767, "cases" => 1},
    %{"class" => "planted", "dimension" => "crash", "row" => 767, "cases" => 2}
  ]

  defp run(dir, argv) do
    {code, lines} = Runner.run(argv ++ ["--out", dir])
    detail = dir |> Path.join("detail.json") |> File.read!() |> Jason.decode!()
    {code, lines, detail}
  end

  defp known(dir, entries) do
    path = Path.join(dir, "known.json")
    File.write!(path, Jason.encode!(entries))
    path
  end

  test "the BEAM judge as its own peer agrees with itself", %{tmp_dir: dir} do
    {code, _lines, detail} =
      run(dir, ["--peer", "beam", "--class", "baseline", "--seeds", "101", "--known", "none"])

    assert code == 0
    assert detail["disagreements"] == []
  end

  test "the planted peer yields exactly the six planted differences", %{tmp_dir: dir} do
    {code, _lines, detail} =
      run(dir, ["--peer", "planted", "--class", "baseline", "--seeds", "101", "--known", "none"])

    assert code == 1
    by_dimension = Map.new(detail["disagreements"], &{&1["dimension"], &1})
    refute Enum.any?(detail["disagreements"], &(&1["class"] == "baseline"))
    assert Enum.all?(detail["disagreements"], &(&1["class"] == "planted"))

    assert Enum.map(by_dimension["decode"]["cases"], &case_kind/1) == ["decode"]
    assert Enum.map(by_dimension["verdict"]["cases"], &case_kind/1) == ["verdict"]
    assert Enum.map(by_dimension["reason"]["cases"], &case_kind/1) == ["reason"]
    assert Enum.map(by_dimension["state"]["cases"], &case_kind/1) == ["state"]
    assert Enum.map(by_dimension["crash"]["cases"], &case_kind/1) == ["crash", "no_result"]
    assert detail["disagreements"] |> Enum.flat_map(& &1["cases"]) |> length() == 6
  end

  test "an allowlist that pins the planted differences exits 0", %{tmp_dir: dir} do
    pins = known(dir, @planted_pins)

    {code, _lines, _detail} =
      run(dir, ["--peer", "planted", "--class", "baseline", "--seeds", "101", "--known", pins])

    assert code == 0
  end

  test "a pinned count raised by one, and an extra entry, each exit 1", %{tmp_dir: dir} do
    raised =
      Enum.map(@planted_pins, fn
        %{"dimension" => "state"} = pin -> %{pin | "cases" => 2}
        pin -> pin
      end)

    argv = ["--peer", "planted", "--class", "baseline", "--seeds", "101", "--known"]
    {code, _, _} = run(dir, argv ++ [known(dir, raised)])
    assert code == 1

    extra = [
      %{"class" => "text", "dimension" => "state", "row" => 767, "cases" => 1} | @planted_pins
    ]

    {code, _, _} = run(dir, argv ++ [known(dir, extra)])
    assert code == 1
  end

  test "the same seed gives a byte-identical corpus twice" do
    classes = ["baseline", "text"]
    first = Corpus.build([101], classes: classes) |> Corpus.encode()
    second = Corpus.build([101], classes: classes) |> Corpus.encode()
    assert first == second

    # Another seed changes the frame bytes themselves, not only the case ids.
    assert frames_of(Corpus.build([101], classes: classes)) !=
             frames_of(Corpus.build([202], classes: classes))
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

  test "a fixed chain case is replayed through the class and case selectors", %{tmp_dir: dir} do
    # The cheapest chain case; the selectors must run it and not compare zero cases.
    {code, lines, _} =
      run(dir, ["--peer", "beam", "--case", "chain/chain/0", "--known", "none"])

    assert code == 0
    assert "class chain: 1 cases, 0 disagreements" in lines

    {code, _lines, detail} =
      run(dir, ["--peer", "beam", "--case", "nothing/here/0", "--known", "none"])

    assert code == 2
    assert detail["harness"] == ["no cases were selected"]
  end

  test "an unpinned disagreement prints the case ids needed to replay it", %{tmp_dir: dir} do
    {code, lines, detail} =
      run(dir, ["--peer", "planted", "--class", "baseline", "--seeds", "101", "--known", "none"])

    assert code == 1

    ids = detail["disagreements"] |> Enum.flat_map(& &1["cases"])
    assert length(ids) == 6
    assert Enum.all?(ids, &(("  case " <> &1) in lines))
  end

  test "a report cut off mid-line keeps the complete lines before it", %{tmp_dir: dir} do
    path = Path.join(dir, "cut.jsonl")
    good = ~s({"case":"a","variant":"base","crash":null})
    File.write!(path, good <> "\n" <> ~s({"case":"b","vari))

    assert [%{"case" => "a"}] = Runner.read_lines(path)
  end

  test "a variant that cannot be read does not stop the variants after it" do
    corpus = Corpus.build([101], classes: ["baseline"])
    [first | rest] = corpus["cases"]

    broken = %{
      first
      | "variants" => [%{"name" => "base", "frames" => ["@@ not base64 @@"]}]
    }

    lines = JudgeDifferential.BeamJudge.judge_corpus(%{corpus | "cases" => [broken | rest]})
    assert length(lines) == length(corpus["cases"])
    assert hd(lines)["crash"] != nil
    assert Enum.all?(tl(lines), &(&1["crash"] == nil))
  end

  test "the custody handoff case is honoured and puts the recipient in state" do
    [line] = JudgeDifferential.BeamJudge.judge_corpus(Corpus.build_fixed([:custody]))

    assert line["crash"] == nil
    assert line["ops"] |> Map.values() |> Enum.all?(&(&1["verdict"] == "honoured"))

    nil_digest =
      :crypto.hash(:sha256, JudgeDifferential.Json.encode(JudgeDifferential.BeamJudge.tree(nil)))
      |> Base.encode16(case: :lower)

    assert line["state"]["fields"]["holder"] != nil_digest
  end

  describe "the TypeScript peer" do
    @describetag timeout: 300_000

    setup do
      node = System.find_executable("node")
      tsx = Path.expand("../../../../clients/lattice-client/node_modules/tsx", __DIR__)

      if node && File.dir?(tsx), do: :ok, else: {:ok, skip: true}
    end

    test "agrees with the BEAM on a honoured custody handoff", ctx do
      unless ctx[:skip] do
        {code, lines, detail} =
          run(ctx.tmp_dir, ["--case", "custody/handoff/0", "--known", "none"])

        assert detail["disagreements"] == []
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
        assert detail["disagreements"] == []
        assert "class baseline: 8 cases, 0 disagreements" in lines
      end
    end
  end

  test "the report the peer wrote decides, not the BEAM's own", %{tmp_dir: dir} do
    sh = System.find_executable("sh")

    if sh do
      # A stand-in peer that exits cleanly and writes a report holding no result lines.
      script = Path.join(dir, "silent_peer.sh")
      File.write!(script, "#!/bin/sh\nfor last; do :; done\n: > \"$last\"\n")
      File.chmod!(script, 0o755)

      {code, _lines, detail} =
        run(dir, [
          "--peer",
          "node",
          "--node",
          script,
          "--class",
          "baseline",
          "--seeds",
          "101",
          "--known",
          "none"
        ])

      # Baseline cases that disagree are a harness failure.
      assert code == 2
      assert [%{"dimension" => "crash", "cases" => cases}] = detail["disagreements"]
      assert length(cases) == 8
    end
  end

  test "a peer that exits with a failure is a harness failure", %{tmp_dir: dir} do
    false_path = System.find_executable("false")

    if false_path do
      {code, lines, _} =
        run(dir, [
          "--peer",
          "node",
          "--node",
          false_path,
          "--class",
          "baseline",
          "--seeds",
          "101",
          "--known",
          "none"
        ])

      assert code == 2
      assert Enum.any?(lines, &String.starts_with?(&1, "harness: peer exited"))
    end
  end

  defp frames_of(corpus),
    do: for(c <- corpus["cases"], do: Enum.map(c["variants"], & &1["frames"]))

  defp case_kind(id), do: id |> String.split("/") |> Enum.at(1)
end
