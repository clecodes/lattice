# 5. Capability matrix

For each thing the app wants to do: is the signed command in the frozen vocabulary, does a
client function exist, can the relay support it for a self-made phone key, and where has it
been proven. This is the list of substrate work the UX depends on.

Checked 2026-11-25 against `bd9ddcc55`. "Client" means `lattice-client` or `lattice-shell-kit`.
"Tauri" means the flow already runs in `clients/treehouse-tauri-shell`.

Legend: ✅ exists · ◐ partial · ❌ missing · n/a not needed

## Features

| Feature | Command | Client function | Relay support | Proven in | Mobile status |
|---|---|---|---|---|---|
| Read a Group and Thread | n/a | ✅ `observeTreehouse` | ✅ pull | Tauri, browser starter, M0 Node gate | ◐ M0, demo identities only |
| Post | ✅ `post` | ✅ `authorTreehouseCommand` | ✅ submit, for admitted realms | same | ◐ M0, demo identities only |
| Offline queue and heal | n/a | ✅ shell-kit outbox and acks | ✅ | same | ◐ M0 Node gate with memory storage |
| Push-triggered sync | n/a | ✅ `createFeedController` | ✅ `ops_available` | Tauri, M0 Node gate | ◐ not run on a device |
| Edit own message | ✅ `author_edit` | ✅ | ✅ | Sim, Tauri | ❌ |
| Delete own message | ✅ `author_tombstone` | ✅ | ✅ | Sim, Tauri | ❌ |
| Moderator remove | ✅ `moderator_tombstone` | ✅ | ✅ | Sim | ❌ |
| Archive thread | ✅ `archive_thread` | ✅ | ✅ | Sim | ❌ |
| Abilities per command | n/a | ✅ `memberCapability`, `liveTreehouseDelegations` | n/a | Tauri `snapshot()` | ❌ M0 uses its own picker |
| Invite and join (3 artifacts) | ✅ `issue_invitation`, `admit_member` | ✅ `treehouse_enrollment.ts` | ❌ **relay access for the new key is a manifest edit** | Plan 181 dev-trace variant, hand-written routes | ❌ |
| Invite with more than 3 threads | ✅ | ❌ capped by `TREEHOUSE_LITE_THREAD_CAP = 3` | n/a | | ❌ |
| Per-Thread root keys (bounded Threads) | n/a | ✅ `threadSigners` in admit; `prepareTreehouseBoundedThreadCreation` | n/a | Tauri native custody | ❌ mobile custody is single-key |
| Admit as moderator | ✅ `admit_member` level | ❌ helper hardcodes `member` | n/a | | ❌ |
| Offline invitation bundle | ✅ | ✅ `treehouse_offline_enrollment.ts` | n/a | Tauri | ❌ file hand-off, later |
| Revoke invitation | ✅ `revoke_invitation` | ✅ generic authoring | ✅ | Sim | ❌ |
| Remove member | ✅ `remove_member` | ◐ command and grant revocation exist; no single helper (the app composes them; `removalPending` is derived in the app) | ❌ **dropping relay access is a manifest edit** | Sim | ◐ row 638, Core: revocations then `remove_member`; the relay still admits the key |
| Change moderator | ✅ | ✅ `authorTreehouseRoleTransfer` | ✅ | Sim | ✅ row 638, Core (not in a started group's Thread: its root T holds it) |
| Transfer admin | ✅ | ✅ `authorTreehouseRoleTransfer` | ✅ | Sim | ✅ row 638, Core |
| Start a group | ✅ `create_space` | ✅ `prepareTreehouseBoundedSpaceCreation` | ❌ **a new replica needs a new relay instance in the manifest** (demo shortcut: row 623 slots, G-2) | Tauri local preview | ◐ demo builds only, demo slots (row 641, Core) |
| New thread | ✅ `create_thread` | ✅ `prepareTreehouseBoundedThreadCreation` | ❌ **same: route provisioning** (Plan 224 catalog path is operator-run) | Tauri local preview | ❌ |
| Rollover | ✅ archive + create | ◐ no helper; thresholds are policy | ❌ needs New thread | | ❌ |
| Durable "relay refused" | n/a | ❌ last sync only | ✅ relay reports it | | ❌ |
| Message send time | ❌ no time in an op | n/a | n/a | | design uses local first-seen |
| Shared display names | ❌ not in vocabulary | n/a | n/a | | design uses local petnames |
| Member key loss | ◐ `attest member key v1` adopted | ◐ `treehouse_member_continuity.ts` | | AF-3 not complete | out of scope |
| Admin phone loss | ❌ AF-2 fails today | | | | out of scope; stated in Safety |
| Notifications, background sync | excluded | | | | out of scope |
| Media, reactions | excluded | | | | out of scope |

## Mobile-specific adapters

| Adapter | State |
|---|---|
| Keychain custody (`expo-secure-store`) | written in M0, never executed; the Node gate used `MemoryKeyStore` |
| SQLite store (`expo-sqlite`) | written in M0, never executed; the Node gate used `MemoryMobileStorage`; rewrites the whole snapshot per save |
| Hermes crypto polyfills | bundle built; not run on a simulator |
| Camera and QR | not started; `lattice-mobile-core` has pairing QR and deep-link helpers for Township pairing, not Treehouse artifacts |
| Share sheet, `treehouse://` links | not started |
| App lifecycle (foreground, background) | not started |

## The substrate gaps, in priority order

### G-1 Relay access for a self-made key (blocks M2 and any real use)

The relay authenticates `trusted_peers` and lets `relay_realms` submit, both read from a
static manifest at start. Since the row 763 deploy (2026-12-22) the demo manifest lets `demo-steward` (a delegated admin; the group's root key is not published) and `demo-neighbor` submit
and lists `demo-observer` as a third participant. Tested 2026-11-25 from Node: a fresh device
key (realm `mobile-device`) was refused on the Space and Thread routes with `carrier peer
error: unauthenticated`, and held zero frames afterwards. So the M0 "Keychain" identity
cannot even read.

Options:

| | Approach | Cost | Trade-off |
|---|---|---|---|
| a | Operator edits the manifest and restarts for each joiner | none | not a product; fine for a 2-phone demo |
| b | Demo-only HTTP endpoint on the Fly testbed that admits a posted public key | small, server | anyone can join the demo relay; acceptable for a labelled public demo only |
| c | Relay derives admission from the Space log: a key is admitted if it is the recipient of an honored, unrevoked invitation or a current member | medium, server; touches the "relay holds no semantic authority" boundary | the real answer; needs its own plan and review |

Recommendation: (b) to unblock M2 on the demo relay, labelled as demo scaffolding, and open a
substrate plan for (c). Removal of relay access on `remove member` rides on (c).

Status (2026-11-30): (b) is built on both sides, as demo scaffolding only. Server side, row 621:
`scripts/demo_relay_node.exs` serves `POST /demo/admit`; an admitted key dials realm
`demo-key-<base64url key>` for 24 hours with 32 KiB of log growth per log, and a spent budget, the
admitted cutoff or the log ceiling answers `read_only`. Phone side, row 632: the demo bar's "This
phone's key" choice admits the device key, joins through the ceremony, and dials the saved Group's
routes under the derived realm; the offer, the admin saga and the saved Group keep the offer's realm.
It re-admits at most once a minute after the relay forgets the key, stops after an answer that asking
again does not change (no demo access, a key the relay already lists, another refusal), dials the
offer's realm for a key the relay already lists, and treats `read_only` as a plain state. When `no_demo_access` or
`key_in_use` comes only at a later re-admit, after the link already dials the derived realm, the same app
session redials the saved routes under the offer's realm (row 645); only if that redial fails does the bar say
reading and sending are stopped until Reconnect. Admit
replies are read only up to 16 KiB where the runtime has a body stream (on React Native, whose fetch
downloads the whole body first, only the parse is skipped), and a retry-after is honoured up to an hour. Evidence: Core against a local demo-admission relay; never seen on a simulator. Anyone
can join the demo relay, its operator can read everything on it and can withhold any of it, and an
admitted key gains no standing in a Group. (c) is still open.

### G-2 Provisioning a new replica (blocks Start a group, New thread, rollover)

Each replica is its own relay instance with its own key and URL in the manifest. Plan 224's
catalogued and listed path exists but is operator-run. Until a self-service path exists, the
app ships with one pre-provisioned Group and a fixed thread set, and hides or explains the
create actions.

Demo shortcut (server row 623, phone row 641; demo builds only; Core tier). On a demo relay started with
`--slots-dir`, the demo's "This phone's key" choice offers Start a group: the phone claims two of the relay's 16
demo slots (one per key, 6 new claims an hour, never given back), one for a bounded Space rooted in its own key and
one for a bounded Thread rooted in a one-shot key that grants the phone all Thread ops as moderator and is then
gone. Anyone who lets a key onto the demo relay can read both slots, and the relay's operator can read them and
withhold any of it. Evidence: Core against a local relay (`demo_start_group.test.mts`, `npm run
demo:start-group`); never seen on a simulator or against the hosted relay.

New thread and rollover stay absent, on purpose. The group's Thread root is gone by design, so its grant to the
founder can never be revoked and the Thread can never be pinned, rolled over or given a successor; and this phone
holds no Thread key custody to root another Thread (O-11). The phone can still invite into the one Thread, by
chaining each member's grant from its own. Not checked: the Elixir
`Authority.analyze` has not been run on that root, founder and member chain over an unpinned bounded Thread; the
TypeScript judge and the slot smoke (root to member) agree.

### G-3 Shared application layer (blocks nothing, saves duplication)

The Tauri workflow holds the verified-open, abilities and ceremony logic mobile needs. Lift it
into `lattice-shell-kit` behind custody and store ports (open decision O-1).

### G-4 Enrollment limits

Lift the 3-thread invitation cap toward the contract's 12, allow the moderator level in
`authorTreehouseAdmitAndGrant`, and decide the offer transport above one thread (O-4).

### G-5 Durable refusal

Persist the relay's refusal of an authored op so "relay did not accept" survives a restart
(O-6).

## Program-level conflict to resolve

[Plan 180](../../plans/180-group-first-roadmap.md) schedules iOS (Wave E) after E1, the
Android physical gate and pilot. Plan 296 starts with iOS. The operator started 296 on
2026-11-25, so this doc set treats 296 as a parallel demo track that makes no E1 claim; the
plan index should record that explicitly (open decision O-7).
