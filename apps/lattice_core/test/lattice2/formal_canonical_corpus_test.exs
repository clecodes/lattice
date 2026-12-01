defmodule Lattice.FormalCanonicalCorpusTest do
  @moduledoc """
  Keeps `formal/vectors/canonical_v1.json` equal to what `Lattice.Canonical` does
  today. The Lean oracle checks the same file, so together they pin the model to
  the shipped encoder.

  Regenerate with `LATTICE_FORMAL_REGEN=1 mix test <this file>` and review the diff.
  """
  use ExUnit.Case, async: true

  alias Lattice.Canonical
  alias Lattice.Canonical.Atom, as: Token
  alias Lattice.FormalCanonicalCorpus, as: Corpus

  # Runs before every test in the module, so one command regenerates and then verifies.
  setup_all do
    if System.get_env("LATTICE_FORMAL_REGEN") == "1", do: Corpus.write!(Corpus.build())
    :ok
  end

  test "every committed case is what the BEAM encoder does now" do
    cases = Corpus.read!()
    assert length(cases) > 400

    for %{"name" => name, "term" => json} = c <- cases do
      term = Corpus.from_json(json)
      assert Corpus.to_json(term) |> normalize() == normalize(json), name
      assert Map.take(c, ["bytes", "reject"]) == Corpus.outcome(term), name
    end
  end

  test "the committed file names the encoder's current suite" do
    assert Corpus.suite!() == Canonical.suite()
  end

  # Without this, a change to the hand cases, the generator, its seed or its count
  # would leave the suite green while it replayed only the old committed file.
  test "the committed cases are the ones the hand list and the seeded generator define now" do
    built = Corpus.build()
    committed = Corpus.read!()

    assert Enum.map(built, & &1["name"]) == Enum.map(committed, & &1["name"])

    for {b, c} <- Enum.zip(built, committed) do
      assert normalize(b["term"]) == normalize(c["term"]), b["name"]
      assert Map.take(b, ["bytes", "reject"]) == Map.take(c, ["bytes", "reject"]), b["name"]
    end
  end

  test "the corpus holds both accepted and rejected cases" do
    cases = Corpus.read!()
    assert Enum.count(cases, &Map.has_key?(&1, "reject")) >= 6
    assert Enum.count(cases, &Map.has_key?(&1, "bytes")) >= 400
  end

  test "an atom and the token naming it share bytes, except nil, true and false" do
    for atom <- Corpus.atoms() ++ [:"", :é] do
      assert Canonical.term(atom) == Canonical.term(%Token{name: Atom.to_string(atom)})
    end

    for literal <- [nil, true, false] do
      refute Canonical.term(literal) == Canonical.term(%Token{name: Atom.to_string(literal)})
    end
  end

  # Map and set entry order in the JSON form is not significant.
  defp normalize(["map", pairs]),
    do: ["map", pairs |> Enum.map(fn [k, v] -> [normalize(k), normalize(v)] end) |> Enum.sort()]

  defp normalize(["set", xs]), do: ["set", xs |> Enum.map(&normalize/1) |> Enum.sort()]
  defp normalize([tag, xs]) when tag in ["list", "tuple"], do: [tag, Enum.map(xs, &normalize/1)]
  defp normalize(other), do: other
end
