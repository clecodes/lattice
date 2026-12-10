defmodule Treehouse.CatalogIncomingOrderTest do
  use ExUnit.Case, async: true, group: :node_subprocess_b

  alias Treehouse.CatalogTrust

  @client Path.expand("../../../../clients/lattice-client", __DIR__)

  # Legitimately long CPU work, not a hang: an ~8 s TS signing probe, then a BEAM
  # pass that re-judges every case in 4 frame/rejected orderings. Measured 11 s
  # unloaded; the BEAM half alone took 51.5 s under 16-hog `+S 4:4` load
  # (2026-11-02, row 342), so the default 60 s leaves no headroom.
  @tag timeout: 180_000
  test "incoming signatures precede missing ancestors and unsupported vocabulary" do
    {json, 0} =
      System.cmd("node", ["--import", "tsx", "test/support/catalog_incoming_order_probe.ts"],
        cd: @client
      )

    raw = Jason.decode!(json)
    r = raw["review"]

    review = %{
      version: 1,
      product: :treehouse,
      space: r["space"],
      space_root: Base.decode64!(r["spaceRoot"]),
      bootstrap_id: r["bootstrapId"],
      observed_bootstrap_ids: r["observedBootstrapIds"],
      disposition: :pin_exact_observed_bootstrap
    }

    baseline = raw["baselineHistory"]

    %{kind: :propose, next: installed} =
      CatalogTrust.prepare_installation(%{
        review: review,
        history: %{replica: baseline["replica"], frames: baseline["frames"], rejected: []},
        store: %{kind: :verified_fresh, expected: %{trust_revision: 0, history_generation: 0}}
      })

    for c <- raw["cases"],
        frames <- [c["history"]["frames"], Enum.reverse(c["history"]["frames"])],
        raw_rejected <- [c["history"]["rejected"], Enum.reverse(c["history"]["rejected"])] do
      if c["name"] in [
           "extra-header-and-missing",
           "wrong-version-and-missing",
           "missing-version-and-missing"
         ] do
        assert c["ts"]["reason"] == "invalid_verified_history"
        assert c["ts"]["detail"]["ids"] == []
      end

      expected = %{
        "null-unleased-expiry-complete" => {"reject", "unsupported_cutoff"},
        "null-unleased-expiry-partial" => {"reject", "trust_pending"},
        "numeric-scalar-complete" => {"propose", nil},
        "numeric-scalar-partial" => {"reject", "trust_pending"},
        "small-text-scalar-complete" => {"reject", "unsupported_cutoff"},
        "small-text-scalar-partial" => {"reject", "trust_pending"},
        "extra-delegation-field-partial" => {"reject", "invalid_verified_history"},
        "extra-delegation-field-complete" => {"reject", "invalid_verified_history"},
        "missing-delegation-parent-partial" => {"reject", "invalid_verified_history"},
        "missing-delegation-parent-complete" => {"reject", "invalid_verified_history"},
        "canonical-bin-partial" => {"reject", "trust_pending"},
        "canonical-delegation-bytes-partial" => {"reject", "trust_pending"},
        "padbits-bin-partial" => {"reject", "invalid_verified_history"},
        "padbits-bin-complete" => {"reject", "invalid_verified_history"},
        "padbits-delegation-issuer-partial" => {"reject", "invalid_verified_history"},
        "padbits-delegation-issuer-complete" => {"reject", "invalid_verified_history"},
        "padbits-delegation-audience-partial" => {"reject", "invalid_verified_history"},
        "padbits-delegation-audience-complete" => {"reject", "invalid_verified_history"},
        "padbits-delegation-sig-partial" => {"reject", "invalid_verified_history"},
        "padbits-delegation-sig-complete" => {"reject", "invalid_verified_history"},
        "unknown-delegation-complete" => {"reject", "unsupported_cutoff"},
        "unknown-delegation-partial" => {"reject", "trust_pending"},
        "forged-unknown-delegation-complete" => {"reject", "invalid_verified_history"},
        "forged-unknown-delegation-partial" => {"reject", "invalid_verified_history"},
        "signed-unknown-and-missing" => {"reject", "trust_pending"},
        "forged-unknown-and-missing" => {"reject", "invalid_verified_history"},
        "signed-known-and-multiple-missing" => {"reject", "trust_pending"},
        "duplicate-signed-deps" => {"reject", "trust_pending"},
        "changed-signed-deps" => {"reject", "invalid_verified_history"},
        "forged-known-and-multiple-missing" => {"reject", "invalid_verified_history"},
        "signed-unknown-complete" => {"reject", "unsupported_cutoff"},
        "forged-unknown-complete" => {"reject", "invalid_verified_history"},
        "nested-unknown-and-missing" => {"reject", "trust_pending"},
        "duplicate-unknown-id" => {"reject", "invalid_verified_history"},
        "partial-with-later-forgery" => {"reject", "invalid_verified_history"},
        "partial-with-earlier-forgery" => {"reject", "invalid_verified_history"},
        "partial-wrong-replica" => {"reject", "invalid_verified_history"},
        "unique-map-control" => {"reject", "trust_pending"},
        "unique-mapset-control" => {"reject", "trust_pending"},
        "canonical-integer-control" => {"reject", "trust_pending"},
        "duplicate-map-key-and-missing" => {"reject", "invalid_verified_history"},
        "duplicate-mapset-and-missing" => {"reject", "invalid_verified_history"},
        "alternate-integer-and-missing" => {"reject", "invalid_verified_history"},
        "unknown-kind-complete" => {"reject", "unsupported_cutoff"},
        "unknown-kind-partial" => {"reject", "trust_pending"},
        "push-64000-complete" => {"propose", nil},
        "push-64001-complete" => {"reject", "unsupported_cutoff"},
        "push-64000-partial" => {"reject", "trust_pending"},
        "push-64001-partial" => {"reject", "trust_pending"},
        "map-65-delegation-leaf-complete" => {"reject", "unsupported_cutoff"},
        "map-65-delegation-leaf-partial" => {"reject", "trust_pending"},
        "map-64-delegation-leaf-complete" => {"propose", nil},
        "map-64-delegation-leaf-partial" => {"reject", "trust_pending"},
        "map-depth-64-complete" => {"propose", nil},
        "map-depth-65-complete" => {"reject", "unsupported_cutoff"},
        "map-depth-66-complete" => {"reject", "invalid_verified_history"},
        "map-depth-65-partial" => {"reject", "trust_pending"},
        "map-depth-66-partial" => {"reject", "invalid_verified_history"},
        "depth-64-complete" => {"propose", nil},
        "depth-65-complete" => {"reject", "unsupported_cutoff"},
        "depth-66-complete" => {"reject", "invalid_verified_history"},
        "depth-65-partial" => {"reject", "trust_pending"},
        "depth-66-partial" => {"reject", "invalid_verified_history"},
        "genuine-unknown-mislabeled-rejected" => {"reject", "invalid_verified_history"},
        "forged-unknown-rejected" => {"reject", "unsupported_cutoff"},
        "empty-id-rejected" => {"reject", "unsupported_cutoff"},
        "forged-same-id-rejected" => {"propose", nil},
        "partial-with-genuine-rejected" => {"reject", "invalid_verified_history"},
        "extra-rejected-record-field" => {"reject", "invalid_verified_history"},
        "mixed-rejected-integrity" => {"reject", "invalid_verified_history"}
      }

      if Map.has_key?(expected, c["name"]),
        do: assert({c["ts"]["kind"], c["ts"]["reason"]} == expected[c["name"]])

      if String.starts_with?(c["name"], "forged-depth-") or
           String.starts_with?(c["name"], "forged-unknown-kind-") do
        assert c["ts"]["reason"] == "invalid_verified_history"
        assert c["ts"]["detail"]["ids"] == []
      end

      if c["name"] == "map-64-delegation-leaf-complete" do
        [frame] = Enum.filter(frames, fn f -> match?(["map", _], f["body"]) end)
        assert {:ok, _} = Lattice.Carrier.Wire.decode_op(frame)
      end

      if c["name"] == "depth-65-complete" do
        # The producer adds exactly one nested domain term to the valid baseline.
        [frame] = Enum.filter(frames, fn f -> match?(["list", _], f["body"]) end)
        assert {:ok, _} = Lattice.Carrier.Wire.authenticate_observation(frame)
        assert {:error, :malformed_op} = Lattice.Carrier.Wire.decode_op(frame)
      end

      if String.starts_with?(c["name"], "padbits-") do
        alias_frame = List.last(c["history"]["frames"])
        # Row 214: ordinary op decoding refuses pad-bit aliases too, like TypeScript.
        assert {:error, :malformed_op} = Lattice.Carrier.Wire.decode_op(alias_frame)
        canonical_frame = canonical_base64(alias_frame)
        assert {:ok, _} = Lattice.Carrier.Wire.decode_op(canonical_frame)
        refute canonical_frame == alias_frame
        assert {:ok, _} = Lattice.Carrier.Wire.authenticate_observation(canonical_frame)

        assert {:error, :malformed_op} =
                 Lattice.Carrier.Wire.authenticate_observation(alias_frame)
      end

      rejected = Enum.map(raw_rejected, &decode_rejected/1)
      history = %{replica: c["history"]["replica"], frames: frames, rejected: rejected}

      actual =
        CatalogTrust.prepare_installation(%{
          review: review,
          history: history,
          store: %{kind: :verified_fresh, expected: %{trust_revision: 0, history_generation: 0}}
        })

      assert Atom.to_string(actual.kind) == c["ts"]["kind"], c["name"]
      assert if(actual.reason, do: Atom.to_string(actual.reason)) == c["ts"]["reason"], c["name"]
      assert actual.detail.ids == c["ts"]["detail"]["ids"], c["name"]

      evaluated =
        CatalogTrust.evaluate(%{
          installed: installed,
          expected: %{trust_revision: 0, history_generation: 0},
          incoming: %{catalogs: [], rotations: [], histories: [history], cutoff_proofs: []}
        })

      assert Atom.to_string(evaluated.kind) == c["tsEvaluation"]["kind"],
             "evaluation #{c["name"]}"

      assert if(evaluated.reason, do: Atom.to_string(evaluated.reason)) ==
               c["tsEvaluation"]["reason"],
             "evaluation #{c["name"]}"

      assert evaluated.detail.ids == c["tsEvaluation"]["detail"]["ids"], "evaluation #{c["name"]}"

      if Map.has_key?(expected, c["name"]) do
        {kind, reason} = expected[c["name"]]
        assert Atom.to_string(evaluated.kind) == kind, c["name"]

        evaluation_reason = evaluation_reason(c["name"], kind, reason)

        assert if(evaluated.reason, do: Atom.to_string(evaluated.reason)) == evaluation_reason,
               c["name"]

        ids = if reason == "trust_pending", do: missing_ids(frames), else: []
        assert actual.detail.ids == ids, c["name"]
        assert evaluated.detail.ids == ids, c["name"]
      end
    end
  end

  @tag timeout: 180_000
  test "raw observation resource budgets are exact at their actual maxima" do
    {output, status} =
      System.cmd(
        "node",
        [
          "--import",
          "tsx",
          "--test",
          "test/treehouse_catalog_raw_bounds.ts",
          "test/treehouse_catalog_observation_safety.ts"
        ],
        cd: @client
      )

    assert status == 0, output
  end

  @tag :tmp_dir
  test "fresh BEAM unknown-name frames match the actual TS owner without atom interning", %{
    tmp_dir: dir
  } do
    alias Lattice.{Canonical, Op}
    alias Lattice.Carrier.Wire
    alias Treehouse.CatalogTrustVectors
    f = CatalogTrustVectors.fixture(0)
    name = "incoming_unknown_#{System.unique_integer([:positive])}"
    assert_raise ArgumentError, fn -> String.to_existing_atom(name) end
    missing = CatalogTrustVectors.id("incoming-missing")
    op = Op.new(f.space.root, f.space.replica, [missing], :command, %Canonical.Atom{name: name})
    frame = Wire.encode_op(op)
    {:ok, proof} = Wire.authenticate_observation(frame)
    assert proof == %{id: op.id, replica: op.replica, deps: [missing]}
    assert {:error, :malformed_op} = Wire.decode_op(frame)
    assert_raise ArgumentError, fn -> String.to_existing_atom(name) end
    r = f.review

    review = %{
      version: 1,
      product: "treehouse",
      space: r.space,
      spaceRoot: Base.encode64(r.space_root),
      bootstrapId: r.bootstrap_id,
      observedBootstrapIds: r.observed_bootstrap_ids,
      disposition: "pin_exact_observed_bootstrap"
    }

    empty_dep =
      Op.new(f.space.root, f.space.replica, [""], :command, %Canonical.Atom{name: name})
      |> Wire.encode_op()

    assert {:ok, %{deps: [""]}} = Wire.authenticate_observation(empty_dep)

    unknown_delegation =
      Lattice.Authority.Delegation.new(f.space.root, f.space.replica, f.space.root.pub,
        ops: [:create_space],
        roles: [%Canonical.Atom{name: name}],
        live: true
      )

    assert Lattice.Authority.Delegation.valid_sig?(unknown_delegation)

    delegated_complete =
      Op.new(f.space.root, f.space.replica, [], :command, unknown_delegation) |> Wire.encode_op()

    delegated_partial =
      Op.new(f.space.root, f.space.replica, [missing], :command, unknown_delegation)
      |> Wire.encode_op()

    cases =
      Enum.map(
        [
          {"signed", frame},
          {"forged", Map.put(frame, "sig", Base.encode64(<<0::512>>))},
          {"empty-dependency", empty_dep},
          {"beam-unknown-delegation-complete", delegated_complete},
          {"beam-unknown-delegation-partial", delegated_partial},
          {"beam-forged-delegation-partial",
           Map.put(delegated_partial, "sig", Base.encode64(<<0::512>>))}
        ],
        fn {name, value} ->
          %{name: name, history: %{replica: f.space.replica, frames: [value], rejected: []}}
        end
      )

    baseline_history = CatalogTrustVectors.raw_history(f.space_log)

    cases =
      cases ++
        [
          %{
            name: "beam-genuine-rejected",
            history: %{
              baseline_history
              | rejected: [%{"frame" => frame, "reason" => "bad_signature"}]
            }
          },
          %{
            name: "beam-forged-rejected",
            history: %{
              baseline_history
              | rejected: [
                  %{
                    "frame" => Map.put(frame, "sig", Base.encode64(<<0::512>>)),
                    "reason" => "bad_signature"
                  }
                ]
            }
          },
          %{
            name: "beam-good-and-rejected-same-id",
            history: %{
              baseline_history
              | rejected: [
                  %{
                    "frame" =>
                      Map.put(hd(baseline_history.frames), "sig", Base.encode64(<<0::512>>)),
                    "reason" => "bad_signature"
                  }
                ]
            }
          }
        ]

    %{kind: :propose, next: installed} =
      CatalogTrust.prepare_installation(%{
        review: r,
        history: baseline_history,
        store: %{kind: :verified_fresh, expected: %{trust_revision: 0, history_generation: 0}}
      })

    path = Path.join(dir, "fresh-beam.json")

    File.write!(
      path,
      Jason.encode!(%{
        review: review,
        baselineHistory: CatalogTrustVectors.raw_history(f.space_log),
        cases: cases
      })
    )

    {json, 0} =
      System.cmd(
        "node",
        ["--import", "tsx", "test/support/catalog_incoming_order_probe.ts", "--consume", path],
        cd: @client
      )

    results = Jason.decode!(json)["cases"]

    for {input, result} <- Enum.zip(cases, results) do
      history = %{input.history | rejected: Enum.map(input.history.rejected, &decode_rejected/1)}

      actual =
        CatalogTrust.prepare_installation(%{
          review: r,
          history: history,
          store: %{kind: :verified_fresh, expected: %{trust_revision: 0, history_generation: 0}}
        })

      assert if(actual.reason, do: Atom.to_string(actual.reason)) == result["ts"]["reason"]
      assert actual.detail.ids == result["ts"]["detail"]["ids"]

      evaluated =
        CatalogTrust.evaluate(%{
          installed: installed,
          expected: %{trust_revision: 0, history_generation: 0},
          incoming: %{catalogs: [], rotations: [], histories: [history], cutoff_proofs: []}
        })

      assert Atom.to_string(evaluated.kind) == result["tsEvaluation"]["kind"]

      assert if(evaluated.reason, do: Atom.to_string(evaluated.reason)) ==
               result["tsEvaluation"]["reason"]

      assert evaluated.detail.ids == result["tsEvaluation"]["detail"]["ids"]
      assert_delegation_case(input.name, actual, evaluated, missing)
    end

    assert_raise ArgumentError, fn -> String.to_existing_atom(name) end
  end

  defp assert_delegation_case(name, prepared, evaluated, missing) do
    expected = %{
      "beam-unknown-delegation-complete" => {:unsupported_cutoff, []},
      "beam-unknown-delegation-partial" => {:trust_pending, [missing]},
      "beam-forged-delegation-partial" => {:invalid_verified_history, []}
    }

    if value = expected[name] do
      {reason, ids} = value

      for decision <- [prepared, evaluated] do
        assert decision.kind == :reject
        assert decision.reason == reason
        assert decision.detail.ids == ids
      end
    end
  end

  # Evaluation starts from a prepared bootstrap without a catalog. A valid
  # history proposal therefore still reports catalog availability as pending.
  defp evaluation_reason("extra-rejected-record-field", _kind, _reason), do: "malformed_catalog"
  defp evaluation_reason(_name, "propose", _reason), do: "trust_pending"
  defp evaluation_reason(_name, _kind, reason), do: reason

  defp missing_ids(frames) do
    present = MapSet.new(frames, & &1["id"])

    frames
    |> Enum.flat_map(& &1["deps"])
    |> Enum.reject(&MapSet.member?(present, &1))
    |> Enum.uniq()
    |> Enum.sort()
  end

  defp decode_rejected(record) when is_map(record) do
    Map.new(record, fn
      {"frame", value} -> {:frame, value}
      {"reason", "bad_signature"} -> {:reason, :bad_signature}
      {"reason", _} -> {:reason, :invalid_reason}
      pair -> pair
    end)
  end

  defp decode_rejected(record), do: record

  # Re-spell every base64 field of an op frame canonically: same bytes, zero pad bits.
  defp canonical_base64(["bin", text]), do: ["bin", respell(text)]

  defp canonical_base64(["delegation", %{} = d]) do
    [
      "delegation",
      Enum.reduce(~w(issuer audience sig), d, &Map.update!(&2, &1, fn t -> respell(t) end))
    ]
  end

  defp canonical_base64(%{"author" => _, "sig" => _, "body" => body, "cap" => cap} = frame) do
    %{
      frame
      | "author" => respell(frame["author"]),
        "sig" => respell(frame["sig"]),
        "body" => canonical_base64(body),
        "cap" => canonical_base64(cap)
    }
  end

  defp canonical_base64(list) when is_list(list), do: Enum.map(list, &canonical_base64/1)
  defp canonical_base64(other), do: other

  defp respell(text), do: text |> Base.decode64!() |> Base.encode64()
end
