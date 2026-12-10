defmodule Lattice.FormalReduceCorpusTest do
  @moduledoc """
  Keeps `formal/vectors/reduce_v1.json` equal to what `Lattice.Reduce` does today.
  The Lean oracle reduces the same file, so together they pin the model that the
  determinism theorem is about to the shipped reducer.

  Regenerate with `LATTICE_FORMAL_REGEN=1 mix test <this file>` and review the diff.
  """
  use ExUnit.Case, async: true

  alias Lattice.FormalReduceCorpus, as: Corpus

  # Runs before every test in the module, so one command regenerates and then verifies.
  setup_all do
    if System.get_env("LATTICE_FORMAL_REGEN") == "1", do: Corpus.write!(Corpus.build())
    :ok
  end

  test "every committed case is what the BEAM reducer does now" do
    %{"fields" => fields, "cases" => cases} = Corpus.read!()

    assert fields == for({name, kind} <- Corpus.fields(), do: [Atom.to_string(name), kind])
    assert length(cases) > 300

    for c <- cases do
      assert Corpus.expect(c) == c["expect"], c["name"]
    end
  end

  # Without this, a change to the hand cases, the generator, its seed or its count
  # would leave the suite green while it replayed only the old committed file.
  test "the committed cases are the ones the hand list and the seeded generator define now" do
    built = Corpus.build()
    %{"cases" => committed} = Corpus.read!()

    assert Enum.map(built, & &1["name"]) == Enum.map(committed, & &1["name"])

    for {b, c} <- Enum.zip(built, committed) do
      assert b == c, b["name"]
    end
  end

  test "the corpus reaches the behaviours the model has to match" do
    %{"cases" => cases} = Corpus.read!()
    effects = for c <- cases, op <- c["ops"], effect <- op["effects"], do: Enum.at(effect, 1)

    for kind <- ~w(write add remove append insert delete edit) do
      assert Enum.count(effects, &(&1 == kind)) >= 50, kind
    end

    assert Enum.count(cases, & &1["frontier"]) >= 50
    assert Enum.count(cases, &(&1["quarantine"] != [])) >= 100
    assert Enum.count(cases, fn c -> Enum.any?(c["ops"], &(&1["kind"] == "authority")) end) >= 50

    # Elements with an indexed id, which only a multi-insert operation produces.
    indexed = fn c ->
      Enum.any?(c["expect"]["messages"] ++ c["expect"]["notes"], fn [id, _] ->
        String.contains?(id, Base.encode16("#effect:", case: :lower))
      end)
    end

    assert Enum.count(cases, indexed) >= 20
  end
end
