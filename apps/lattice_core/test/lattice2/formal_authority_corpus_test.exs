defmodule Lattice.FormalAuthorityCorpusTest do
  @moduledoc """
  Keeps `formal/vectors/authority_v1.json` equal to what `Lattice.Authority` and
  `Lattice.state` do today. The Lean oracle judges the same file, so together they
  pin the model that the quarantine theorems are about to the shipped judge.

  Regenerate with `LATTICE_FORMAL_REGEN=1 mix test <this file>` and review the diff.
  """
  use ExUnit.Case, async: true

  alias Lattice.FormalAuthorityCorpus, as: Corpus

  # Reasons the Lean model can give. `delegation_cycle` is modelled but absent:
  # a delegation id is a hash over its parent id, so no honest world builds a cycle.
  @modelled ~w(
    bad_command_arity bad_delegation_sig capability_not_visible capability_wrong_audience
    double_transfer impostor_genesis invalid_capability invalid_genesis invalid_parent
    invalid_succession invalid_transfer lease_expired malformed_command malformed_term
    missing_parent no_capability nongenesis_root not_attenuated not_holder
    operation_not_granted premature_succession revoked_capability role_not_granted
    stale_beacon stale_holder transfer_not_holder unauthorized_beacon unauthorized_genesis
    unauthorized_revoke unauthorized_succession unauthorized_tombstone unknown_command
    unrooted_delegation wrong_replica
  )

  # Runs before every test in the module, so one command regenerates and then verifies.
  setup_all do
    if System.get_env("LATTICE_FORMAL_REGEN") == "1", do: Corpus.write!(Corpus.build())
    :ok
  end

  test "the committed file is what the BEAM judge produces now" do
    built = Corpus.build()
    committed = Map.new(Corpus.read!()["cases"], &{&1["name"], &1})

    # Name the first case that moved before comparing the two files as a whole.
    for c <- built do
      assert Jason.decode!(Jason.encode!(c)) == committed[c["name"]], c["name"]
    end

    assert Corpus.render(built) == File.read!(Corpus.path())
  end

  test "the corpus reaches the behaviours the model has to match" do
    %{"cases" => cases} = Corpus.read!()
    assert length(cases) > 200

    reasons = for c <- cases, [_, reason] <- c["expect"]["reasons"], do: reason
    counts = Enum.frequencies(reasons)

    # Nothing outside the modelled legacy family: no continuation, witness or recovery verdicts.
    assert Map.keys(counts) -- @modelled == []
    for reason <- @modelled, do: assert(Map.get(counts, reason, 0) >= 3, reason)

    bodies = for c <- cases, op <- c["ops"], do: hd(op["body"])

    for body <- ~w(genesis grant transfer succeed revoke heartbeat beacon) do
      assert Enum.count(bodies, &(&1 == body)) >= 100, body
    end

    honoured = fn c -> length(c["ops"]) - length(c["expect"]["reasons"]) end
    assert cases |> Enum.map(honoured) |> Enum.sum() >= 1000

    assert Enum.count(cases, & &1["frontier"]) >= 40
    assert Enum.count(cases, &(&1["expect"]["beacons"] != [])) >= 30

    assert Enum.count(cases, fn c -> Enum.any?(c["expect"]["holders"], &Enum.at(&1, 1)) end) >=
             100

    # Roles that changed hands, so acquisition records are exercised.
    moved = fn c ->
      Enum.any?(c["expect"]["acquisitions"], fn [_, ops] -> length(ops) >= 2 end)
    end

    assert Enum.count(cases, moved) >= 30
  end
end
