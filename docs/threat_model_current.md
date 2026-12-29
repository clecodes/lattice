# Threat model: the relay, the demo testbed, the clients and Treehouse groups

Written 2026-12-22 against commit `48313907`. This covers what runs today: the carrier relay, the public Fly testbed, the
mobile app, the browser starter with its client libraries, and Treehouse groups. The older files cover other things:
[threat_model.md](threat_model.md) the v1 capability gateway, and [threat_model_v2.md](threat_model_v2.md) the signed op-log
engine.

**In short.** Signatures stop one person from writing as another. Nothing here hides content from the relay or from anyone it
lets read. The relay can hold back or lose anything it stores. Removing someone changes what counts from then on; it does not
take back what they have.

How to read the evidence: codes such as [R1] point to the [evidence table](#evidence). Each entry is marked **T** (tested:
the named test was run and passed at this commit), **C** (read from code, not run) or **D** (assumed from a design note or
runbook, not checked here). Things nobody checked are under [Assumptions](#assumptions). "Row N" is a row in the [plan
ledger][ledger], where open problems are tracked.

## Summary

"Private relay" means a relay started from a manifest that lists its peers. "Testbed" means the public demo.

| Party | Read | Withhold or delay | Forge | Disrupt |
|---|---|---|---|---|
| Relay operator | Everything stored, plus connection metadata | Anything, for anyone | No one's ops, unless the operator also holds that person's key; can give false answers about storage | Stop, wipe or roll back the relay |
| Someone on the network | Nothing inside TLS; everything on a plain `ws://` link | Can block traffic | No ops | Can cut connections |
| Stranger, no admission | Private relay: nothing. Testbed: public files, and can admit themselves | Nothing | No ops | Can use up connections and shared admission allowance |
| Admitted non-member | Every log their key may open | Nothing | Can store ops, which readers do not count | Can use up space and write allowance |
| Member | Every log their key may open | Their own ops | Only as themselves | Can fill a log; can copy content out |
| Removed member | What they hold, and new content while the relay still admits them | Their own ops | New posts under a revoked grant do not count, once readers have the revoke | As an admitted non-member |
| Admin or moderator | As a member | Invitations and admissions | No one's posts | Remove people, hide posts, archive threads for good |
| Holder of the starting key | Nothing extra by itself | Root-only actions | No one's posts | Cancel any grant |
| Holder of an unlocked or stolen device | All that device holds | That person's ops | Anything as that person | All that person can do |
| User of a published demo persona | All five demo logs | Nothing | Anything as that persona | Use up demo space, hand on its role, archive the demo thread |

## Terms

- **Op**: one signed entry in a log. Its id is a hash of its content and it names the ops it follows [K1].
- **Admitted**: the relay lets a key connect. This is separate from being a group **member**.
- **Refused**: the relay does not store the op. Wrong log, too large, no write right or no space left are refusals [R3] [R4].
- **Quarantined for a bad signature**: the relay keeps the op as evidence, up to a cap, and leaves it out of what
  readers pull [R4]. Its id and the reason can still show in replies and diagnostics.
- **Quarantined by a reader**: the signature is good but the author had no right to do it. The relay stores and serves the op,
  because it does not judge rights. Each reader leaves it out [K2] [R6]. The text is still there for anyone who looks at the
  raw log.

## Relay operator

**Can read** every op in every log. Ops are stored and sent as plaintext, and there is no content encryption [R6] [D1].

**Can withhold** any op from anyone, serve an old copy, or show different people different histories. A client notices when
an op it receives depends on one that is missing [C3]. If nothing it holds points to the missing op, it cannot tell [K3]. A
withheld revoke therefore leaves the removed person's ops counting for whoever has not seen it.

**Can forge** no member's op by being the relay: clients check the id and signature of every op they pull [C2]. An operator
who also holds someone's key can sign as them. On the testbed that is the case for the starting key and all three personas
[F3] [F5]. Its own replies (accepted lists, "new data" hints) are not signed one by one. "On relay" is therefore the relay's
word, not proof that it kept the op [C1].

**Can disrupt** by stopping, wiping or restoring the relay. What members already hold stays with them, and a relay can be
filled again from a member's copy, but only as far as that copy goes [R8].

## Someone on the network

- **TLS** hides content and protects it in transit. The relay does not provide TLS. It speaks plain WebSocket, on loopback by
  default, and expects something in front to add TLS [R9]. On the testbed, Fly's edge does that, so traffic is plaintext from
  the edge inward [F1].
- **The session's peer-key check** happens while the connection is being set up. Each side signs fresh random values. The client
  refuses a server whose realm or key is not the one it saved [C1], and the relay refuses a key it does not know. A recorded answer cannot sign in
  a new connection [R1] [K4]. The check encrypts nothing and does not sign later frames; only TLS protects those in transit.

A plain `ws://` link therefore has no privacy even when the peer-key check passes. The mobile app and browser starter accept
`ws://` only for loopback [C4]. [Row 773][ledger] tracks making the signed handshake name the server the client expects, and
the same loopback limit for pairing.

The client's saved server key is only as good as its source. For the testbed it comes from a file fetched over HTTPS from the
same origin [M6], so there it adds little beyond HTTPS.

## Stranger with no admission

On a **private relay**, an unknown key gets `unauthenticated` with no reason, and nothing is served before sign-in [R1]. A
connection that does not sign in is closed at a deadline [R1]. The health answers carry no content [R10].

On the **testbed**, anyone can admit a fresh key, the persona keys are published, and the Township page is open to all [F1]
[F3]. Treat the demo logs as public.

Not stopped: there is no limit per source on connections or admissions, and the admission allowance is shared by everyone, so
one party can use it up ([row 703][ledger]). Admission is described in the code as "a speed bump, not a security control"
[R11].

## Admitted non-member

**Can read** every log that admits the key, whether or not the group lists them [R1] [R11]. On the testbed that is both
Treehouse logs. Township and Toolshed refuse self-admitted keys [R11].

**Can write** only where the relay allows it. A key with read access alone gets `read_only` [R3]. Otherwise their validly
signed ops are stored and served, and readers leave them out as `no_capability` [K2] [C5].

**Can disrupt** by using up space. These limits apply:

- each op has a size limit, and each log has limits on bytes, entries and bad-signature evidence [R4];
- each realm has a write allowance that reconnecting does not reset [R12];
- on the testbed's Treehouse logs, self-admitted keys stop at a lower cutoff, member or not, which leaves a reserve for the
  listed peers [R11]. This cutoff is checked before the write, so one op can pass it; the general limits above check the result.

A full log still serves reads but takes no new writes [R4]. Reads have no allowance ([row 703][ledger]).

## Member

**Can read** all history in the group's logs, including from before they joined, and can copy it anywhere. "Deleted" posts
are hidden from the view, but the text stays in the log [G1].

**Can forge** nothing as someone else. Only the author can edit or delete a post, apart from a moderator's removal [G1]. A
member can sign two conflicting ops, and all readers settle on the same winner [G1].

**Can disrupt** by posting until a log is full. The app has no unlimited-history answer; only an operator can make room [D2].

## Removed member

Removal in the app is several signed ops: a revoke for each grant (threads first, then the Space), then `remove_member` [M1].
The member list alone is not enough. If only `remove_member` is written, their thread grants stay active and their posts
still count [G2].

**What it does.** Once a reader has a valid revoke, it leaves out every op under that grant, or under a grant made from it,
that the revoke had not already seen [K5]. Posts the revoke had already seen still count [G2]. Honest posts that had not
reached the remover's device when it signed also stop counting, for everyone.

**What it does not do:**

- It does not delete anything from their device or from other members' devices.
- It does not close their relay access. The operator must do that separately, and until then they can keep reading new content
  [M3].
- It has no effect for a reader who has not received the revoke.
- It covers the grants the remover's app holds when it signs. A grant that reaches the app later can still count [M1].
- It is not a key ban: an admin can invite the same key again after the removal and admit it with a new thread grant.
  What the removal stopped counting stays uncounted [M7].

**Invitations follow a different rule.** The recipient signs for this Space, this invitation, their own key and the exact
list of threads. The membership level is not part of what they sign, and the same acceptance can be admitted more than once
[G3]. [Row 777][ledger] tracks both. Revoking an invitation stops later acceptance. It does not cancel an admission made at
the same time by someone who had not seen the revoke [G3].

## Admin and moderator

The **admin** role issues invitations, admits and removes. The **moderator** role hides posts and archives threads. Archiving
has no undo; a moderator can still hide posts afterwards [G1].

An admin cannot write as another member or change their posts. An invitation is tied to one key, and the invited person must
sign the acceptance, so it cannot be moved to another key [G3]. An admin can admit any key they like, including several of
their own; nothing proves that two keys are two people.

**Handing admin over** gives the role to another key. Once readers have the handoff, they count the new admin's actions. The
old admin's earlier actions still count, and ones signed without having seen the handoff are left out [G4]. It has limits:

- It does not move the power to cancel old grants. Only the grant's issuer or the starting key can revoke it, so a new admin
  may be unable to remove people the old one let in [K6] [M1].
- It does not end the starting key's powers (next section).
- The moderator role is handed over separately [M1].

## Holder of the starting key

Each log's id is bound to the key that created it, and nobody else can claim that place [K7]. This key can revoke any grant
and sign the beacons that make leases run out [K6] [K8]. It can also sign an end marker for a whole log. The BEAM registry
obeys it for good [K8]. The mobile app and the browser starter check who signed it and do nothing more, so there the log goes
on [C6]. Those powers stay with it after an admin handoff. It cannot sign as anyone else.

In a normal build of the mobile app, a relay operator sets up new groups [M3]. The operator may then hold the starting key as
well as the relay. Ask before relying on a group.

**If the starting key is lost,** no one can make another, and there is no recovery or rotation. Grants it issued directly,
with no end date, can no longer be revoked by the people left, and no new root-signed beacon can be made [K9]. **A group does
not survive this today**, and the app says so [M3]. The only handoff in the app is transferring admin beforehand, with the
limits above. [Rows 757 and 759][ledger] track the missing pieces. If it is stolen, the thief has the same powers for good.

## Someone holding an unlocked or stolen device

Where private keys are kept:

| Place | Private key | Group content |
|---|---|---|
| Mobile app | The phone's own key: OS secure store; on iOS the app asks for "only while unlocked, only on this device" [M4]. Demo personas: published keys, fetched from the demo site [M8] | SQLite files, not encrypted by the app [M5] |
| Browser starter | Published demo keys only, fetched on each sign-in and held in page memory [B1] | IndexedDB, not encrypted by the starter [B1] |
| Client libraries | Hold none; the app passes in a signer [C1] | Whatever store the app supplies |
| Relay | Its own server key, in a plaintext file only its user may read [R13] | Plaintext log files |

On an **unlocked phone** the holder can read everything the app holds, export the Space, and act as that person. The app asks
for no extra unlock before signing. The key is loaded into the app's memory to sign, so a compromised app or operating system
can take it [M4]. The app never swaps in a new key when the stored one cannot be read [M4]. On a **locked phone**, protection
rests on the OS and was not tested here.

**After a loss** the app cannot recover the phone's key [M3]. Revoking its grants stops its group actions for readers who
have the revokes. Whether the key can still connect and read is a separate decision for the relay. There is no remote wipe.
An exported Space file is plaintext. It holds the signed Space history: public keys of members and invited people, who joined
and left, and thread names. It holds no private keys, no thread posts and no unsent posts [M5]. Whoever controls the browser
starter's web origin controls the page and the keys it uses.

## Someone using a published demo persona

By design, the testbed publishes seeds for `steward`, `neighbor` and `observer`, so any op signed by them could come from
anyone. The key that created the logs is not published and is in no export [F3].

- All three can read all five demo logs. `observer` cannot write [F3].
- `steward` and `neighbor` can post as those personas, and can use up the space kept back from self-admitted keys.
- `steward` can hand on the roles it holds, archive the shared thread, close or reopen the Township matter, and list or hand
  out the Toolshed tool. A role can be handed on again by whoever holds it. The archive has no undo short of a reset. It
  cannot revoke the seeded `neighbor`, and no published key can sign a beacon [D2]. The
  [runbook](../deploy/fly-demo/RUNBOOK.md) has the operator's view.

On the testbed, the holder of the starting key is whoever can read the server's volume: the root seed is kept there as a
plaintext file [F5]. **Never put private conversation on the testbed.**

Optional **demo slots**, which let a visitor start their own group on the relay, are off in the deployed settings [F1] and
off by default in code [R14]. If turned on, every admitted key can read every slot. A slot ends 7 days
after its claim and its log on the relay is deleted; the operator could still have copied it, and phones keep their own
copies. [Rows 703 and 819][ledger] must close first; rows 677 to 679 closed on 2026-12-23.

## Metadata

Even if post text were encrypted, the relay and every admitted reader would still see author keys, log ids, the order of ops
and what each follows, command names, targets, grants, roles and invited keys [D1]. The relay and its host also see network
addresses, connection times and which key opened which log. Display names given on a phone stay on that phone [M5]. The
relay's telemetry reports a self-admitted key only as "demo-key" [R11]. What the hosting platform records was not checked.

## Snapshots and backups

A copy of the relay's disk exposes every log in plaintext and the relay's server key [R6] [R13]. A copied server key lets its
holder pose as that relay to clients that saved it. On the testbed the volume also holds the root seed, so a snapshot gives
root power over the demo logs until they are wiped [F5]. Snapshots from before the current key scheme hold derivable keys and
must never be served [D2].

Restoring an old snapshot takes the relay back in time: later ops are missing until someone who holds them sends them again.
[Row 774][ledger] tracks making the relay's own counter unable to go backwards. Local stores on phones and browsers are not
encrypted by the app. Whether OS backups include them was not checked.

## Relay failures that look like attacks

- The relay writes to disk before it acknowledges an op, and acknowledged ops are there after a restart [R8].
- After some storage failures the relay stops taking writes until it is restarted, while its liveness check still passes ([row
  721][ledger]).
- Some ops the relay admits cannot yet be read by TypeScript clients ([row 769][ledger]).
- The server key is currently shared with connection processes, and crash dumps are not turned off ([row 772][ledger]).

## Evidence

Paths are from the repository root. `CS/` is `apps/lattice_carrier_server/`, `LC/` is `apps/lattice_core/`, `MOB/` is
`clients/treehouse-mobile/`.

| Code | Mark | Source |
|---|---|---|
| R1 | T | `CS/test/lattice_carrier_server_test.exs`: "authentication failures stay coarse while telemetry retains the reason"; "protocol requests are refused before authentication"; "a captured signed challenge cannot authenticate a new connection"; "an upgraded socket closes when authentication misses its deadline". "a trusted production client pulls the configured log". Access is by key, not membership: `CS/lib/lattice_carrier_server/web_socket.ex` `peer_key/2` (C) |
| R3 | T | `CS/test/lattice_carrier_server_test.exs`: "relay remains read-only unless the server explicitly enables the realm"; "relay reports quarantine rejection and pending without growing the frontier" |
| R4 | T | `CS/test/relay_bounds_test.exs`: "an operation over the limit is refused as malformed and nothing is stored"; "the entry cap refuses the relay that would pass it and reads keep working"; "the byte cap is checked on the exact candidate". "the quarantine cap refuses new evidence and still accepts valid operations". Left out of pulls: `CS/lib/lattice_carrier_server/holder.ex` `build_read_page/4` (C) |
| R6 | C | `CS/lib/lattice_carrier_server/holder.ex` `relay_owned/4`, `relay_admit/2`: structure, admission and size only. `atomic_dump/4`, `build_read_page/4` |
| R8 | T | `CS/test/relay_reseed_test.exs`: "a relay is disposable and reseedable from a member's retained copy"; "a stale member copy reseeds a relay that is visibly behind the acknowledged op". `CS/test/lattice_carrier_server_test.exs`: "an acknowledged relay survives supervised server restart" |
| R9 | C | `CS/lib/lattice_carrier_server/listener.ex` |
| R10 | T | `CS/test/health_test.exs`: "livez answers unauthenticated while readyz is content-free" |
| R11 | T | `CS/test/demo_admission_test.exs`: "admitted keys stop at the admitted cutoff while manifest realms keep the reserve"; "an out-of-scope instance in the same manifest refuses the admitted key"; "an admitted key authenticates on every scoped instance under its derived realm only"; "demo telemetry carries no key material". Quoted words: `CS/lib/lattice_carrier_server/demo_admission.ex` moduledoc (C) |
| R12 | T | `CS/test/relay_budget_test.exs`: "reconnecting does not reset a realm's relay budget"; "two realms on one instance have separate budgets" |
| R13 | C | `CS/lib/lattice_carrier_server/manifest.ex` `load_identity/3`, `identity_permissions/2` |
| R14 | T | `CS/test/demo_slots_test.exs`: "off by default: no claim route, scoped?({:demo_slot,1}) false". Slot readers: `CS/lib/lattice_carrier_server/demo_slots.ex` moduledoc (C) |
| K1 | T | `LC/test/lattice2/log_sync_test.exs`: "op id is a deterministic content hash; same content => same id"; "behavior 4: a tampered op fails verification and is quarantined at sync" |
| K2 | T | `LC/test/lattice2/authority_test.exs`: "behavior 5: a command whose cap does not chain to a valid delegation is quarantined" |
| K3 | C | `LC/lib/lattice/log.ex` `verify_authenticity/1` documentation |
| K4 | T | `LC/test/lattice2/carrier_session_test.exs`: "both signature directions bind the server nonce"; "wrong realm or wrong key is rejected" |
| K5 | T | `LC/test/lattice2/authority_test.exs`: "behavior 10: ops authored under a revoked delegation are quarantined". Ops the revoke had not seen: `LC/lib/lattice/authority.ex` `revoked_as_of?/5` (C) |
| K6 | T | `LC/test/treehouse/founder_lifecycle_probe_test.exs`: "P03 a surviving issuer revokes its child but cannot revoke the founder's grant". Issuer or root: `LC/lib/lattice/authority.ex` `revoke_authorized?/4` (C) |
| K7 | T | `LC/test/lattice2/root_binding_test.exs`: "create_replica binds the replica id to the creator's root key"; "a forged self-issued genesis is quarantined and confers no role on any realm" |
| K8 | T | `LC/test/lattice2/root_binding_test.exs`: "only the bound root may tombstone; a non-root request is refused" (BEAM registry only). Beacons: `LC/lib/lattice/authority.ex` `classify_beacon/6` (C) |
| K9 | T | `LC/test/treehouse/founder_lifecycle_probe_test.exs`: "P04 founder loss before pinning cannot be repaired with an impostor genesis"; "P05 an unconfigured witnessed beacon is refused without lapsing a lease". See also [founder_loss_in_app.md](research/founder_loss_in_app.md) (D) |
| G1 | T | `LC/test/treehouse/thread_test.exs`: "an author edits an honored lineage without moving the original post and cannot revive a tombstone"; "causal archive denies post and author changes; moderator can tombstone and repeat archive"; "target and author refusals precede archive, and quarantined lineage cannot be laundered"; "two real author forks choose one canonical edit in either delivery order". Text staying in the log: `LC/lib/treehouse/thread.ex` `tombstone/2` (C) |
| G2 | T | `LC/test/treehouse/domain_test.exs`: "membership removal needs the actual issuer's independent replica revocations" |
| G3 | T | `LC/test/treehouse/invitation_test.exs`: "acceptance cannot change recipient, invitation, Space, signature or membership level" (for the level it only shows that an unsupported one is refused); "repeated authorized admission is one visible member and removal drops observed membership"; "revocation and changed Thread scope prevent later acceptance"; "concurrent revocation does not rewrite admission's causal verdict". What is signed: `LC/lib/treehouse/invitation.ex` `bytes/2` (C) |
| G4 | T | `LC/test/treehouse/domain_test.exs`: "moderator and admin vocabulary transfers actual independent holders in one signed op"; "a transferred Thread moderator can archive while the previous holder cannot". `LC/test/lattice2/authority_test.exs`: "behavior 8: an authoritative op concurrent with an unseen transfer-away is quarantined deterministically" |
| C1 | C | `clients/lattice-client/src/carrier.ts` `verifyCarrierHello`, `signCarrierChallenge`, `connectCarrierWebSocket` |
| C2 | T | `clients/lattice-client/test/carrier_relay_sync.ts`: cases "tampered signature" and "tampered id" must reject the sync |
| C3 | C | `clients/lattice-shell-kit/src/sync/sync.ts` `syncRoute` (`pull_incomplete`) |
| C4 | C | `clients/lattice-shell-kit/src/routes.ts`; `route_alphabet.json` in `MOB/` and `clients/lattice-browser-starter/` |
| C5 | T | `clients/lattice-client/test/treehouse_enrollment.ts`: "a grantless joiner post quarantines no_capability" |
| C6 | C | `clients/lattice-client/src/quarantine.ts`: the `tombstone` branch judges the author only |
| M1 | C | `MOB/src/session/commands/remove_member.ts` `removeMember`; `MOB/src/session/commands/role_transfer.ts` `transferAdmin`, `changeModerator`. Tests exist in `MOB/test/core/people_commands.test.mts` but were not run |
| M3 | C | `MOB/src/ui/strings.ts` `safety`, `onboarding.startNotHere`. `confirmRemoveMember`; the removal code sends nothing to the relay admission |
| M4 | C | `MOB/src/native/custody.ts` `ExpoSecureStoreKeyStore`, `createIdentityFromSeedHex`; `MOB/src/native/keychain_custody.ts` `keychainCustody` |
| M5 | C | `MOB/src/native/sqlite_replica_store.ts`; `MOB/src/local/sqlite_local_store.ts`; `MOB/src/session/commands/export_space.ts`; `MOB/src/native/export_file.ts` |
| M6 | C | `MOB/src/demo/manifest.ts` `fetchDemoEndpoints` |
| M7 | C | `MOB/test/core/people_commands.test.mts`: "a removed key re-invited and admitted posts again, and can be removed again" |
| M8 | C | `MOB/src/composition.tsx`; `MOB/src/demo/identities.ts` `loadDemoIdentity` |
| B1 | C | `clients/lattice-browser-starter/src/App.vue` `connectAsRole`; `clients/lattice-browser-starter/src/lib/custody.ts` `PersistedDemoSnapshot` |
| F1 | C | `fly.toml` (repository root) `force_https`; `deploy/fly-demo/Caddyfile`. Settings: `DEMO_ADMISSION`, with no slots setting |
| F3 | T | `CS/test/demo_ecosystem_prepare_script_test.exs`: "no published seed is the root of any replica"; "the fixture has no founder seed and the root is in no export and no peer list". "a relay booted on a fresh fixture takes one honored op per instance from steward and neighbor and refuses the observer's relay"; "every seeded op is honored and each persona holds the designed ops and roles" |
| F5 | C | `scripts/demo_ecosystem_prepare.exs` (writes `identities/root.seed`) |
| D1 | D | [encryption_claim.md](research/encryption_claim.md) |
| D2 | D | [Fly demo runbook](../deploy/fly-demo/RUNBOOK.md) |

## Assumptions

None of these was checked for this document.

- Ed25519 and SHA-256 hold, and devices produce good random numbers.
- Fly terminates TLS correctly, isolates the machine and encrypts the volume. The live testbed was not contacted; statements
  about it come from the files in `deploy/fly-demo/` and the deploy record.
- iOS Keychain and Android Keystore behave as documented. No physical-device check was made.
- The relay's limits hold under load on Fly. The runbook says they have not been measured there.
- People compare keys in person or over a channel they trust when they invite someone.

## What this does not cover

- Content encryption, key rotation and key recovery. None exists today.
- The Township application, elections and ballots, the desktop shells, and the operator's catalog tools.
- Software supply chain, app-store distribution, repository access, and anything Fly itself does or logs.
- Large floods of traffic, pressure on people, and members who share what they can read.

[ledger]: ../plans/README.md
