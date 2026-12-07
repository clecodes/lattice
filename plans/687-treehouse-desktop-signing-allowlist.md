# Plan 687: The Treehouse desktop identity key signs only recognized Lattice payloads

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- clients/treehouse-tauri-shell/src-tauri/src clients/treehouse-tauri-shell/src/native_adapter.ts`
> If anything changed, compare the excerpts below with the live files; a mismatch is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: MED (a missed payload type breaks a real flow)
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The Treehouse Tauri app keeps the participant's Ed25519 seed in native code so the webview can never
read it. But the native command `treehouse_sign_carrier` signs any bytes the webview hands it. A
script running in the webview (a dependency compromise or an injection bug) can therefore obtain a
valid signature under the identity key over a payload of its choosing, for example a capability
delegation. For a founder that key is also the Space root. The older Township shell closed the same
hole with a prefix allowlist (ledger row 165, done for Township only). This plan gives Treehouse a
stricter version of that guard: the key signs only payloads that start with a known domain tag, and
an op or delegation payload must also name a replica this install holds and this key as its signer.

What this does and does not close: it stops signatures over arbitrary bytes, over other protocols'
payloads, and over ops or delegations for a replica the install does not hold. It does **not** stop
a compromised webview from signing a well-formed op or delegation inside the install's own Space,
because the legitimate flows author exactly those payloads in the webview. Closing that needs
per-flow native commands that build the payload natively (ledger row 714, a design row). Do not
describe this plan's result as removing the signing oracle.

## Current state

- `clients/treehouse-tauri-shell/src-tauri/src/preview.rs:953-970`, the whole check today:

```rust
pub fn sign(&self, bytes: &str) -> Result<String, String> {
    ...
    if bytes.len() > 85_336 { return Err("signing_limit".into()); }
    let bytes = BASE64.decode(bytes).map_err(|_| "invalid_signing_bytes".to_string())?;
    if bytes.is_empty() || bytes.len() > 64_000 { return Err("signing_limit".into()); }
    let (_, r) = self.captured()?;
    let key = self.loaded_key()?.ok_or("identity_unavailable")?;
    if r.public_key.as_deref() != Some(BASE64.encode(key.verifying_key().as_bytes()).as_str()) {
        return Err("identity_mismatch".into());
    }
    Ok(BASE64.encode(key.sign(&bytes).to_bytes()))
}
```

- The same file already restricts the per-Thread key: `sign_thread` (`preview.rs:904`) calls
  `thread_signing_prefix(&bytes, &replica, key)` (`preview.rs:1290`), which builds the canonical
  prefix (domain tag, replica, signer) and requires the payload to start with it.
- The Township shell's guard, the pattern to port
  (`clients/township-tauri-shell/src-tauri/src/lib.rs:94-99` and `:866-871`):

```rust
const TOWNSHIP_CARRIER_SIGNING_PREFIXES: [&[u8]; 4] = [
    b"\x89\x52carrier-session-v2",
    b"\x87\x4dlattice-op-v2",
    b"\x88\x55lattice-delegation-v2",
    b"\x89\x55lattice-delegation-v3",
];
fn recognized_carrier_signing_payload(bytes: &[u8]) -> bool { ...any(|prefix| bytes.starts_with(prefix)) }
```

  Each prefix is a canonical-CBOR array header byte, a byte-string header byte, then the ASCII tag.
- The webview calls the command from `clients/treehouse-tauri-shell/src/native_adapter.ts:17-23`.
  Two TypeScript call sites pass bytes to it: `src/treehouse_host.ts:118` and
  `src/treehouse_workflow.ts:284` (`sign: (bytes) => this.native.sign(bytes)`).
- Treehouse signs more payload kinds than Township. Domain tags found in
  `clients/lattice-client/src` include `lattice-op-v2`, `lattice-delegation-v2`,
  `lattice-delegation-v3`, `carrier-session-v2`, `treehouse-invitation-acceptance-v1`,
  `treehouse-member-key-claim-v1`, `treehouse-member-key-possession-v1`,
  `treehouse-member-key-return-v1`, `treehouse-member-key-vouch-v1`,
  `treehouse-offline-invitation-v1`, `treehouse-initial-provisioning-v1`,
  `lattice-continuation-witness-v1`, `lattice-custody-consent-v1` and others. Not all of them are
  signed by the identity key through this command. Step 1 finds out which are.
- Existing native tests that call `sign`: `src-tauri/tests/native_commands.rs:69`
  (`second.sign("YWJj")` expects an error for another reason) and
  `src-tauri/tests/thread_custody.rs:324` (`store.sign("YQ==").is_ok()`, which signs the single byte
  `a` and will need to change) and `:343`
  (`real_typescript_authoring_uses_native_op_and_v2_v3_delegation_signatures`).
- Error values are fixed lowercase labels returned as `Err(String)`, for example `"signing_limit"`.
  Match that.

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Node 22 on PATH | `export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"` | `node --version` is v22 |
| Install | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-tauri-shell ci` | exit 0 |
| Native tests | `(cd clients/treehouse-tauri-shell/src-tauri && cargo test --locked)` | all pass |
| Dev-trace variant | `(cd clients/treehouse-tauri-shell/src-tauri && cargo test --locked --features treehouse-dev-trace)` | all pass |
| TS suite | `npm --prefix clients/treehouse-tauri-shell test` | exit 0 |

Native builds are slow on this machine (tens of minutes cold). Run them once per step, not per edit.

## Scope

**In scope**: `clients/treehouse-tauri-shell/src-tauri/src/preview.rs`;
`clients/treehouse-tauri-shell/src-tauri/tests/native_commands.rs`, `thread_custody.rs` and `dev_trace_seam.rs`;
`clients/treehouse-tauri-shell/test/workflow.ts` only if its in-memory fake needs the same rule (step 4).

**Out of scope**: `clients/township-tauri-shell` (frozen product), `catalog_eval/` and
`catalog_store.rs` (parked track), the witness modules, `capabilities/*.json`, and any change to
what TypeScript signs.

## Git workflow

- Branch `claude/687-treehouse-signing-allowlist` from `origin/main`. Commit style: `fix(treehouse): ...`.
- Do not push or open a PR unless told. This is `src-tauri/src` custody code, so the repo's working
  policy requires a second independent review; say so in your report.

## Steps

### Step 1: Inventory what the identity key signs through this command

Trace every caller of the `sign` function supplied at `treehouse_host.ts:118` and
`treehouse_workflow.ts:284` into `clients/lattice-client/src` and `clients/lattice-shell-kit/src`.
For each call path, record the domain tag of the bytes signed and the first bytes of the canonical
encoding (array header, string header, tag). Write the list into your report as a table: tag, the
function that builds the bytes, the flow it belongs to.

**Verify**: every call path ends at a payload whose encoding begins with a fixed domain tag. If one
does not, that is a STOP condition.

### Step 2: Add the allowlist

Add a `const TREEHOUSE_IDENTITY_SIGNING_PREFIXES: [&[u8]; N]` near `thread_signing_prefix` holding
exactly the prefixes from step 1, and a function `recognized_identity_signing_payload(bytes) -> bool`.
In `sign`, after the size checks and before loading the key, return
`Err("unrecognized_signing_payload".into())` when it is false.

Then bind the op and delegation tags. Their canonical layout is array header, tag, replica, signer
(see `thread_signing_prefix`, `preview.rs:1290-1315`, which already checks all three for the
per-Thread key). For a payload whose tag is `lattice-op-v2`, `lattice-delegation-v2` or
`lattice-delegation-v3`, require that the signer field equals the identity public key, and that the
replica field is one the native store already knows for this install (the captured record's Space
replica and any Thread or other replica ids the store persists; list where each comes from in your
report). Reuse the `binary` encoder from `thread_signing_prefix` by lifting it to a module-level
function; do not write a second copy. Return `Err("unrecognized_signing_payload".into())` on a
mismatch. Space or Thread creation signs its first frames with the identity key before the profile
is committed, so the stored record then holds a creation intent instead of a profile (`Intent`
`{kind, name, nonce, setup}`, `preview.rs:72`; `initialize` accepts a `space` or `join` intent,
`preview.rs:765-775`; `initialize_thread` and `sign_thread` treat a `thread` intent with `setup` as
pending, `preview.rs:815` and `926`). The replica for that flow is derived from the intent, not
stored: `replica:treehouse:space:<intent nonce>...` or `replica:treehouse:thread:<intent nonce>...`
(`preview.rs:288-292`, `823`, `923`). So add the pending replica derived from the persisted creation
intent to the allowed set (match the `replica:treehouse:<kind>:<intent nonce>` prefix and the existing
`replica_tail` grammar, `preview.rs:163-173`); keep the replica check for every op and delegation
payload. Do not skip the replica check for any tag.

Bind the root part too, where native code can compute it. The grammar check alone accepts any
well-formed root after the right nonce. For a Thread, the root is the SHA-256 of the bound Thread
key, which the store already computes (`preview.rs:818-824`): require that exact replica. That is
the bounded Thread. A legacy Thread, created without `setup`, is signed by the identity key
(`clients/treehouse-tauri-shell/src/treehouse_workflow.ts:546-550`, the `else` branch), so its
root derives from the identity public key, not a Thread key: read that branch, compute the root
the same way natively, and require it. Test both kinds against a different root with the same
nonce. For a
Space, read how the root after `#root:` is derived (search the shell's `SPACE_REPLICA` builder in
`clients/treehouse-tauri-shell/src` and its native counterpart). If it is a function of something
the native store holds (a key or a persisted value), require the exact replica and add a test that
the same nonce with a different root is refused. If the root is a commitment only the webview can
compute before the profile exists (for example a hash of the first frame), bind the nonce and the
grammar only for that pending case, say so in your report, and add the same-nonce, different-root
case to the test as a documented acceptance, so the gap is visible and not silent.

**Verify**: `cargo test --locked` compiles; failures at this point should be only tests that sign
arbitrary bytes.

### Step 3: Tests

In `thread_custody.rs`, change the `store.sign("YQ==")` assertion to sign a minimal payload carrying
an allowed prefix, and add a test `identity_key_refuses_unrecognized_payloads` asserting that
`sign` returns `Err("unrecognized_signing_payload")` for: one arbitrary byte, 32 zero bytes, a
payload whose tag is one character off an allowed tag, an op payload naming another replica, and a
delegation payload whose signer field is a different key. Add one positive case per allowed prefix.
`real_typescript_authoring_uses_native_op_and_v2_v3_delegation_signatures` must pass unchanged.

The guard runs before the key is loaded, so existing tests that sign untagged bytes now fail with
`unrecognized_signing_payload` before reaching their intended error. Give each an allowed payload
(an allowed non-op prefix followed by one extra byte, so no replica binding applies) and keep its
assertion: `native_commands.rs:69` (`second.sign("YWJj")`), `dev_trace_seam.rs:111` (signs `treehouse`
and verifies the signature over the same bytes, so verify over the new payload), `:160`
(`identity_mismatch`), `:171` (`identity_unavailable`) and `:189` (`payload-text`).

**Verify**: both cargo commands pass.

### Step 4: Run the TypeScript suite

**Verify**: `npm --prefix clients/treehouse-tauri-shell test` exits 0. If a TS flow now fails because
it signs a tag missed in step 1, add that tag and repeat steps 2 and 3.

## Done criteria

- [ ] `grep -n 'unrecognized_signing_payload' clients/treehouse-tauri-shell/src-tauri/src/preview.rs` has a match inside `sign`
- [ ] `cargo test --locked` and `cargo test --locked --features treehouse-dev-trace` pass, including the new refusal test
- [ ] `npm --prefix clients/treehouse-tauri-shell test` exits 0
- [ ] The report lists every allowed tag with the flow that needs it
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- A legitimate flow signs for a replica that is neither stored nor derivable from a persisted creation intent.
- A payload signed through this command has no fixed domain-tag prefix.
- The list in step 1 exceeds about ten tags; report it for a design decision (per-flow commands may be better than one wide allowlist).
- A hosted packaged macOS job fails after this change with an identity or signing error.

## Maintenance notes

- Not bound by this plan: a `carrier-session-v2` payload is checked by tag only. Its transcript carries a caller-chosen local realm and replica, so a compromised webview can still get a session-authentication signature for a replica this install does not hold. Binding it to persisted routes belongs with per-flow native signing (ledger row 714). Do not describe session signing as bound.

- Any new signed payload type must add its prefix here in the same PR, or the flow fails closed with `unrecognized_signing_payload`.
- A reviewer should check that no allowed tag is a prefix of an unintended tag.
- Not a defence against a webview that first calls `treehouse_commit`: the replica check trusts the persisted record, and native `parse/1` checks grammar, frame keys and dependency closure but not frame hashes or signatures, and `commit_inner/3` accepts a new profile outside a creation intent. A compromised webview can therefore add a well-formed profile and make its Thread replica known. This plan narrows what an uncompromised record allows; it does not authenticate the record (row 714). Do not describe the replica binding as holding against a compromised webview.
- Deferred (row 714): the signer and replica binding does not stop a webview signing a well-formed op or delegation inside the install's own Space; only per-flow native commands that build the payload natively do.
- The `judge-spike` variant (plan 698) shares this command surface; removing it shrinks the exposure further.
