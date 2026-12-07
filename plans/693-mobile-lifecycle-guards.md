# Plan 693: Four small lifecycle guards in Treehouse Mobile

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- clients/treehouse-mobile/src/session clients/treehouse-mobile/src/local clients/treehouse-mobile/src/ui/join_view.ts clients/treehouse-mobile/src/demo clients/treehouse-mobile/src/composition.tsx`
> Open pull requests #285 and #288 touch nearby files. If anything changed, compare the excerpts
> below with the live files; a mismatch is a STOP condition for that step only.

## Status

- **Priority**: P2
- **Effort**: S (four independent steps)
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

Four places in the Expo app (`clients/treehouse-mobile`) leave a small window for a wrong state.
Each is cheap to close and each has a neighbouring piece of code that already does it correctly:
(1) "Sync now" can restart the relay link after the app went to the background, against the app's
"no background work" rule; (2) two joiner ceremony steps running at once can open two sessions on
the same replica file and leak one; (3) a saved ceremony record with a step name this build does
not know produces a Join screen with no buttons and no way out; (4) the public-demo connect fetches
two JSON documents with no timeout, size bound or shape check, so a slow relay leaves "connecting"
forever.

## Current state

All paths are under `clients/treehouse-mobile/`.

1. `src/session/commands/link_commands.ts`. `goOnline` (`:43-54`) has the guard:

```ts
  // The app went to the background, or the session closed, while the setting was being saved: the link stays
  // stopped. The choice is saved, so the next foreground (or the next session) starts it.
  if (ctx.stopped()) return ok(ctx.link.state());
```

   `syncNow` (`:91-99`) does not:

```ts
export async function syncNow(ctx: LinkContext): Promise<Outcome<FeedState, LinkRefusal>> {
  if (!ctx.historyOk()) return refuse("history_invalid");
  if (!ctx.identityOk()) return refuse("identity_mismatch");
  if (!ctx.local.setting("syncEnabled")) return ok(ctx.link.state());
  return attempt(async () => {
    await ctx.link.start();
    return ctx.link.syncNow();
  });
}
```

   The test to copy is in `test/core/link_commands.test.mts` (the "Background while the write is
   pending" case near line 259).

2. `src/session/ceremony/joiner_saga.ts`. `step()` (`:142-156`) sets `busy = true` and runs; it does
   not queue. `openSaved()` (`:178-205`) checks `if (session && openedFor === key) return ok(session);`
   then awaits `ports.openGroup(group)`, so two overlapping first calls both open. The admin saga
   serialises through a promise chain (`src/session/ceremony/admin_saga.ts:114` and `:258-261`):

```ts
  let chain: Promise<unknown> = Promise.resolve();
  ...
    const result = chain.then(task, task);
    chain = result.catch(() => undefined);
    return result;
```

3. `src/local/sqlite_local_store.ts:60-67`: `parseCeremony` accepts any non-empty `step` string.
   `src/session/ceremony/types.ts:25` and `:36` export `JOINER_STEPS` and `ADMIN_STEPS`.
   `src/ui/join_view.ts:103-104` falls to
   `default: return { ...base, panel: "none", title: joinFlow.screenTitle, body: "", actions: [] };`.

4. `src/demo/manifest.ts:57-63` and `src/demo/identities.ts:38-42` call bare
   `fetch(..., { cache: "no-store" })` and return `(await res.json()) as ...`.
   `src/composition.tsx:258-259` awaits both. The own-key path does it properly in
   `src/demo/admission.ts`: `ADMIT_TIMEOUT_MS = 10_000` (`:9`), `MAX_REPLY_BYTES = 16_384` (`:14`),
   `boundedText(res)` (`:63`), and an `AbortController` with a timer (`:112-115`).

Conventions: commands return `Outcome<T, Refusal>` built with `ok(...)` and `refuse("reason")`,
never throw across the session boundary. Tests are Node tests in `test/core/*.test.mts` run by
`npm run test:core`; they need the BEAM test build and the built TS client. Tests must exercise
behaviour, not read source files as text. Every commit touching this package must add a line to
`docs/treehouse-mobile/PROGRESS.md` (`scripts/check_treehouse_mobile_progress.sh`). Read
`clients/treehouse-mobile/AGENTS.md` first.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
```

| Purpose | Command | Expected |
|---|---|---|
| Prerequisites | `MIX_ENV=test ~/.asdf/shims/mix compile && npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-mobile ci` | exit 0 |
| Typecheck | `cd clients/treehouse-mobile && npm run typecheck` | exit 0 |
| Core suite | `cd clients/treehouse-mobile && npm run test:core` | all pass |
| One file | `cd clients/treehouse-mobile && npx tsx --preserve-symlinks --test test/core/link_commands.test.mts` | all pass |

Without the first command the Core suite reports dozens of "missing BEAM test build" failures.

## Scope

**In scope**: the source files named above, `src/app/join.tsx` (step 3 only: one new branch in its `act` callback, the `discarded` flag and its navigating effect, the error view with its retry action, and a provider-retry path placed before the `!joiner` guard,
step 3), `src/ui/strings.ts` (one new string for step 3), `src/ui/SessionProvider.tsx` (step 3 only: the
stage recompute after the discard, nothing else in that file),
tests under `test/core/`, and the `PROGRESS.md` log line.

**Out of scope**: the rest of `src/ui/SessionProvider.tsx`, the admin saga, `send_held_copy.ts`, the relay-loss
card, anything in pull requests #285 and #288, and the public demo relay itself.

## Git workflow

- Branch `claude/693-mobile-lifecycle-guards` from `origin/main`. One commit per step, style `fix(treehouse-mobile): ...`, each with its `PROGRESS.md` line.
- Do not push or open a PR unless told.

## Steps

### Step 1: `syncNow` respects a stopped link

Add `if (ctx.stopped()) return ok(ctx.link.state());` after the `syncEnabled` check. Add a test
beside the `goOnline` background case: background the session, call `syncNow`, assert the outcome is
ok and the link dialled nothing (use the same `reached` counter the neighbouring test uses).

**Verify**: the one-file test command passes.

### Step 2: Serialise joiner steps

Give the joiner saga the same `chain` as the admin saga and run every `step(...)` body through it,
so a second step starts only after the first settles. Keep `busy` semantics. Add a test in
`test/core/joiner_guards.test.mts`: start both steps while the first `openGroup` is still pending
(use a port whose `openGroup` resolves on a manual release), release it, let both steps settle,
then assert `openGroup` was called once (the second step finds the session already open, so it
cannot overlap the first) and closing the saga closes that one session.

**Verify**: `npx tsx --preserve-symlinks --test test/core/joiner_guards.test.mts` passes.

### Step 3: An unknown ceremony step is readable and leavable

In `parseCeremony`, leave parsing permissive (a record must still load). In `joinScreen`, replace
the `default:` result with a panel that has a title, a body string saying the saved invitation
state is not recognised by this version, and one action that discards the saved ceremony record.

The saga's `cancel()` (`joiner_saga.ts:428-432`) only clears in-memory `pending` and `refusal`; it
does not delete the saved record, so it is not enough. Find the existing path that removes a saved
joiner record (the one the Join screen's "start over" or "Cancel" action uses for a known step:
`grep -n 'ceremony' src/local/local_store.ts | grep -i 'delete\|remove\|clear'` and its caller in
the saga) and check whether it is gated on a known step through `atOrAfter`. Use it if an unknown
step passes its guards; if it is gated, add one saga method that deletes the record when, and only
when, the record's step is not in `JOINER_STEPS`. Add the string to `src/ui/strings.ts` next to the other `joinFlow`
strings. Then wire the action in `src/app/join.tsx`: its `act` callback dispatches fixed action ids
(`cancel`, `retry`, `sync`, ...) and silently ignores an unknown one, so add a branch for the new
action id that calls the saga method (or the existing deletion path) and then recomputes the stage.
The stored `stage` is written during connect (`SessionProvider.tsx:163` and `:249`) and by `finishJoin()` and
`src/app/index.tsx:17` routes on it, so after the record is gone it would stay `"joining"` and send the
user back to `/join`. `SessionProvider` already has `retry()` (`:371`), which bumps the attempt counter
and re-runs `boot.connect`, recomputing the stage from the store. Call `retry()` after the discard
(through the session context `join.tsx` already reads); add no new stage logic. After the reconnect the
stage can be `"onboarding"`. Do not add a stage-based redirect to `join.tsx`: an onboarding user
reaches `/join` from Choose ("Join a group"), so redirecting on that stage would make the ceremony
unreachable. Instead, in the discard branch only, set a local `discarded` flag and call `retry()`. `retry()`
returns before the reconnect finishes, so do not navigate there: in an effect, when `discarded` is
set and the provider reports a finished connect with a stage other than `"joining"`, replace the
route with the entry route (`/`). If the reconnect fails, the provider records an error, clears the joiner and leaves the stage at
`"joining"`, and the Join screen would render its empty default view. So while `discarded` is set
and the provider reports an error, render that error text with one action that calls `retry()`
again. That action must not go through the existing `retry` id: `act` returns early when `joiner` is null (`join.tsx:55`), which it is after a failed reconnect, and `retry` there calls `joiner.verify()` (`:69`). Handle the recovery action before the `!joiner` guard and call the provider's `retry()` directly; test that the action invokes it (reuse the screen's existing error and button components and an existing string if one
fits; otherwise add one to `strings.ts`). Add a view test for that state: a discarded record plus
a connect error yields a non-empty body and one enabled retry action. There is no render harness, so check by hand if
a Simulator is available (discard leaves `/join`; "Join a group" from Choose still opens it) and
say in your report whether you did. The package has no render-level test harness, so assert the id the view emits equals the
id the `act` branch handles by exporting the id as a constant from `join_view.ts` and importing it
in `join.tsx`. Add a view test: a record with `step: "future_step"` yields at least one enabled action. Add a saga
test: after that action runs, the local store holds no joiner ceremony record and the launch stage
is no longer `"joining"` (drive the same connect function `SessionProvider` calls on `retry()` against
the emptied store, since there is no render harness).

**Verify**: `npm run typecheck` and the join view test pass.

### Step 4: Bound the public-demo fetches

In `manifest.ts` and `identities.ts`, use an `AbortController` with the same 10-second timeout and
read the body with `boundedText` from `admission.ts` (export it if it is not exported). Validate the
shape before returning. The app dials `endpoints[].ws_url` (`src/composition.tsx:101-109` maps
`manifest.endpoints` into routes; `treehouse_routes` is not consumed there), so validate that array:
each entry must have string `replica`, `product`, `ws_url`, `peer_realm` and `peer_pubkey` fields,
and every `ws_url` must parse as a `wss:` URL (or `ws:` when the demo origin is `http:`) whose
hostname equals the demo origin's hostname. Compare hostnames only, not ports. Reuse `routesOnOrigin`
(`src/demo/own_key.ts:35`, already imported by `src/demo/slots.ts`) for that comparison, or mirror its
loopback equivalence exactly: it treats `localhost` and `127.0.0.1` as one host, so an
`http://localhost:4177` origin legitimately gets `ws://127.0.0.1:<port>` endpoints and must be accepted.
Do not write a stricter plain string comparison. The seed reply must
have string `realm` and a 64-character hex `seedHex`. On any failure throw the file's existing
`demo_endpoints_fetch_failed:` / `demo_seed_fetch_failed:` error style with a reason suffix. Add
tests with a fake `fetch`: a reply that never resolves rejects after the timeout (use fake timers),
an oversized body rejects, an endpoint whose `ws_url` is on another host rejects, a valid
manifest whose relay port differs from the origin's port is accepted, and an `http://localhost:4177`
origin with a `ws://127.0.0.1:<port>` endpoint is accepted (while `ws://example.test` still rejects).
The validated manifest must also yield at least one route the app can use: `routesOf()` in
`src/composition.tsx` drops entries whose `product` is not a Treehouse Space or Thread, and an empty
route list would put the app in the Group stage unable to connect. Reject a manifest with an empty
`endpoints` array or with no entry of a supported product (reuse the product test `routesOf()`
applies; do not duplicate the list), and add a test for each.

**Verify**: `npm run typecheck && npm run test:core` pass.

## Done criteria

- [ ] `grep -n 'ctx.stopped()' clients/treehouse-mobile/src/session/commands/link_commands.ts` shows two matches
- [ ] Four new behavioural tests exist and pass; none reads a source file as text
- [ ] `npm run typecheck` and `npm run test:core` exit 0
- [ ] `scripts/check_treehouse_mobile_progress.sh` passes for the branch
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- A step's file was rewritten by pull request #285 or #288 since this plan was written: skip that step and report.
- Serialising joiner steps makes an existing joiner test time out (a step that awaits another step would deadlock): report the call path.
- The demo manifest's real shape differs from the fields named in step 4: read `DemoEndpointsManifest` and `DemoEndpoint` in `manifest.ts` and use their fields; if endpoints legitimately live on another host, stop.

## Maintenance notes

- New link commands should copy the `ctx.stopped()` check.
- The unknown-step screen is the downgrade path; when a step is renamed, add a migration rather than relying on it.
- Deferred: `keychain_custody.ts` keeps a cached seed after an "unavailable" read; the app shell (`SessionProvider.tsx`) has no render-level tests.
