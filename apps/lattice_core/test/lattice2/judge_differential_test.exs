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
    refute first == Corpus.build([202], classes: classes) |> Corpus.encode()
  end

  defp case_kind(id), do: id |> String.split("/") |> Enum.at(1)
end
