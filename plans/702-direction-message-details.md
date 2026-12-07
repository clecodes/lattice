# Plan 702 (direction): A Message details sheet that explains where a post sits and why

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- "clients/treehouse-mobile/src/app/thread" clients/treehouse-mobile/src/ui clients/treehouse-mobile/src/session/projections docs/treehouse-mobile/04-screens-and-flows.md`
> If anything changed, re-read the cited files; if a Message details screen now exists, STOP.

## Status

- **Priority**: P3
- **Effort**: S–M
- **Risk**: LOW
- **Depends on**: none (a later arrival-based rule, ledger row 656, may change one sentence; see maintenance notes)
- **Category**: direction
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

Posts in a Lattice thread carry no timestamp. Their order is the canonical order of the op graph,
not the order they arrived, so a post written offline lands in the middle of a thread when its
author reconnects. This is the offline-first behaviour an evaluator will question first. The app
marks such posts "Arrived later", but there is nowhere to see why a post sits where it does, who
signed it, or whether it was judged valid. The design docs specify a Message details screen for
exactly this, and the long-press sheet has a slot for it, but the screen was never built. The data
it needs is already computed by the session's projections.

## Current state

All paths are under `clients/treehouse-mobile/` unless noted.

- `docs/treehouse-mobile/04-screens-and-flows.md`: line 16 shows the navigation
  "Threads ─► Thread ─► Message details ─► Verify (this message)"; line 177 lists the sheet action
  "Details | any | opens Message details"; lines 214 and 235 record that it does not exist yet
  ("no Message details screen yet", "Details is still not in the sheet").
- `src/app/thread/[replica].tsx`: the thread screen. Near line 80 a comment explains the read
  marker and the positional "Arrived later" rule and says it "needs an arrival-based rule first
  (PROGRESS)". That rule is ledger row 656.
- `src/ui/thread_view.ts` builds the list items shown in a thread from the session's timeline
  projection; `src/session/projections/` holds the projections (timeline, abilities, roster).
- `src/app/audit.tsx` is the existing "Verify & audit" screen. Reuse its vocabulary and its way of
  showing a judged result.
- The long-press action sheet for a message lives with the thread screen's components under
  `src/ui/` (find it with `grep -rn 'Delete' src/ui src/app/thread | head`).
- Vocabulary is fixed by `docs/treehouse-mobile/01-ubiquitous-language.md`: use its words ("admin",
  "Delete", "Arrived later"), and add any new user-facing string to `src/ui/strings.ts`.
- Rules: view logic goes in a pure `*_view.ts` function with a Core test, screens stay thin (see
  `src/ui/join_view.ts` and its test for the pattern); tests exercise behaviour, never source text;
  every commit adds a line to `docs/treehouse-mobile/PROGRESS.md`; tier claims are "Core" unless a
  Simulator run was made and recorded. Read `clients/treehouse-mobile/AGENTS.md` first.
- No client uses time travel today (`grep -rn 'stateAt\|state_at' clients/*/src` finds nothing),
  and a full re-judge of history is already slow near 4,000 ops (ledger row 657). Do not add one.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
```

| Purpose | Command | Expected |
|---|---|---|
| Prerequisites | `MIX_ENV=test ~/.asdf/shims/mix compile && npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-mobile ci` | exit 0 |
| Typecheck | `cd clients/treehouse-mobile && npm run typecheck` | exit 0 |
| Core suite | `cd clients/treehouse-mobile && npm run test:core` | all pass |
| Simulator (optional, needs Xcode) | `cd clients/treehouse-mobile && npm run ios` | app launches |

## Scope

**In scope**: a new route file for the details screen under `src/app/thread/`; a new
`src/ui/message_details_view.ts` and its Core test; the sheet component (one new action); `src/ui/message_sheet.ts` and
`test/core/message_sheet.test.mts`, `test/core/review_239_fixes.test.mts` and
`test/core/refusal_states.test.mts` (see step 3);
`src/app/thread/[replica].tsx` (it owns the sheet callback, the router and the merged late-arrival
flag, so it opens the details route with the replica, the message id and that flag; timelines are keyed by replica and a sibling route does not inherit `[replica].tsx`'s parameter, so the details screen reads `timelines[replica]` from its own parameter and never scans other threads; cover that lookup in the view test);
`src/ui/strings.ts`; `docs/treehouse-mobile/04-screens-and-flows.md` (replace the two "does not exist"
notes with a statement that the screen is partial: it ships without the Verify action of lines 16 and 251-252, without delivery, and with an edited flag rather than an edit-history count, all deferred to row 715. Do not remove the notes outright, and do not describe the screen as complete. These three known gaps are not STOP conditions; any other disagreement with the design still is) and `PROGRESS.md`.

**Out of scope**: the read marker and the "Arrived later" rule (row 656), judge performance (row
657), a history scrubber, timestamps of any kind, `clients/lattice-client`.

## Git workflow

- Branch `claude/702-message-details` from `origin/main`. Commit style: `feat(treehouse-mobile): ...`, each commit with its `PROGRESS.md` line.
- Do not push or open a PR unless told.

## Steps

### Step 1: Decide what the sheet can truthfully show, from data already projected

Read the timeline projection's item type (`MessageView`, `src/session/projections/thread_timeline.ts:39-58`).
List the fields available per message without new judge work: author (petname and key fingerprint),
the op id, honored or refused and the reason (`standing`, `notCountedReason`), edited, removed by
the author or by a moderator, the device-local first-seen time (`firstSeenMs`, possibly null), and
the "Arrived later" flag. Write the list into your report.

Known before you start: the timeline item type (`MessageView`) carries no dependency ids, and it
records a removal only as by the author or by a moderator, without the remover's identity. So the
sheet shows only what the item carries today: author, op id, honored or refused with the reason,
edited or deleted and by which role, and whether it carries the "Arrived later" caption. Do not add
"written after" rows or name the person who removed a post; those need projection changes and are
ledger row 715.

**Verify**: each field is read from an existing projection; none needs a new call into the judge
or a change to the projection.

### Step 2: The view function and its test

Create `message_details_view.ts`: a pure function from (a `MessageView`, the roster, and an
`arrivedLate` boolean) to a view model with a title, rows of label and value, and one sentence "why
it is here". Pass `arrivedLate` from the thread screen's list item (`thread_view.ts:66`, which is
`m.arrivedLate || marks.arrivedLate.has(m.id)`): the projection's own flag is false after the screen
marks the thread read, while the thread keeps the caption from `openMarks` (`thread_view.ts:110-141`),
so the details must use the merged flag and take it as a route parameter. The sentence has two
cases. Default: "Posts are ordered by the group's shared rule, not by time, so a post's place does
not depend on when it reached this phone." When `arrivedLate` is true: "It was unread and sorted
above a post marked as read on this phone." That is the projection's positional rule
(`thread_timeline.ts:20-21`, `:207-213`; it reads the read set, not arrival time), so never say it
arrived after later posts, and never use `firstSeenMs` to word it. Test: an honored post, a late
post (flag true), an edited post, a deleted post (by author, by moderator) and a refused own post.

**Verify**: the new test passes under `npm run test:core`.

### Step 3: The screen and the sheet action

Add the route and a thin screen that renders the view model. There is no per-message audit view (`audit.tsx` is per
replica), so this plan adds no Verify action; row 715 carries it. Add
"Details" to the message sheet for every message, as `04-screens-and-flows.md:177` specifies.
Follow the accessibility pattern of the existing sheet actions (labels, roles).

`src/ui/message_sheet.ts` defines the action ids (`SheetItem`), their labels (`sheetItemLabel`) and
eligibility, and today `sheetItems` returns `[]` for a removed message (`m.removed !== null`) and returns
early with Copy only for a message that is not `honored`. Add a `details` item to `SheetItem` and
`sheetItemLabel`, and exclude it from `ConfirmedItem` (`message_sheet.ts:20`, today `Exclude<SheetItem, "copy" | "edit">`). In `MessageSheet.tsx` `pick` (`:48-60`) sends every item except Copy and Edit to `setConfirming`, so Details would only redraw the sheet: give it its own non-confirming branch that closes the sheet and calls a new `onDetails(message)` prop, which `[replica].tsx` uses to open the route. Test that picking Details invokes that callback and never enters confirmation (extract the branch decision into `message_sheet.ts` if there is no render harness). Update both guards so Details is offered for every message: removed, refused and
honored. `sheetFor` returns null when no item is left and `canOpenSheet` in `[replica].tsx:71` opens the
sheet only when `sheetItems(...)` is non-empty, so both follow from the helper once Details is always
present. Update `test/core/message_sheet.test.mts` (and every exact-list assertion in `review_239_fixes.test.mts` and
`refusal_states.test.mts`, including lists such as `["copy", "delete"]`, which now also contain `details`) so removed, refused and honored messages
each include `details`, and the existing Copy, Edit, Delete and Remove eligibility is otherwise unchanged.

**Verify**: `npm run typecheck` and `npm run test:core` pass. If Xcode is available, open a thread
in the Simulator, long-press a post, open Details, and record the screenshot per the package's
evidence rules; otherwise state "Core tier only".

## Done criteria

- [ ] `src/ui/message_details_view.ts` and its test exist; the test covers the five cases in step 2 and passes
- [ ] The message sheet offers "Details" and the route renders
- [ ] `grep -n 'no Message details screen' docs/treehouse-mobile/04-screens-and-flows.md` prints nothing
- [ ] `grep -n 'row 715' docs/treehouse-mobile/04-screens-and-flows.md` prints the partial-screen note naming Verify, delivery and the edit-history count as deferred
- [ ] `npm run typecheck` and `npm run test:core` exit 0
- [ ] `docs/treehouse-mobile/PROGRESS.md` has the log line with the tier that ran
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- A field in step 1 needs a new judge pass or a prefix re-materialization of history.
- A design needs a field `MessageView` does not carry (dependency ids, the remover's identity, a per-message audit link): do not change the projection; report the field. Those are row 715.
- A design doc and the code disagree on a word or flow: report both; the docs win until the maintainer says otherwise.

## Maintenance notes

- If row 656 lands an arrival-based per-message fact, update the late-arrival sentence to use it and say "arrived after" only then.

- A "group before the last sync" view was considered and left out: it needs a prefix re-judge, which row 657 shows is too slow today. Revisit after incremental judging exists.
- The browser starter has a DAG inspector and a "Test Unauthorized Archive (Quarantine)" button that the phone lacks; the details sheet is the phone's first step toward showing the same facts.
