# Plan 763: Demo testbed identities: no published root, no derivable server key

Written 2026-12-09 against `origin/main` @ `b15c7c6b`. Security review 2026-12-08, finding H1.

## Status

Parts A to C are DONE: merged in PR #326 and deployed 2026-12-22 (row 766, D-1013). Part D is
DONE: PR #328. This file was held outside the repository until the deploy (D-1005).

- **Part A** (fixture, publication, starter, repo scripts): must merge before the deploy.
- **Part B** (mobile demo): independent of A. Merge it before the deploy as well.
- **Part C** (reset, check script, runbook, rehearsal): after A; must merge before the deploy.
- **Part D** (remove the mobile fallback): after the deploy in row 766.

The deploy (row 766) also needs plan 762. No rule 10 exception is needed: no frozen file changes.
One executor run does one part, named in its launch message. With no part named, do Part A.

## Why this matters

The public demo host serves the private seed of the key that signed genesis in all five demo logs.
Every other fixture key, the five carrier server keys included, is a SHA-256 of a public string.
Anyone can act as the root of every demo log and can compute the servers' private keys, so the
pinned `expectedPeerPubkey` authenticates nothing. Publishing testbed seeds is deliberate; the
problem is what the published seed carries.

The invariant to reach:

1. No private key that is the root (genesis author) of any replica is written to the published
   seed directory or served over HTTP.
2. No carrier server private key on a deployed host can be computed from public constants. Server
   keys and the genesis author are random, made at first prepare and kept on the volume.
3. Every published identity is non-root. It acts through a grant or role the root delegated, with
   fewer ops than the root holds, and only on logs that have a size ceiling (closes row 633).
4. Derived keys exist only behind an explicit flag that refuses `--export-demo-seeds` and a public
   origin.
5. A scripted reset regenerates the fixture, including a partly generated directory (row 640).
6. `/demo-endpoints.json` holds no filesystem path.
7. The browser starter and the mobile demo work against a fresh fixture.

## Current state

`scripts/demo_ecosystem_prepare.exs` on `b15c7c6b`:

```elixir
# :136, :146  the founder is a relay realm on every instance (:211)
founder = write_identity(identities_dir, "participant_founder", "demo-founder")
relay_realms = [founder.realm_id, neighbor.realm_id]
# :198  the five server keys use the same function
carrier_id = write_identity(identities_dir, "carrier_#{spec.name}", spec.realm)
# :459-460
defp write_identity(dir, filename, realm) do
  seed = :crypto.hash(:sha256, "lattice-demo-ecosystem:v1:#{filename}:#{realm}")
# :74  --reset wants the marker or all four entries, so a partial directory is refused (row 640)
entries == [] or @marker in entries or Enum.all?(@fixture_entries, &(&1 in entries)) ->
```

- The founder signs genesis in all five logs (`:489`, `:509`, `:593`, `:656`, `:682`).
- `:397-411` copies the three participant seeds to `public_seeds/`.
- `:327` and `:336-346` write `manifest_path` and three `seed_file` values, all absolute paths,
  into `demo-endpoints.json`.
- `deploy/fly-demo/Caddyfile:173-193` serves `/demo-seed/founder|neighbor|observer`.
- `deploy/fly-demo/entrypoint.sh:61-64` adopts a fixture that has no marker; `:67-71` runs prepare
  with `--export-demo-seeds`. A prepared volume keeps its keys across deploys.

Corrections and additions to the brief, checked against the code:

- The worktree is on `claude/ledger-2026-12-09` at `7ddf09d4`, one commit above `b15c7c6b` that
  touches only `plans/`. No branch or worktree named `*763*` existed on 2026-12-09.
- **Unbound replicas.** The Township and Toolshed replica ids are plain strings (`:590`, `:652-653`).
  `Lattice.Authority` treats a self-issued genesis from any key as valid on an unbound replica
  (`authority.ex:396`, `:1118-1127`) and lets it take a role (`:1433-1446`). Read from the code, not
  run. If it holds, a non-root published key can make itself root there, so invariant 3 needs all
  five replica ids bound to the root. The two Treehouse ids already are.
- **Roles need a transfer.** Role-gated commands (archive, clerk lock, steward bulletin, custody
  transfer, every Space command) are honored only from the role holder. A holder is made by
  genesis, transfer or succession (`:1501-1526`), never by a grant.
- **Root-only starter paths.** A plain beacon is root-only (`:1349`). The starter's borrow lease is
  parented on a parent-less delegation (`products.ts:655-664`, `:722`).
- **Revocation.** Only the issuer or the root can revoke a grant (`:1277`). The mobile app refuses
  otherwise (`remove_member.ts:125`).
- **Unknown seed paths.** An unknown `/demo-seed/x` falls to the SPA block (`Caddyfile:196-200`)
  and answers 200 with `index.html`. The deploy check "founder seed 404" needs an explicit 404.
- **Township launcher.** `scripts/demo_ecosystem_township_live.exs:51` reads the observer seed
  through `seed_file`, and the entrypoint waits for `/township` to answer 200 (`:168-183`).
  Dropping the path without changing that script stops every boot.
- **Ceilings.** The D-997 numbers are right (`demo_admission.ex:85-94`), but they apply only to
  instances named in `--admit-instances` and only while `DEMO_ADMISSION=1` (`:147-157`).
  `validate_instance` refuses a non-Treehouse replica (`:500-505`).
- **Slots and wipe.** `fly.toml` sets `DEMO_ADMISSION = "1"` and does not set `DEMO_SLOTS`.
  `RUNBOOK.md:387-390` says a wipe rotates nothing, which is true only while keys are derived.
- **Consumers.** Six files in the brief's list do not use a published seed, and seven that do were
  not listed. The table has them all.

| Consumer | Identity today | Replicas | What it authors | After |
|---|---|---|---|---|
| starter `App.vue` and panels | founder (default), neighbor, observer from `/demo-seed/<role>` | all five | founder: post, author_edit, archive_thread; set_summary, close/reopen_matter; vouch_in, list_tool, post_bulletin; note_condition, custody_transfer, a lease grant under the root delegation, a root beacon. neighbor: posts, borrow and return requests, a consent signature. observer: nothing. No genesis. | steward replaces founder |
| starter `vite.config.ts` | serves `identities/participant_<role>.seed` | none | nothing | steward, neighbor, observer |
| starter `test/live_ecosystem_gate.ts` | founder, neighbor through `seed_file` (local) | all five | as the panels, with the root lease and beacon | steward, neighbor; root read from its own fixture |
| starter `test/browser_e2e.mjs` | `?role=founder`, `?role=neighbor` (local) | thread, matter, tool | posts, borrow handoff | steward |
| starter `test/wss_smoke.ts` | founder; public host by default | all five | nothing (handshake, advertise) | observer |
| starter `test/custody_and_products.ts` | its own constant seed | none | none | unchanged |
| `scripts/demo_ecosystem_township_live.exs` | observer through `seed_file` | matter | nothing | path built from the demo dir |
| `scripts/demo_slot_smoke.exs`, `test/support/demo_slot_fixture.ex` | founder seed file | slots | nothing; checks the seed is refused on a slot | steward |
| `scripts/demo_ecosystem_treehouse.sh` | founder or neighbor seed file | space, thread | what the desktop shell signs | steward or neighbor |
| `scripts/treehouse_demo_up.sh`, two docs, `README.md` | print `?role=founder` | none | none | print steward |
| mobile `src/demo/identities.ts`, `src/composition.tsx` | founder (default), neighbor | space, thread | founder: post, edit, delete, archive; invite, admit, revoke invitation, remove member, role transfers. neighbor: post, edit, delete own. | steward, neighbor |
| mobile `test/smoke/demo_relay.mts` | founder; public host | space, thread | one post, relayed only with `DEMO_WSS_WRITE=1` | neighbor |
| mobile `test/support/m1_exit_observe.mts` | founder; public host | space, thread | nothing | observer |
| mobile `m2_exit_observe.mts`, `sim2_observe.mts` | founder from the loopback server | space, thread | nothing | steward |
| mobile `test/support/second_participant.mts` | founder or neighbor from the loopback server | thread | a post; as founder a grant revoke or archive | steward or neighbor |
| mobile `test/support/loopback_demo.ts` | its own random founder (the root) and neighbor per process; never the prepare script | space, thread | genesis and the whole group | a separate random root; serves steward, neighbor |
| mobile `custody.ts`, `group_view.ts`, `app_session.test`, `group_tab.test`, `relay_loss.ts` | none: `"demo-seed"` is a label | none | none | unchanged |
| mobile `test/smoke/demo_admit.mts` | a random disposable key | none | nothing | unchanged |

## Design

**Identities.** All seeds are 32 random bytes (`:crypto.strong_rand_bytes/1`) unless `--derive-keys`.

| Name | Realm | Seed file (0600) | Published | Relay manifest |
|---|---|---|---|---|
| root | `demo-root` | `identities/root.seed` | never | in no `trusted_peers` or `relay_realms` |
| five servers | `relay-…` (unchanged) | `identities/carrier_<name>.seed` | public key only | instance identity |
| steward | `demo-steward` | `identities/participant_steward.seed` | `/demo-seed/steward` | trusted and relay, all five |
| neighbor | `demo-neighbor` | `identities/participant_neighbor.seed` | `/demo-seed/neighbor` | trusted and relay, all five |
| observer | `demo-observer` | `identities/participant_observer.seed` | `/demo-seed/observer` | trusted only |

A new fixture has no `participant_founder.seed` and no `public_seeds/founder.json`. The old image
therefore cannot boot on it: its `refresh_publication/4` finds `founder.json` missing and fails
reading the founder seed (`:277-290`). A rollback can never publish a key under the founder name.

**Replica ids.** All five are `Lattice.Authority.bind_replica(name, root.pub)`. `replica:…#root:<tag>`
is a legacy-family id for non-Treehouse names (`continuation.ex:16-27`). A grep found no shape
check in `apps/township_web`, `carrier_state_report.ex` or the starter. The ids change with every
reset because the root does.

**Grants.** The root signs genesis, the seeded content and every grant below, then hands each role
to the steward as its last op in that log, with `{:transfer, role, delegation, 0}` parented on the
genesis delegation. Both judges allow fewer ops on a transfer (`delegation.ex:152-155`,
`authority.ts:1961`).

| Replica | steward (role by transfer, with these ops) | neighbor (grant, issuer root) |
|---|---|---|
| Treehouse.Space | admitted as a member like the neighbor; `admin` and `moderator`; create_thread, issue_invitation, revoke_invitation, admit_member, remove_member. No catalog or attestation op. | invitation and admit_member, as today |
| Treehouse.Thread | `moderator`; post, author_edit, author_tombstone, archive_thread | post, author_edit, author_tombstone |
| Township.Matter | `clerk`; set_summary, post, close_matter, reopen_matter. Not set_title, admit, remove_member. | post |
| Toolshed.Shed | `steward`; vouch_in, list_tool, post_bulletin. Not set_name, drop_neighbor, delist_tool. | vouch_in, list_tool, `expires_epoch: 10`, as today |
| Toolshed.Tool | `custody`; describe, note_condition, custody_transfer | describe, note_condition |

What a published steward can still do, and cannot:

- It can hand a role on to any key, and it can archive the shared thread. Either lasts until a
  reset. That is less than the published root can do today, and it is the residual risk.
- It cannot revoke or remove the seeded neighbor, because the root issued those grants. The mobile
  People screen answers `grant_not_revocable` for that one member.
- No published key can sign a beacon, so a lease on the public demo never lapses.

**Publication.** `write_publication!` receives only the three personas. Before writing an export
it raises if that key is the `Authority.root/1` of any of the five logs. The Caddyfile serves
`/demo-seed/steward|neighbor|observer` and answers every other `/demo-seed/*` with 404.

**Endpoint file.** `manifest_path` and every `seed_file` are removed. `participants` holds
steward, neighbor, observer and root, each `{realm, pubkey}`. The root entry lets clients label
the seeded ops.

**Server keys and trust.** Clients learn the server keys from `/demo-endpoints.json`
(`peer_pubkey`), fetched from the same origin as the socket. On the public demo the trust anchor
for that file is TLS to the origin. The pin only binds the socket to the key the file names; it
does not protect against someone who controls the origin. After a reset a client holding saved
routes fails the peer key check and must fetch the file again.

**Key source and marker.** `.prepared.json` becomes
`{"base_port": N, "keys": "random" | "derived", "reset_token": T | null}`.

- `--derive-keys` derives every seed, root included, from
  `sha256("lattice-demo-ecosystem:v2:<file>:<realm>")`.
- It exits before writing anything when combined with `--export-demo-seeds`,
  `DEMO_EXPORT_SEEDS=1`, `--public-origin` or `DEMO_PUBLIC_ORIGIN`.
- An existing fixture whose marker does not say `"keys": "random"` is refused when a run asks for
  export or a public origin. This covers a derived fixture, an old marker and an adopted volume.
- The entrypoint's adoption branch is deleted, so the new image never serves an old fixture.

**Reset (Part C).**

- `--reset` accepts a directory whose every entry is one the fixture writes, so a partial
  directory resets (row 640). A directory with an unknown entry and no marker is still refused.
- `--reset-token T` resets and prepares unless the marker already records `T`, then records it.
  The entrypoint forwards `DEMO_FIXTURE_RESET_TOKEN`. A crash mid-reset leaves no marker, so the
  next boot repeats it.
- The brief says to run the reset after deploying. That order cannot work: the new image refuses
  an old fixture, and a machine that does not boot cannot be reached with `fly ssh`. The reset
  runs at the first boot of the new image, requested by
  `fly deploy -e DEMO_FIXTURE_RESET_TOKEN=<new value>`.
- `scripts/demo_fixture_check.exs --dir <dir>` prints `DEMO_FIXTURE_CHECK OK` when the marker says
  random, no export is a replica root, all five ids are bound, the root is in no peer list, and
  the endpoint file holds no path.

**Ceilings.** `DemoAdmission` does not fit Township and Toolshed: it refuses non-Treehouse
replicas, and scoping an instance also opens it to admitted keys. Plan 762's caps on every
relay-enabled instance are the right tool. This plan depends on 762 and adds no cap. 762 also
covers the Treehouse logs when admission is off.

**Starter.**

- Roles are `steward | neighbor | observer`; steward is the default and any other `?role=` value
  falls back to it. Label: "demo-steward (delegated clerk, steward, custody, moderator)".
- `authorToolshedBorrowHandoff` parents the lease on the caller's own live delegation that carries
  `note_condition`.
- The beacon button is disabled unless the identity is the replica root, with one line saying why.

**Mobile.**

- `DEMO_ROLES = ["steward", "neighbor"]`. The steward label is "Demo admin"; "Started this group"
  stays the roster's label for the genesis key, which is now the unpublished root.
- Until Part D, `loadDemoIdentity` falls back to `/demo-seed/founder` only when the steward seed is
  not served. The app then works against the host before and after the deploy.
- `loopback_demo.ts` builds its group with a separate random root, hands admin and moderator to
  its steward, has the steward admit the neighbor (so the revoke scenario still works), and
  answers 404 for `/demo-seed/founder`.

**Can the mobile founder role be dropped instead?** Only if the operator sets `DEMO_SLOTS=1` on
the host and the role list is read from the manifest. Dropping it breaks:

- People, Invite, revoke and remove have no persona on the public relay.
- An own key admitted to the relay can read the shared group, but nobody can invite it.
- The loopback simulator scenarios run the app as the admin role and would lose it.

**Tests that need a root.** The live gate reads `identities/root.seed` from the disposable
fixture it prepared and relays the root-signed beacon through the steward's host. Mobile tests and
`custody_and_products.ts` generate their own root.

**Open choices (each assumed, reversible).**

1. Keep one privileged published persona (steward). Alternative: publish only neighbor and
   observer.
2. The steward holds Thread moderator, so a visitor can archive the shared thread, as today.
   Alternative: withhold it; the starter's "unauthorized" button still shows the quarantine.
3. The steward holds Space admin with the five membership ops. Alternative: drop it and turn slots
   on.
4. The root issues the seeded neighbor's grants. Alternative: the steward issues them, which lets
   anyone lock the neighbor out.
5. The reset runs at boot under a token. Alternative: wipe under the old image first (runbook
   section 9), then deploy.
6. Local fixtures default to random keys. Alternative: none; invariant 4 requires the flag.
7. Persona names `steward` and "Demo admin". Alternative: any other name; only strings change.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
(cd apps/lattice_carrier_server && ~/.asdf/shims/mix test test/demo_ecosystem_prepare_script_test.exs)
~/.asdf/shims/mix test && ~/.asdf/shims/mix format --check-formatted
~/.asdf/shims/mix compile --warnings-as-errors
npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build
npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/lattice-browser-starter ci
(cd clients/lattice-browser-starter && npm run build && npm test && npm run test:live && npm run test:browser)
npm --prefix clients/treehouse-mobile ci
(cd clients/treehouse-mobile && npm run typecheck && npm test)
bash -n deploy/fly-demo/entrypoint.sh deploy/fly-demo/rehearse.sh
deploy/fly-demo/rehearse.sh            # Part C, only when Docker is running
```

Read `AGENTS.md` first. Never run `npm run test:wss`, `npm run test:smoke`,
`npm run test:smoke:admit` or `m1_exit_observe.mts` without a loopback origin argument: their
default origin is the public host. Never run `fly`.

## Scope

In scope, Part A:

- `scripts/demo_ecosystem_prepare.exs`, `scripts/demo_ecosystem_township_live.exs`,
  `scripts/demo_slot_smoke.exs`, `scripts/demo_ecosystem_treehouse.sh`,
  `scripts/demo_ecosystem_relay.sh` (pass `--derive-keys` through), `scripts/treehouse_demo_up.sh`
- `deploy/fly-demo/Caddyfile`, `deploy/fly-demo/entrypoint.sh` (adoption branch only)
- `apps/lattice_carrier_server/test/demo_ecosystem_prepare_script_test.exs` (new),
  `test/support/demo_slot_fixture.ex`, `test/demo_slot_smoke_script_test.exs`
- `clients/lattice-browser-starter/`: `src/App.vue`, `src/lib/products.ts`,
  `src/lib/browser_host.ts`, `src/components/ToolshedApp.vue`, `vite.config.ts`, and the four
  files under `test/`
- `docs/demo_ecosystem.md`, `docs/treehouse_demo_quickstart.md`, the `README.md` lines naming the
  founder role

In scope, Part B (all under `clients/treehouse-mobile/` unless noted):

- `src/demo/identities.ts`, `src/demo/manifest.ts` (types only)
- `test/support/`: `loopback_demo.ts`, `group_fixture.ts`, `second_participant.mts`,
  `m1_exit_observe.mts`, `m2_exit_observe.mts`, `sim2_observe.mts`
- `test/smoke/demo_relay.mts`, `test/core/loopback_demo.test.mts`,
  `test/core/demo_fetch_bounds.test.mts`, `test/core/transferred_admin.test.mts` (new)
- `docs/treehouse-mobile/README.md` and `05-capability-matrix.md`, current-state lines only

In scope, Part C:

- `scripts/demo_ecosystem_prepare.exs` (reset only), `scripts/demo_fixture_check.exs` (new)
- `deploy/fly-demo/entrypoint.sh`, `Dockerfile` (one `COPY`), `RUNBOOK.md`, `rehearse.sh`
- the Part A test file

In scope, Part D: `clients/treehouse-mobile/src/demo/identities.ts` and its test.

Out of scope: every `apps/*/lib` file; `apps/lattice_core/lib/township`,
`apps/lattice_core/lib/toolshed`, `apps/township_web`, `clients/township-tauri-shell`;
`clients/lattice-client`, `clients/lattice-shell-kit`, `clients/treehouse-tauri-shell`; conformance
vectors; `fly.toml`; `.github/`; `plans/`; `CLAUDE.md`; `docs/treehouse-mobile/PROGRESS.md` and
`evidence/`; plan 762's caps; the `DEMO_SLOTS` switch; row 640's other items.

## Git workflow

Part A commits on `claude/763-demo-testbed-identities`. If that branch is absent, create it from
`origin/main` and say so in the report. Parts B, C and D each use a branch the launcher names, cut
from `origin/main` after the parts they depend on have merged. Commit with a conventional prefix
naming row 763, for example `fix(demo): random fixture keys (row 763)`. Do not push.

## Steps

### Step 1 (Part A): Failing tests on unmodified main

Create `apps/lattice_carrier_server/test/demo_ecosystem_prepare_script_test.exs`. Run the script
as a separate process with `DemoSlotFixture.run_script/2` into `tmp_dir` directories, on a base
port the test found free. Load the product modules before restoring a log. Compare public keys
and booleans only; a seed never appears in an assertion or a message.

- `two fresh prepares give different server keys and different genesis authors`: the five
  `peer_pubkey` values and each log's `Authority.root/1` differ between two runs.
- `no published seed is the root of any replica`: with `--export-demo-seeds`, no key derived from
  a `public_seeds/*.json` file equals any log's root.
- `the endpoint summary holds no filesystem path`: no string value in `demo-endpoints.json` starts
  with `/` or contains the fixture directory, and no key is `manifest_path` or `seed_file`.
- `a genesis self-issued by a disposable key is quarantined on all five logs`: append one to a
  copy of each log; the judge quarantines it and the root and role holders do not change.

Commit the tests and confirm each fails on `origin/main` for its stated reason. If either of the
first two passes, stop. If the fourth passes, record that and keep the binding anyway.

### Step 2 (Part A): Keys, root, grants, marker

Implement Identities, Replica ids, Grants, and Key source and marker from Design. If `Mix.raise`
does not load under plain `elixir`, give the script a local abort that writes to stderr and exits
non-zero. Add:

- `the fixture has no founder seed and the root is in no export and no peer list`
- `every seeded op is honored and each persona holds the designed ops and roles`: zero quarantined
  ops in the five logs; the role holders and each persona's live ops equal the grant table.
- `--derive-keys repeats keys and is refused with export or a public origin`: four cases (two
  flags, two environment variables); each exits non-zero and writes no file.
- `export and a public origin are refused on a fixture not tagged random`: a derived fixture and a
  marker without `keys`.

### Step 3 (Part A): Publication, deploy routes, repo scripts

Implement Publication and Endpoint file. Change the Caddyfile routes and delete the entrypoint's
adoption branch. Update the scripts in Scope: the Township launcher builds the observer seed path
from its demo directory; the slot smoke and its fixture use the steward. Add:

- `a relay booted on a fresh fixture takes one honored op per instance from steward and neighbor
  and refuses the observer's relay`: spawn `priv/pilot_node.exs` on the manifest with
  `DemoSlotFixture.spawn_node/2`.

### Step 4 (Part A): Starter

Implement Starter from Design; update `vite.config.ts`, the manifest types and the docs. Add:

- `test/custody_and_products.ts`: `a transferred custody holder completes the borrow handoff with
  a lease under its own delegation`, and `the beacon is offered only to the replica root`.
- `test/live_ecosystem_gate.ts`: run as steward and neighbor from `identities/` of its own fixture;
  assert lattice-client quarantines nothing in the five fresh logs; sign the beacon with the root.
- `test/browser_e2e.mjs`: `?role=steward`.
- `test/wss_smoke.ts`: use the observer, and assert `/demo-seed/founder` is 404 and the endpoint
  file has no path. Do not run it.

### Step 5 (Part A): Gates

Run the Elixir and starter commands above.

### Step 6 (Part B): Mobile

First add failing tests, commit them, then implement Mobile from Design.

- `test/core/transferred_admin.test.mts`: `the admin ceremony completes when the admin is a
  transferred, non-root holder`: invite, admit, the joiner's Thread grant and one honored post.
- `test/core/loopback_demo.test.mts`: `the loopback server serves steward and neighbor, answers
  404 for founder, and its steward is not the Space root`.
- `test/core/demo_fetch_bounds.test.mts`: `the steward identity falls back to the founder seed only
  when the steward seed is not served`: a 404 and a non-JSON 200 fall back; a valid reply does not.

Update the support scripts and the smoke as the inventory says. Run the mobile commands.

### Step 7 (Part C): Reset, check script, entrypoint

First add failing tests in the Part A test file, commit them, then implement Reset from Design.

- `--reset regenerates a partly generated directory and refuses one holding an unknown entry`
- `--reset-token regenerates once per token`: the same token keeps the keys and log bytes; a new
  token changes them; no token keeps them.
- `the fixture check passes a fresh fixture and fails one whose export holds the root key`

Copy the check script into the image.

### Step 8 (Part C): Runbook and rehearsal

`RUNBOOK.md`:

- Rewrite the abuse list and section 9: a reset rotates every key and replica id and removes the
  slots.
- State that section 6 rollback does not apply after the reset: the old image does not boot on a
  new fixture, and on an empty volume it would recreate derivable keys.
- Add the deploy order: rehearsal, snapshot, record the five `peer_pubkey` values, deploy with a
  new token, checks.
- Checks: `/livez` 200; `/demo-seed/founder` 404; the three persona seeds 200; the endpoint file
  has no path and five new `peer_pubkey` values; the marker shows `random` and the token; the
  in-VM check script prints OK; plan 762's cap check passes on all five instances; then the
  starter and mobile smokes.

`rehearse.sh`:

- R1 expects founder 404 and steward 200.
- R3 expects the new image to refuse the old image's volume, then to replace it under a token.
- R6 expects the old image to fail on the new volume.
- A new scenario runs the check script.

### Step 9 (Part D): Remove the fallback

After row 766 records the deploy, delete the founder fallback and its test case.

## Done criteria

- Part A: the first three Step 1 tests fail on `origin/main` and pass on the branch. `mix test`,
  `mix format --check-formatted` and `mix compile --warnings-as-errors` pass with no test removed
  or skipped. The starter's `build`, `test` and `test:live` pass; `test:browser` passes, or the
  report says Chromium was not available.
- Part B: the three new tests fail before the change and pass after; `npm run typecheck` and
  `npm test` pass.
- Part C: the three new tests fail before the change and pass after; `bash -n` passes on both
  shell files; `rehearse.sh` ends with `REHEARSAL OK`, or the report says Docker was not available.
- Every part: `git diff --stat origin/main...HEAD` lists only that part's files in Scope,
  `git status --short` is empty, and no committed vector or wire fixture changed.

## STOP conditions

- Either of the first two Step 1 tests passes on `origin/main`.
- A fresh fixture log holds an op that the BEAM judge or lattice-client quarantines, and the cause
  is outside the fixture script. Examples: a transfer with fewer ops is refused; a root-bound
  Township or Toolshed id is refused.
- Any change is needed in a path listed under Out of scope, including any `apps/*/lib` file.
- The mobile ceremony fails for a transferred admin for a reason inside `clients/lattice-client`.
- The relay refuses a root-signed beacon relayed by the steward. Report it; do not make the root a
  relay realm.
- Plan 762, as merged, does not cap all five instances for manifest relay realms. Report it. The
  fallback is to take steward and neighbor out of `relay_realms` on the three Township and
  Toolshed instances, which makes those starter tabs read-only on the host.
- A step would contact `lattice-demo-wss.fly.dev`, run `fly`, or change a conformance vector.

## Maintenance notes

Not confirmed from the code. Nothing was run; this plan was written read-only.

- The unbound-replica reading. Step 1's fourth test settles it.
- Plan 762's interface: its file is outside the repository. If it adds manifest fields for limits,
  the prepare script must write them in Part C.
- Fly behaviour: that `fly deploy -e` reaches the entrypoint, and how Fly restarts a machine whose
  entrypoint exits. The live host's environment and volume were not inspected.
- Whether a root revoke returns a role that a published steward handed to another key.
- The Treehouse desktop shell as a non-root steward; nothing automated covers the launcher.
- Whether two own-key phones can run the invitation ceremony inside a slot group on the host.
- That `apps/township_web` and `Township.CarrierStateReport` accept a root-bound Matter id.
- `rehearse.sh` as changed; it needs Docker and both images.
- The machine and volume ids in `RUNBOOK.md` are from 2026-11-30.

Known and left alone: the starter banner says "Plaintext Loopback Relay" on the public host; the
Vite middleware has no loopback restriction (row 640); `fly.toml` leaves slots off; the runbook
says no mobile client uses slots, which row 641 made out of date.

After the reset, a phone or browser profile holding a group or routes from the old fixture cannot
connect: the server keys and replica ids are new. That is expected.

### Critical Files for Implementation

Paths are relative to the repository root.

- `scripts/demo_ecosystem_prepare.exs`
- `deploy/fly-demo/entrypoint.sh`
- `deploy/fly-demo/Caddyfile`
- `clients/lattice-browser-starter/src/lib/products.ts`
- `clients/treehouse-mobile/test/support/loopback_demo.ts`

## As built (2026-12-22)

The text above is the plan as written; the merged code differs here:

- The prepare lock never judges a stale lock, and the check of the files on disk decides (D-1008).
- The overdue loan is seeded by the fixture (D-1010), so a fresh fixture shows the tool out and overdue.
- A reset moves the old directory aside in one step before deleting it, so a reset cut short leaves
  the old fixture whole or no fixture.
- `Lattice.Log` loads the carrier's closed wire vocabulary before every restore, so a restart can read
  every operation the relay admitted.
- The entrypoint accepts one fixture directory, the one Caddy serves.
- Rehearsal R6 asserts only that the old image changes nothing. It is not a supported rollback.

Demo tooling left over is row 802.
