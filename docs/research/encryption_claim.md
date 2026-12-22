# Does encryption leave the DAG, reduction and quarantine unchanged?

Date: 2026-12-22. Base: `66a89476`. Research only; no production code changed.
Claim under test, from [path_to_real.md section 3](../path_to_real.md#3-where-keyhivebeelay-interop-slots-in): wrap `Op.body` and delegation payloads in
encryption under group keys, and "the DAG, reduction, and quarantine logic are unchanged".

Labels: **[run N]** is test N in the [prototype](prototypes/encryption_claim/encryption_claim.exs); **[code]** was read, not run;
**[cited N]** is an outside source; **[reasoned]** is my inference, not tested.

## Verdict

**The claim is false as written.** It holds for the DAG and sync. It fails for verdicts and state when
a missing key hides a fact the judge uses.

- **Bodies sealed whole, authority ops clear:** everyone still agrees on root, role holders, policies and
  revocations. Command verdicts can split, even on an op both parties can read. Smallest case found: 3 ops.
- **Delegations and capability changes sealed too:** a party missing an old key gets the wrong authority. It
  can lose the root entirely, or honor a removed author's post with no warning. This is the worse failure.

**The reviewer's objection is right, with one limit.** Given all the old keys, a joiner reaches the same verdicts and state
as a full member after opening the ops [run 10]. That is agreement, not equal verification: opened ops no longer pass the
signature check, so signatures must be checked on the sealed form first [run 01, 17].

**Recommendation:** seal a command field only if no reducer, command rule or other protocol code uses its value for
identity, equality, ordering or lookup. In Treehouse today that means **post text and edit text**. The Space name qualifies
with a condition, and thread titles do not ([field table](#which-treehouse-fields-pass)). For the fields that pass, the
judge runs unmodified, and replicas holding the same signed ciphertext history reach the same verdicts and stored state,
with or without keys. On the linear histories tested, verdicts also match a plaintext control, and so does the display for a
reader with every key; others see placeholders [run 12, 13]. With concurrent posts or edits, order and winners follow op ids,
which hash the body (`op.ex:62-72`, `reduce.ex:184-197`), so an encrypted history can order them differently from a plaintext one [code].

## What was run

From `apps/lattice_core`:

```sh
MIX_ENV=test ELIXIR_ERL_OPTIONS="+S 2:2" \
  PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH" \
  ~/.asdf/shims/mix run --no-start ../../docs/research/prototypes/encryption_claim/encryption_claim.exs
```

Output: `21 tests, 0 failures`. Two built-in mutants show the tests can fail; set `ENCRYPTION_CLAIM_MUTANT` first.
With `no_seal` (nothing sealed) 16 fail: 01-13, 16, 17, 20. With `all_keys` (everyone opens everything) 10 fail: 03-05, 07-13.

The prototype builds causally linear histories with the real `Lattice.Sim`, `Op`, `Log`, `Sync`, `Authority` and `Reduce`.
A sealed value is a labelled, padded binary, **not** cryptography; "having a key" means its name is on a list. A party opens
what it can read, keeping the sealed ops' ids, and the real judge runs over the result.

## 1. What each party can verify and judge

| Party | Bodies sealed whole, authority clear | Authority ops sealed as well |
|---|---|---|
| Current member, all keys | Same verdicts and state as plaintext [run 02], with one exception (below) | Same [run 02], same exception |
| Later joiner, no old keys | Root, holders, policies, revokes [run 04]. Not commands that depend on sealed ones [run 05] | No root if genesis is sealed [run 07]; may honor revoked authors [run 08] |
| Later joiner, given old keys | As current member [reasoned from run 10] | As current member [run 10] |
| Removed member, old keys only | Sees their own removal [run 11] | Does not see it, and still honors their own later posts [run 11] |
| Relay, no keys | Hash, signature, deps, size, admission [run 01, code] | The same, except demo slot claims (below) |
| Replica missing some keys | As joiner, for the ops it cannot read | As joiner |

**The relay.** Its write path decodes the frame, checks admission and size, then calls `Sync.deliver`
(`apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex:454-511`, frame limit `web_socket.ex:15`) [code].
It does not judge authority there, so sealing takes nothing from it [run 01]. Three limits:

- Demo slot claims need a readable `{:genesis, _, _}` body (`demo_slots.ex:325`) [code].
- Operator tools run the judge on relay logs, for example `operator/release_catalog.ex:284` and `operator/staging.ex:464` [code].
- The signature must cover the **ciphertext**. If it covers the plaintext, any party without the key rejects the op
  as `:bad_signature` [run 01].

**Even with every key, the code is not untouched.** The judge matches on readable bodies. Given raw sealed ops it finds
no root and honors no command [run 03]. A step that opens ops must run first, and opened ops no longer pass
`Op.valid?`. `Authority.continuation_profile` re-checks signatures (`authority.ex:252-262`), so it refuses an opened log
with `:invalid_verified_history` [run 17]. `Treehouse.Space` calls it while judging `catalog_bootstrap_v1`
(`space.ex:641-653`) [code], so that command would be refused even with every key. The TypeScript judge needs the same step [reasoned].

## 2. Do replicas with different keys converge?

They converge on the op set, DAG order, heights and frontier [run 01], but not on verdicts and state.
**Smallest counterexample found, bodies sealed** [run 05], on `Treehouse.Thread`:
(1) genesis, clear; (2) `archive_thread`, sealed under old key k1; (3) `post "hello"`, sealed under new key k2.

| | Verdict on op 3 | Posts shown |
|---|---|---|
| Member with k1 and k2 | `application_archived_thread` | none |
| Joiner with k2 | honored | `hello` |

Both can read op 3. The rule that splits them looks for an earlier archive (`treehouse/thread.ex:133-143`).

**The visible metadata does not settle it** [run 06]. Replace the hidden archive with a hidden chat message. Author, kind, cap,
deps and size are the same, but the correct verdict on op 3 is now the opposite. The test compares only those fields, and the
mock envelope hides nothing cryptographically. With real encryption the ciphertext should not help either, so no rule could
decide from the joiner's view alone [reasoned].

**Smallest counterexample found, delegations sealed** [run 07]: a genesis under k1, then a root post under k2. The member
honors the post. The joiner says `no_capability` and also ignores the root's tombstone.

**The unsafe direction** [run 08]: genesis and grant readable, revoke sealed under a key the joiner lacks, then a readable
post by the revoked author. The member refuses it and the joiner shows it. The hidden revoke is not
quarantined or reported. A sealed heartbeat in its place has the same compared fields and needs the opposite verdict.
**Authoritative state** splits too: with a sealed transfer, the two replicas name different moderators and disagree
on `locked?` [run 09].

### Attempts to refute the objection

- **Clear authority ops.** This worked for authority: with no keys at all, root, holders, holder epochs, policies and
  authority-op reasons match the full member's. The history includes a succession policy and two refused authority ops [run 04].
- **Give the joiner old keys.** Verdicts, holders and state then agree [run 10], with the signature caveat above.
- **Treat a missing key as delay.** Keyhive describes it this way: "Encryption behaves like latency here" [cited 1]. It is
  sound only if everything after an unreadable op is held back. Lattice does hold back ops with missing deps
  (`log.ex:223-226`), but a sealed op counts as present, so its descendants are judged [code, run 05]. If
  the old key is never sent, the delay is permanent [reasoned].

## 3. Checks that read plaintext

All are in `apps/lattice_core/lib/lattice/authority.ex` unless noted [code].

| Check | Reads | Lines |
|---|---|---|
| Root, delegations, policies, revokes, beacons, roles | `:authority` body, deps | 879-943, 994-1009, 1235-1281, 1312-1392, 1501-1526 |
| Tombstones | kind, author and root only; **the body can be opaque** [run 04] | 376-387, 1251-1256 |
| Command exists; role needed | command name, arg count, fields its effects touch | 1817-1871 |
| Effects are well formed | **all args**; commands run on them | 1830, `replica.ex:201-228` |
| `cap_ok` | `op.cap`, author, command name, delegation chain, revokes, beacons, ancestry | 1877-1933 |
| `authority_ok` (holder, stale holder) | author, ancestry, transfers | 2026-2084 |
| Thread edits, tombstones, archive | earlier command names, target ids, authors, verdicts | `treehouse/thread.ex:52-143` |
| Space invitations, admissions | recipient, thread list, signature, earlier bodies | `treehouse/space.ex:682-760` |
| Space concurrent conflicts | certificates and removals across the whole log | `treehouse/member_continuity.ex:318-381` |
| Custody consent | args, signature, ancestry | `authority/consent.ex:51-69` |

**The live path also reads delegations from the log** (`live.ex:41-53`), so sealing them affects it too [code].

### Which Treehouse fields pass

These are all the free-text fields in `Treehouse.Thread` and `Treehouse.Space`. I also searched the relay tools and
TypeScript clients for code that compares them.

| Field | How its value is used | Seal? |
|---|---|---|
| Thread `post` text | Stored in a list keyed by op id; checked only for valid UTF-8 [run 12] | **Yes** |
| Thread `author_edit` text | Newest edit wins by height and op id, not by value [run 12] | **Yes** |
| Space `create_space` name | Judge and reducer never compare it [run 13]. A creation retry compares the op id, which depends on it (`space.ex:514-524`), so a fresh seal is refused as `different_initialization` [run 21] | Only if the ciphertext is saved and reused |
| Thread `create_thread` title | Judge and reducer never compare it [run 12]. An operator check requires it to equal the Space's title (`reference_mode.ex:87-104`) [code] | Not yet |
| Space `create_thread` title | **Part of a set element's identity** (`space.ex:67-72`). The same thread added twice is one entry in plaintext and two when sealed, though verdicts agree [run 20] | **No** |

Every other argument is an id, key, level, signature, reference list or record that rules compare or verify
(`space.ex:67-110,641-760`, `thread.ex:27-32`), so it stays clear [code].

## 4. What stays visible, and what new records are needed

**Visible under any option that keeps the current op fields** (`op.ex:32-47`) [code]: replica id, author key, deps,
kind, cap, signature, op size, op count, and arrival timing at the relay.

**Sealing delegations hides less than it seems.** `op.cap` is a plain hash of the delegation's contents, with no random
part (`authority/delegation.ex:62-94`). An observer with no key, but knowing the public keys and command names,
recovered who was granted what by guessing [run 16]. Fixing this needs a random value in each delegation, which changes the
delegation format [reasoned].

**Field sealing also shows** command names, target ids, thread references and titles, invitation recipients and all membership.

**New signed records needed** [reasoned]; none exist today: each member's encryption public key, bound to their signing key; an
epoch record (key id, key commitment, authority frontier, intended readers); the key wrapped to each reader, or BeeKEM tree
operations; an optional handover of old keys to a joiner; and a key id on each sealed field.

**These records need new rules in the judge.** An unknown authority body from someone with no grant is not
quarantined today, and `Op.authored` refuses its name as off the wire vocabulary [run 18].

**Rotation cannot simply follow capability ops**, as `path_to_real.md` used to suggest:

- A grant op made by an already-revoked member is not itself quarantined; only commands citing it are refused [run 19]. The
  reader list must come from the full chain's standing, not from single op verdicts.
- Nothing in a delegation says "may read". It has `ops`, `roles` and `live` (`delegation.ex:11-15`) [code]. Reading needs a definition.
- In Treehouse, `admit_member` and `remove_member` are commands, not capability changes (`space.ex:88-98`) [code]. A
  rotation driven only by grants and revokes would miss them.
- A concurrent op can later overturn a verdict, after a key was already sent. A key cannot be taken back [reasoned].

## 5. What comparable systems do

- **Keyhive (pre-alpha, unaudited) keeps membership visible.** "Relays must see membership to evaluate capabilities" [cited 2]. This
  conflicts with our old wording about wrapping delegation payloads.
- **Keyhive gives readers all history.** "A current reader can decrypt all history ... Op-based CRDTs cannot
  materialise with gaps" [cited 2]. Each block carries its direct ancestors' keys, at a cost: "Forward secrecy: no" [cited 1].
- **BeeKEM** needs only causal order. Alone it gives forward secrecy; "Keyhive as a whole does not" [cited 3].
- **Beelay** syncs the membership graph first, with commit hashes outside the encryption [cited 4]. Its successor is Subduction [cited 5].
- **MLS** denies joiners earlier messages, which "are protected with keys that are not accessible to the client", and warns that
  inconsistent policies over encrypted group operations can split clients' state [cited 6]. It assumes linear epochs [cited 7].

## 6. Options

| Option | Same verdicts for everyone? | Cost |
|---|---|---|
| A. Seal bodies and delegations, no old keys | No [run 07-09] | Unsafe. Reject |
| B. Seal bodies whole, authority clear, no old keys | Authority yes, commands no [run 04, 05] | Readable ops can still split |
| C. A or B, plus all old keys to joiners | Yes, after opening [run 10] and after fixing the signature re-check [run 17] | No forward secrecy; one lost key breaks judging; an opening step in both judges |
| D. **Seal only fields that pass the rule** | Yes, keys or not [run 12, 13] | Command names, targets, titles and membership stay visible |
| E. Signed checkpoint for joiners | Only if they trust the signer | Below |

**Option E in detail.** [ADR 0006](../adr/0006-compaction.md) says a snapshot-only joiner "must **trust** the snapshot", and
that production needs a snapshot-aware judge mode and an unsettled trust anchor [code]. It
would also have to carry facts such as "archived" and "who wrote post X", and it replaces verification with trust [reasoned].

### Recommendation: D, with old text keys optional

- **It keeps the property the project depends on.** Key possession cannot change the judge's input, so it cannot change a
  verdict or the reduced state. In the prototype, the log needs no opening and passes today's wire check [run 12].
- **It separates two choices.** Whether joiners read old messages becomes a product decision. Withholding old keys
  hides old text but breaks no verdicts.
- **It fails softly.** A lost key means unreadable messages, not a different moderator.

Its limits:

- A value used as identity breaks under randomized sealing. Besides Space thread titles [run 20], a name added by `join` in the
  demo thread is not removed by `leave`, because the two seals differ [run 14].
- A member can post text nobody can open. The judge honors it, identically everywhere, and the app must show "cannot be
  opened" [run 15].
- Each new command, reducer or tool must be checked against the rule before a field is sealed [reasoned].
- The real scheme must commit each ciphertext to one key, or two members could open different text. It should also bind
  the ciphertext to its replica and author, so it cannot be copied into another post [reasoned].

## 7. Not tested

- Any real encryption, key agreement, key wrapping or rotation, or its cost.
- The TypeScript client, the browser, the real relay process and its size limits with sealed payloads.
- Concurrent histories with sealed ops. Option D does not depend on this, since every party judges the same bytes. The
  all-keys results (runs 02 and 10) were shown only on linear histories.
- Leases, beacons, witnessed succession, member continuity and catalog replacement under sealing.
- Fields in other replicas, such as Township; signed checkpoints; whether each "smallest found" case is the true minimum.

## 8. Corrected wording for path_to_real.md

The Keyhive bullet in section 3 now reads as follows, applied with this note:

> * **Keyhive (confidentiality).** Encrypt selected fields inside commands under group keys, and sign the ciphertext. A field
>   qualifies only if no reducer, command rule or other protocol code uses its value for identity, equality, ordering or lookup.
>   In Treehouse today that is post and edit text; thread titles do not qualify. For such fields the existing DAG, sync,
>   reduction and quarantine logic stays unchanged, and replicas judging the same signed ciphertext history reach the same
>   verdicts whichever keys they hold (shown with mock sealing and the Elixir judge only; the wire needs valid UTF-8 text).
>   This hides content, not metadata: the relay still sees who acts, when, and on what.
>   Encrypting whole command bodies or delegation payloads is **not** a transparent layer. The existing judge reads them, so a
>   replica missing an old key can reach different verdicts and state, and can honor a revoked author. In the prototype,
>   handing over the old keys restored agreement; other designs, such as a signed checkpoint, were not tested.
>   Key rotation needs new signed records and judge rules, a definition of who may read, and, for Treehouse, the Space
>   membership commands as well as grant/transfer/revoke. Evidence: `docs/research/encryption_claim.md`.

[threat_model_v2.md](../threat_model_v2.md#what-keyhive-style-e2ee-would-add) repeated the claim and has the same correction.

## Sources

1. Keyhive, [Causal Encryption](https://github.com/inkandswitch/keyhive/blob/527c0fedb70363c1dc9697afbfe9b3d21ec0e782/design/causal_encryption.md)
2. Keyhive, [Threat Model](https://github.com/inkandswitch/keyhive/blob/527c0fedb70363c1dc9697afbfe9b3d21ec0e782/design/threat_model.md), sections T8, Non-Goals and the opening warning
3. Ink & Switch, [Group Key Agreement with BeeKEM](https://www.inkandswitch.com/keyhive/notebook/02/)
4. Ink & Switch, [Syncing Keyhive](https://www.inkandswitch.com/keyhive/notebook/05/)
5. Keyhive, [README](https://github.com/inkandswitch/keyhive/blob/527c0fedb70363c1dc9697afbfe9b3d21ec0e782/README.md)
6. [RFC 9750](https://www.rfc-editor.org/rfc/rfc9750.txt), MLS Architecture, text lines 864-869 (joiners) and 943-949 (policies)
7. [RFC 9420](https://www.rfc-editor.org/rfc/rfc9420.txt), MLS Protocol, lines 445-446 and 800
