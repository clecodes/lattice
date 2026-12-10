# Differential check between the BEAM and TypeScript judges (plan 767).
#
#     MIX_ENV=test mix run --no-start scripts/judge_differential.exs [options]
#
# Options: --seeds 101,202  --class LABEL  --case ID  --known PATH|none  --out DIR
#          --peer node|planted|beam
#
# Exit codes: 0 every disagreement is pinned, 1 a disagreement or count outside the
# allowlist, 2 a harness failure.
{:ok, _} = Application.ensure_all_started(:jason)
{:ok, _} = Application.ensure_all_started(:crypto)
System.halt(JudgeDifferential.Runner.main(System.argv()))
