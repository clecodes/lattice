# Differential check between the BEAM and TypeScript judges (plan 767).
#
#     MIX_ENV=test mix run --no-start scripts/judge_differential.exs [options]
#
# Options: --seeds 101,202  --class LABEL  --case ID  --known PATH|none  --out DIR
#          --peer node|planted|beam
#
# --case replays one case id; the id names its own seed, inside the committed list or not.
#
# Exit codes: 0 every disagreement is pinned, 1 a disagreement, count or pinned document
# digest outside the allowlist (with --case: any disagreement; the allowlist is not read),
# 2 a harness failure, which includes an argument that is not understood and a repeated map
# entry that a runtime does not refuse. The detail file is written in the run's own
# directory, and its path is printed.
{:ok, _} = Application.ensure_all_started(:jason)
{:ok, _} = Application.ensure_all_started(:crypto)
System.halt(JudgeDifferential.Runner.main(System.argv()))
