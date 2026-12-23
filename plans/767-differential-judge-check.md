# Plan 767: Differential check between the BEAM and TypeScript judges

Written 2026-12-09 against `origin/main` @ `b15c7c6b`.
Security review 2026-12-08, finding M12 and the post-AI section.

## Status

BUILT. One pull request. It adds a tool and a nightly workflow and changes no judge, codec or
carrier code. The run reports only: it has no `pull_request` trigger and is not a required
check. Row 771 turns it into a bounded gating run after rows 768, 769, 770 and 717 land.
It was built on a local branch and is pushed after row 769, which has merged (decision D-1005).
The sections from Current state to Steps describe `b15c7c6b` and the original order of work.
Where the tool was built differently, the Design below says what it does now.

## Why this matters

Lattice has two implementations of the judge, the deterministic code every replica runs to
decide which signed operations (ops) count. The BEAM implementation (Elixir) is the reference
and the TypeScript client must conform. If the two disagree about one op, a phone or desktop
client shows a different history from a BEAM peer. Today agreement is checked by vectors:
scenario files the BEAM writes and the TypeScript tests replay. They are written by hand, so
they cover only the shapes their authors thought of. The 2026-12-08 review found, by reading
code, disagreements that no vector covers. This tool should find such cases without a person:
run against `b15c7c6b`, it must report the cases in the 2026-12-08 review or it is too weak.

## Current state

Terms. A frame is one op as it travels: a JSON object with the keys `v`, `id`, `replica`,
`author`, `deps` (the ids of the ops it was written after), `kind`, `body`, `cap`, `sig`, where
`body` and `cap` are tagged terms such as `["bin", "<base64>"]`. The genesis op is the first op
of a replica and sets its policy. A delegation is a signed grant of rights from one key to
another; an op cites one in `cap`. Quarantine means the judge keeps an op but gives it no
effect and records a reason. A holder is a key that holds a role. A ledger row is a numbered
item of work in `plans/README.md`; the coordinator is whoever gave you this plan. Below,
`core/` stands for `apps/lattice_core/` and `client/` for `clients/lattice-client/`.

Existing cross-runtime tests:

- The model to copy is `core/test/treehouse/lifecycle_quarantine_parity_test.exs`. At line 97
  it writes histories to a file, runs Node on `test/support/lifecycle_quarantine_peer.ts` with
  `--import tsx` and `cd:` set to `client/`, and compares the JSON on standard output with its
  own verdicts. The peer judges at line 13 of that script.
- The BEAM writes the vector files and CI checks that writing them again changes nothing
  (`.github/workflows/flagship.yml:316`, `:346`). `client/test/conformance.ts:293` loads every
  top-level `.json` in `client/test/vectors/` as a scenario, so put no other file there. CI
  runs test-support code as `MIX_ENV=test mix run ...` (`flagship.yml:325`, `:396`).

Public stages on the BEAM, under `core/lib/lattice/`: admit one frame with
`Lattice.Carrier.Wire.decode_op/1` (`carrier/wire.ex:176`; one refusal reason, `:malformed_op`;
the relay calls it frame by frame at
`apps/lattice_carrier_server/lib/lattice_carrier_server/web_socket.ex:501`); authenticity with
`Lattice.Op.valid?/1` (`op.ex:105`); the log with `Lattice.Sync.deliver/3` (`sync.ex:122`)
over `Lattice.Log.accept/2` (`log.ex:198`); the judge with `Lattice.Authority.analyze/2`
(`authority.ex:555`, type at `:92`); state with `Lattice.state/2` (`core/lib/lattice.ex:168`).

Public stages in TypeScript, under `client/src/`, exported from `index.ts`: admit with
`decodeCarrierOpFrame` (`carrier.ts:1479`) or `decodeCarrierCommandJudgeFrame` (`:1490`, used
by Treehouse code at `treehouse.ts:125`), which throw and return no reason; authenticity with
`verifyCarrierOp` (`codec.ts:141`); frames to ops with `carrierOpsToSemanticOps`
(`carrier.ts:1471`), which runs its own frame check (`:1494`) and can return an op marked
`structuralError`, so admission and conversion are separate stages; judge and state with
`materialize` (`materialize.ts:100`, result type at `:69`). The pull path admits, verifies,
then converts (`carrier.ts:1238` to `:1250`) and parses text with `JSON.parse` (`:2479`).
Both judges branch on the family of the replica id (`continuationFamily`, `authority.ts:497`).

Signing what the authoring API refuses. `Lattice.Op.new/6` (`op.ex:56`) signs any body the
canonical encoder accepts; `authored/6` (`:84`) is the checked variant and must not be used.
`Lattice.Sim.append/5` (`sim.ex:261`) appends such an op for a named identity, and `Sim.new/4`
(`:39`) derives keys from a seed, so keys are the same on every machine. The `resign` helper
in `core/test/lattice2/malformed_delegation_fields_test.exs:41` signs a delegation with
arbitrary field values. `Wire.encode_op/1` (`carrier/wire.ex:69`) is the unchecked encoder; it
raises on a few hand-built terms, and for those the generator writes the frame map itself.
`core/test/support/member_continuity_semantic_fixture.ex:22` builds a founded Treehouse Space.

State and schemas. No shared state digest exists. The export task
(`core/lib/mix/tasks/lattice.export_vectors.ex`) has `state_bytes_b64` (`:6347`, Erlang term
bytes) and `state_json/3` (`:6288`, per product, text through JSON); its `schema_json` is
private. The Township.Matter and Toolshed.Tool schemas are in the committed vectors
`township_join_w0.json` and `toolshed_custody_consent.json` under the key `schema`;
`treehouseSpaceSchema` and `treehouseCommandDecoders` are exported (`treehouse.ts:38`, `:307`).
Every replica module has `__lattice_fields__/0` (`core/lib/lattice/replica.ex:152`).
`core/test/support` is compiled only in the test environment (`core/mix.exs:42`).

Workflows. `.github/workflows/` has `flagship.yml` (the required checks), `formal.yml` and
`popcorn-spike.yml`; none has a `schedule` trigger. Row 760 adds a contract test,
`scripts/tests/workflow_secret_boundary.mjs`, which is not on `origin/main` at `b15c7c6b`. It
parses every workflow and refuses an action not pinned to a 40-character commit SHA, a read of
the `secrets` context or an `environment` key outside one job, and a `pull_request_target`
trigger. Keep to the plain YAML style of `flagship.yml`.
`client/dist/test/support/` is tracked (102 files) and `flagship.yml:361` fails when a fresh
build differs from the committed `dist/`. CI runs `mix credo --strict` (`flagship.yml:630`).

## Design

The BEAM generates, both runtimes judge the same bytes, the BEAM compares. The Elixir modules
live in `apps/lattice_core/test/support/judge_differential/`. `Corpus` builds cases from the
committed seed list and writes a corpus file, which is never committed. `BeamJudge` judges it
and writes the BEAM report. The runner, entered through `scripts/judge_differential.exs`,
starts Node on `test/support/judge_differential_peer.ts` with the same file for the TypeScript
report, compares the two reports, applies the allowlist, prints a summary and exits.

Corpus file. One JSON file. A case is one small history and its variants:

    {"format": 1, "profiles": {"matter": {"schema": {}}},
     "cases": [{"id": "101/text/3", "class": "text", "profile": "matter", "replica": "...",
                "variants": [{"name": "base", "frames": ["<base64>", "<base64>"]}]}]}

Each frame is the base64 of the exact JSON text of one frame. Each runtime decodes the base64
and parses the text with the parser its product uses (`Jason.decode/1`; in TypeScript
`parseCarrierMessage`, since row 769), so nothing crosses the boundary already decoded. A
variant is a second copy of the same history that differs only on the wire. Only the classes
`deps` and `map` have variants.

Profiles. A profile is a replica module with the matching TypeScript schema and decoders.
`matter` is `Township.Matter` on a replica id made by `Sim.create_replica/3` (the legacy id
family); TypeScript admits with `decodeCarrierOpFrame`. `space` is `Treehouse.Space`, built
with `MemberContinuitySemanticFixture`; TypeScript uses `treehouseSpaceSchema`,
`treehouseCommandDecoders` and `decodeCarrierCommandJudgeFrame`. `tool` is `Toolshed.Tool`,
whose schema has consent commands; copy the call sequence at `lattice.export_vectors.ex:5397`.
The `matter` and `tool` schemas are read from the committed vectors and copied into the corpus.

Generator. Randomness comes from an explicit `:rand` state (the export task does this at its
line 5826), seeded per case from the seed, the class and the case index. Do not use
`Identity.generate/1`, `System.unique_integer/1`, the clock or map iteration order. StreamData
is not used: the allowlist needs a fixed number of cases per class. Every case has the same
skeleton: an honest base history, then one odd op sent by an author who holds the right to
send its honest form, then probe ops. A probe is an honest op whose verdict or effect depends
on whether the odd op took effect. Odd values are near misses of real values in the same case
(a real id, key, tick or epoch, changed in one way), not random bytes; otherwise both runtimes
drop the op for an uninteresting reason and agree. Mutations happen in two layers. Before
signing: the body, `cap` or delegation is odd and the op is signed over it. After signing:
only changes to the frame that leave the signed bytes alone; these make the wire variants.
The generator asserts `Op.valid?/1` for every op it signs.

Classes, keyed by a stable label used in reports and the allowlist. All but `baseline` are odd:

- `baseline`: honest histories only. The runtimes must agree. This checks the harness itself.
- `text`: odd UTF-8 in binary terms and JSON strings (invalid sequences, a leading byte-order
  mark, non-shortest forms, unpaired surrogate escapes) in ids, `cap`, arguments and names.
- `uint`: integers around 2^53, up to 2^64-1 and one past it, as decimal text and as raw JSON
  numbers, in every integer position: arguments, ticks, epochs, policy values, expiry.
- `arity`: authority and command bodies with one tuple element added or removed, for every
  authority body `Lattice.Sim` can author (`sim.ex:57` to `:216`); delegation terms likewise.
- `deps`: the same op with `deps` reordered, or with an entry repeated.
- `map`: maps with mixed key types; pairs and set members permuted or repeated on the wire, and
  the names in a grant repeated.
- `delegation`: malformed delegations. Missing or extra frame keys; an issuer, audience or
  signature one byte short or long; names in `ops` and `roles` that are not atoms or not text;
  a role in an authority body that is not an atom; odd parent ids and expiry values.
- `cap`: odd `cap` terms on each op kind: other term types, nested terms, near-miss ids.
- `genesis`: a second genesis op, by the root or another key, with a sound or malformed policy.
- `chain`: deep delegation chains and long dependency chains, at a few fixed depths.

Bounds. 8 seeds. Each seed gives 8 baseline cases and 16 cases for each of the eight odd
classes from `text` to `genesis`, rotated over the profiles a class applies to (a profile
adds no cases). A variant has at most 40 frames; only `deps` and `map` cases have wire
variants, at most two and three each. That is 1088 cases, at most 1728 variants and 69120 frames.
`chain` is at most 6 fixed cases, not per seed, in a separate peer process. Target wall time
is under 5 minutes (an estimate; Step 4 measures it); the workflow timeout is 30 minutes.

Report. Each runtime writes JSON Lines, one line per case variant, with sorted keys:

    {"case": "101/text/3", "variant": "base", "crash": null,
     "frames": [{"parse": true, "admit": true, "authentic": true, "id": "..."}],
     "ops": {"<op id>": {"verdict": "honoured", "reason": null}},
     "state": {"field": {"title": ["b", "<hex>"]}, "holder": {"clerk": ["k", "<hex>"]}}}

- `parse`: the JSON text parsed. `admit`: the admit function accepted the frame. `authentic`:
  id and signature verify (null when not admitted). No refusal message is compared, because
  the BEAM has one refusal reason and TypeScript throws messages.
- `verdict` is `honoured`, `quarantined`, `pending` (a dependency is missing) or `rejected`;
  `reason` is the quarantine reason name. Each runtime judges the frames it admitted. BEAM:
  `reasons` and `quarantine` from `Authority.analyze/2`, plus the report of `Sync.deliver/3`.
  TypeScript: `quarantine` and `quarantineReasons` from `materialize`; the peer marks an op
  `pending` when a dependency was not admitted and leaves it out through `included`.
- `state` comes from a projection this tool owns. BEAM: each field of `__lattice_fields__/0`
  and each holder in the analysis is encoded as a typed tree: a binary as `["b", hex]`, an
  integer as `["i", decimal text]`, an atom as `["a", name]`; lists, tuples, sets and maps
  (pairs sorted by encoded key) as tagged nodes. A value of any other kind is a crash in stage
  `project` on both sides. Never pass a state binary through Jason as
  text. TypeScript: a string as the hex of its UTF-8 bytes, a number or bigint as decimal
  text. Holders are compared as public keys, so pass an empty `realmByPubkey`. `state_json/3`
  shows how each product names fields and holders. Do not weaken the projection to make the
  runtimes agree: if one of them cannot hold a value exactly, that is a result to report.
- `crash` names the stage that raised or threw; what the stages before it decided is kept. A
  missing line, or a peer stopped after 10 minutes, is a harness failure. Tell the coordinator
  privately of a BEAM crash.

Comparison. Two documents agree when their digests are equal; nothing else decides it. The
runner compares the BEAM with TypeScript for every variant (`cross`), and the base variant with
each other variant inside one runtime (`beam_variant`, `peer_variant`), because a wire variant
keeps every op id and so must not change a verdict or the state. The exception is `map_repeated`:
both readers refuse a repeated map entry (row 807), so inside each runtime every frame that variant
changed must parse and be refused, every other frame must read as in the base variant, and nothing
may crash. Anything else is a harness failure (exit 2), which no pin can absorb. A record is one
variant and one kind of comparison. Its label names every part that differs, of `crash`, `decode` (the `parse`,
`admit` and `authentic` values of each frame), `verdict`, `reason` and `state`. The runner also
counts, per odd class, the odd ops the BEAM refused at admission, quarantined and honoured:
the reach counts. An odd class that reaches none of the outcomes it declares fails the harness.

Allowlist. `apps/lattice_core/test/support/judge_differential/known.json` lists entries:

    {"class": "LABEL", "kind": "KIND", "label": "PARTS", "row": 0, "records": 0, "digest": "HEX"}

An entry (placeholders shown) says: with the committed seed list, exactly `records` records of
this class, kind and label exist, their documents have this combined digest, and ledger row
`row` tracks them. It names no input and no reason. Another count or digest, an entry that
matches nothing, and a disagreement with no entry all fail the run. A disagreement is
pinned only once its cause is established, to the row that owns or decided it; until then it
stays unpinned and the run stays at exit 1. Exit codes: 0 when every disagreement is pinned; 1 for a disagreement or count
outside the allowlist; 2 for a harness failure: a `baseline` disagreement, an incomplete report,
an odd class with no reach, a corpus digest other than the one recorded in `seeds.json` (once
one is recorded), or a peer that did not start.

What is public. The repository, its workflow logs and its commit history are public. The summary
on standard output holds only class labels, kinds, parts, counts, digests and case ids. The
frames and both reports stay in the output directory, which the workflow does not upload. Commit
messages, test names, code comments, the pull request text and allowlist entries must not say
which input makes the runtimes disagree. A case is reproduced from its id.

Workflow. A new file `.github/workflows/judge-differential.yml` with a `schedule` trigger (one
cron line in double quotes) and `workflow_dispatch`; no `pull_request` and no `push`. One job
with `contents: read` permission and `timeout-minutes: 30`. Copy the steps, SHAs and versions
from the `unit` job of `flagship.yml` (lines 222 to 285): checkout, set up BEAM, install Hex
and Rebar, set up Node 22, cache, `mix deps.get`, `npm ci` in `clients/lattice-client`. The
job then runs `MIX_ENV=test mix run --no-start scripts/judge_differential.exs`, and after it the
tests that need the real TypeScript judge, also when the comparison reported a disagreement. The
file reads no secret and names no environment.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
export PATH="$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$PATH"
~/.asdf/shims/mix deps.get && npm --prefix clients/lattice-client ci    # fresh worktree
MIX_ENV=test ~/.asdf/shims/mix run --no-start scripts/judge_differential.exs
(cd apps/lattice_core && ~/.asdf/shims/mix test test/lattice2/judge_differential_test.exs)
(cd clients/lattice-client && npm run typecheck && rm -rf dist && npm run build)
node --test scripts/tests/workflow_secret_boundary.mjs
~/.asdf/shims/mix format --check-formatted && ~/.asdf/shims/mix credo --strict
```

Options of the script, given after its path: `--seeds 101,202`, `--class LABEL`, `--case ID`,
`--known PATH` or `--known none`, `--out DIR`, `--peer node`, `--peer planted`, `--peer beam`
(the BEAM judge as its own peer). If `--no-start` stops a module loading, drop it and say so.

## Scope

In scope. All are new files except `test_helper.exs`, which excludes the tag
`judge_differential_node` by default:

- `apps/lattice_core/test/support/judge_differential/corpus.ex`, `beam_judge.ex`, `runner.ex`,
  `planted_peer.ex`, `seeds.json`, `known.json`
- `apps/lattice_core/test/lattice2/judge_differential_test.exs`
- `clients/lattice-client/test/support/judge_differential_peer.ts`
- `clients/lattice-client/dist/test/support/judge_differential_peer.js` and `.d.ts`, as built
- `scripts/judge_differential.exs` and `.github/workflows/judge-differential.yml`

Out of scope:

- `apps/lattice_core/lib/lattice/authority.ex`, `canonical.ex` and `carrier/`, and
  `clients/lattice-client/src/authority.ts`, `codec.ts` and `carrier.ts`: these need a second
  review and this plan is a tool, not a fix. Likewise all else under `lib/` and `src/`.
- Township and Toolshed code, and any `catalog_trust` or `treehouse_catalog_*` file.
- `flagship.yml`, `package.json`, and
  `clients/lattice-client/test/vectors/` (no file added, none changed).
- `plans/README.md` (the coordinator files ledger rows) and fixing any reported disagreement.

## Git workflow

The branch `claude/767-differential-judge-check` already exists in the worktree. Before the
first commit run `git rev-parse HEAD` and keep the result as BASE. Commit on that branch with
a conventional prefix naming row 767, for example `test(767): ...` or `ci(767): ...`. Do not
push.

## Steps

### Step 1: Baseline. The harness reports a planted difference

Build, in this order: the report format, the comparison, the allowlist reader, the runner with
its exit codes, a `baseline` class that makes honest `matter` histories, `BeamJudge`, and
`PlantedPeer`. `PlantedPeer` is a test double, a stand-in for the second runtime, chosen with
`--peer planted`. That option adds six honest cases under the class label `planted`. The
double calls `BeamJudge` and changes the answer for those six, one per kind of difference:
`decode`, `verdict`, `reason`, `state`, a `crash` in a named stage, and a missing result
line. It goes through the same runner and exit path as the Node peer. Write
`judge_differential_test.exs` so that it asserts, through the runner entry point:

- with `--peer beam`: no disagreement and exit code 0;
- with `PlantedPeer` and an empty allowlist: exactly the six planted disagreements, each in
  the dimension it was planted in, no `baseline` disagreement, and exit code 1;
- with `PlantedPeer` and an allowlist that pins them: exit code 0;
- with one pinned count raised by one, and with one extra entry: exit code 1 each time;
- the same seed gives a byte-identical corpus twice.

These tests need no Node and run in the default suite. Do not start Step 2 until they pass.

### Step 2: The TypeScript peer, on honest input

Write `judge_differential_peer.ts`. It takes the corpus path and an output path, judges each
case variant inside its own `try`, and appends one line per variant as it goes, so a crash
loses one case and not the run. It records each stage separately: parse, admit, verify
(`verifyCarrierOp` with `verifyEd25519`, as `test/conformance.ts:43` does), convert,
`materialize`, project the state. Run `baseline` through it: every case must agree in every
dimension. If one does not, the fault is most likely in the harness: fix it, not the corpus.

### Step 3: Odd classes on the `matter` profile

Add `text`, `uint`, `arity`, `deps`, `map`, `delegation`, `cap` and `genesis` for `matter`, one
class per commit. For each class write in the module which BEAM outcomes it is built to reach,
and check the reach counts after its first run. A class that reaches nothing has an odd op
that is not authorised or not well enough formed: fix the generator. Do not open the review
file in this step. It is the test of the generator; generate from the Design alone.

### Step 4: The other profiles, the variants and the `chain` class

Add the `space` and `tool` profiles and run every class that applies to them. Add the wire
variants of `deps` and `map`, and turn on the comparison of the base variant against the
others inside each runtime. Then add `chain` as fixed cases of increasing depth, in its own
peer process. Measure BEAM time and Node time for each depth and for the whole run, keep the
largest depth that leaves the run inside the bounds in the Design, and put the measured times
in the pull request text.

### Step 5: Acceptance against the review

Now open the review file. The coordinator gives you its path and the numbers of the findings
that count as the cases in the 2026-12-08 review. For each case find the summary line that
reports it. Write the mapping (review case, class, dimension, case ids) in a private note for
the coordinator. Do not commit the note and do not quote it in the pull request.

- A review case with no reporting line means the generator is too weak. Strengthen the class
  definition (a wider range, another position), not a special case for one input, and rerun.
- A review case that the tool shows as agreement, once you have confirmed that the generator
  does produce that input, is a finding about the review. Report it; do not force one.
- A reported disagreement that is not in the review is a new finding. List it in the note.

Then write `known.json` from the run: one entry per class and dimension, with its exact count
and its row. The coordinator says which row tracks which review case; otherwise use 767 and
say so in the note. Write the corpus digest of each seed into `seeds.json`. Rerun: exit code 0.

### Step 6: Workflow and gates

Add the workflow file as the Design says and run the contract test (if row 760 is not in your
base the test is absent: keep to its rules as listed in Current state and say so). Check by
reading that the file has no `pull_request` or `push` trigger and that `flagship.yml` does not
name it. Rebuild `dist/` and commit the two new built files. Run format, credo, the client
typecheck and, once, the full `mix test` from the repository root (see `AGENTS.md`).

## Done criteria

- `(cd apps/lattice_core && ~/.asdf/shims/mix test test/lattice2/judge_differential_test.exs)`
  passes and contains the five assertions of Step 1.
- `MIX_ENV=test ~/.asdf/shims/mix run --no-start scripts/judge_differential.exs` exits 0 (1 while a disagreement is unpinned),
  prints one summary line per class, kind and label, and prints the corpus digests recorded in
  `seeds.json`. A second run prints the same summary.
- The same command with `--known none` exits 1 and lists at least one disagreement. With
  `--peer planted --known none` it exits 1 and lists six.
- The private note maps each case in the 2026-12-08 review to a reported line or says why not.
- These pass: `node --test scripts/tests/workflow_secret_boundary.mjs` (when present),
  `npm --prefix clients/lattice-client run typecheck`,
  `~/.asdf/shims/mix format --check-formatted` and `~/.asdf/shims/mix credo --strict`.
- After a fresh build of the client, `git status --short` is empty.
- `git diff --name-only BASE..HEAD` lists only the files under Scope.
- The commit messages and the diff describe no disagreeing input.
- No hosted run is required: a scheduled workflow runs only from the default branch.

## STOP conditions

Stop and report to the coordinator, without working around it, when:

- A needed function is private and no public entry point gives the same answer, or any file
  listed as out of scope would have to be edited.
- A `baseline` case disagrees and the cause is in a judge, not in the harness. That is a
  conformance failure on honest input and it outranks this plan.
- The run cannot be kept under 15 minutes here without dropping a class or a depth Step 5 needs.
- After two rounds of Step 5 a review case is still not reported and you cannot say why.
- The contract test refuses the new workflow file for a reason other than the rules above.
- Any step would put the detail of a disagreement into a committed file or a public log.

## Maintenance notes

- Rows 768, 769 and 717 merged before this tool did. Row 770 shrinks or removes entries in
  `known.json`, in the same pull request as the fix, after running the tool locally. If one does
  not, the nightly run goes red the night after the fix lands. That is the signal to update the
  file, not a regression.
- Row 771 makes the run gating once `known.json` is empty or nearly so: a `pull_request`
  trigger with a shorter seed list, and the job added to the `required` job.
- Changing the generator or the seed list changes every count and digest. Regenerate
  `known.json` and `seeds.json` in the same commit and say so in its message.
- A new input class gets a new label. Never reuse a label: the allowlist is keyed by it.
