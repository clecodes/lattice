# Formal model and claims ledger

This directory holds a Lean 4 model of parts of the Lattice core, machine-checked
theorems about that model, and a corpus that ties the model to the shipped code.

Run everything with `formal/check.sh` (needs [elan](https://github.com/leanprover/elan);
the Lean version is pinned in `lean/lean-toolchain`, and there are no library
dependencies beyond Lean's own).

## What "proved" means here

A Lean theorem is about the Lean model, not about the Elixir, TypeScript or Rust
that ships. Two things connect them:

- **One definition.** The `oracle` binary runs the same `encode?` function the
  theorems are stated about (`lean/LatticeFormal/Canonical/Encode.lean`). There
  is no separate fast implementation.
- **A shared corpus.** `vectors/canonical_v1.json` holds 466 terms with the bytes
  the BEAM encoder produced, or the fact that it refused. The oracle re-encodes
  every term and must agree. An ExUnit test
  (`apps/lattice_core/test/lattice2/formal_canonical_corpus_test.exs`) re-encodes
  the same file on BEAM, so the file cannot drift from either side.

Reduction has the same pair: the `reduce_oracle` binary runs the `reduce`
function the determinism theorem is about, against `vectors/reduce_v1.json`,
which `formal_reduce_corpus_test.exs` keeps equal to what `Lattice.Reduce`
computes.

The authority judge has the same pair again: `authority_oracle` runs the
`analyze` and `state` functions the theorems are about, against
`vectors/authority_v1.json`, which `formal_authority_corpus_test.exs` keeps equal
to what `Lattice.Authority` and `Lattice.state` compute.

Agreement on a corpus is evidence, not proof, that the model matches the code.

## Trusted base

- The Lean kernel, and Lean's three standard axioms (`propext`,
  `Classical.choice`, `Quot.sound`). `check.sh` fails if any audited theorem uses
  anything else, including `sorry`.
- The reading of each theorem statement below. The statements are short; read
  them in `lean/LatticeFormal/Canonical/Injective.lean`.
- The corpora as evidence that each model is the shipped code. The JSON readers
  in `lean/Oracle.lean`, `lean/ReduceOracle.lean` and `lean/AuthorityOracle.lean`
  are unverified; a reader bug
  would show as a mismatch.
- The Lean compiler, for the oracle binaries only.

## Claims

### Canonical encoding (`Lattice.Canonical`, ADR 0001)

Scope: nil, booleans, integers from 0 to 2^64 - 1, binaries, atoms, lists,
tuples, maps and MapSets. BEAM structs are outside the model: the encoder refuses
any map keyed by the atom `:__struct__` (other than a delegation), and the oracle
only checks that the corpus records that refusal.

| Theorem | Plain statement |
|---|---|
| `encode_inj` | If two terms produce the same signed bytes, they have the same canonical form. Canonical form differs from the term only in the order of map entries and set elements. |
| `encode_inj_ordered` | For terms with no map or set inside, the same bytes mean the same term. |
| `encode_map_perm`, `encode_set_perm` | Listing a map's entries or a set's elements in a different order gives the same bytes. |
| `canon_map_perm_entries`, `canon_set_perm_elements` | Canonical form of a map or set holds the same canonicalised entries, reordered. |
| `enc_inj` | The encoding is self-delimiting: an encoded term followed by any bytes can be read back in one way only. |
| `head_inj` | The length header determines its major type and argument. |

Assumptions written into the theorems: every integer and every length is below
2^64. The BEAM encoder rejects larger integers; a length that large cannot occur.

What this does not say:

- **Not "distinct ids".** Op and delegation ids are SHA-256 of these bytes.
  Distinct values give distinct bytes; distinct ids also need SHA-256 to be
  collision resistant, which is assumed and not modelled. Ed25519 is not modelled.
- **Authority payloads are not covered.** The embedded delegation struct
  (tag 60003), the `lattice-delegation-v2`/`v3` payload builders and the
  `sort_names` ordering of delegation ops and roles are outside the model, so an
  op whose body carries a delegation is outside these theorems.
- **"Same value up to order" is stated one level at a time.** The theorems show
  reordering never changes bytes and that canonical form only reorders. A single
  recursive "equal up to reordering at every depth" relation is not formalised.
- **An atom and a `Lattice.Canonical.Atom` token of the same name are one value**
  in the model, as the encoder intends. A map or set holding both is rejected by
  both the model and BEAM.
- **TypeScript and Rust encoders are not run against this corpus yet.** Their
  agreement with BEAM rests on the existing conformance vectors.

Open lead found while building this (not resolved here): a token named `nil`,
`true` or `false` encodes as a tagged atom, while the literals encode as `F6`,
`F5` and `F4`. The `Lattice.Canonical.Atom` moduledoc says a token encodes
exactly as the atom it names; these three names are the exception, and the
corpus test pins it. Decoders disagree about the wire term `["atom", "nil"]`:
`Lattice.Carrier.Wire` refuses it in op frames (not on the vocabulary), keeps it
as a token in observation mode, and turns it into literal `nil` in value mode, as
does `Township.Election.OfflineBundle`. Whether any path lets a peer build bytes
that one implementation accepts and another refuses has not been checked.

### Reduction (`Lattice.Reduce`)

`lean/LatticeFormal/Reduce/Model.lean` computes a replica's state from a list
of operations, a quarantine set and an optional frontier (`state_at`). It covers
last-writer-wins fields (including authority fields, which reduce the same way),
observed-remove sets and causal lists, with every mutation the reducer accepts.

| Theorem | Plain statement |
|---|---|
| `reduce_perm` | Listing the same operations in a different order gives the same state, for every quarantine set and every frontier. |
| `reduce_eq_of_same_ops` | Two replicas holding the same set of operations show the same state, when both are given the same quarantine set and the same frontier. |
| `ancestor_height_lt` | If the executable check `stable` passes for a list of operations, an operation's height is strictly greater than that of each causal ancestor. |
| `render_inj` | Writing an element id as the operation id plus a suffix for the effect index gives different strings for different elements, when operation ids share a length and the suffixes are non-empty and distinct per index. |
| `render_not_inj` | Without equal-length ids two different elements can get the same id string, so that condition is needed. |

Assumptions the theorems state:

- **Operation ids are distinct.** True in a log because it is a map keyed by id.
  That two different operations never share an id rests on SHA-256.
- **`stable` passes**, for `ancestor_height_lt` only: one more step of recursion
  changes no height. It is meant to hold exactly when there is no dependency
  cycle (`Lattice.Dag` raises on a cycle), but "no cycle implies stable" is not
  proved. The oracle refuses any case where the check fails.

Read with care:

- `ancestor_height_lt` is about heights. That a write therefore beats every
  write it saw follows because ordering tags start with the height, but that
  last step is not a Lean theorem.
- `render_inj` and `render_not_inj` are about the string form of element ids.
  The model itself uses structured ids. That BEAM's `#effect:` plus zero-padded
  index is a suffix scheme of the required kind is not proved; the corpus
  compares the rendered id of every list element.

How the model is tied to BEAM: `vectors/reduce_v1.json` holds 314 operation
sets (14 hand-written, 300 generated) with the state BEAM computed. Operations
are listed in shuffled order. The oracle must compute the same state, including
the id of every list element. `formal/mutants.sh` plants nineteen faults in the reduction model one at a time (for
example dropping the quarantine filter, or ignoring height when ordering edits).
The corpus catches sixteen; the other three cannot change any result the
reducer can reach, and the script says why.

What this does not say:

- **The model is not the BEAM algorithm.** BEAM folds mutations into CRDT
  structs in map order; the model computes each field from the set directly.
  Only the corpus connects them.
- **The quarantine set is an input here.** The next section computes it.
- **Effects are an input.** How a command's arguments become mutations
  (`Lattice.Replica.command_effects` and application code) is not covered.
- **Heights, ancestry and reachability are defined directly from
  dependencies**, not from `Lattice.Dag.topo_sort`. The canonical order is
  modelled in the next section, where the judge needs it.
- **Declared field defaults are not modelled.** BEAM shows a field's `default:`
  when a last-writer-wins or authority field has no honoured write
  (`Lattice.Reduce.materialize`); the model shows no value. The corpus replica
  declares no default, so the two agree there and the corpus cannot see the
  difference. Row 665 (a) in `plans/README.md`.
- **The model is not written to run on large logs.** Height, ancestry and the
  frontier slice follow every dependency path, so an operation reached by many
  paths is visited once per path. The corpus has at most 10 operations per case
  and 3 dependencies per operation. Row 665 (b).
- **Values are binaries.** Set elements are shown in Erlang term order; the
  model and corpus use binaries only, where that is bytewise order.
- **Fuel.** Height and ancestry recurse to a depth equal to the number of
  operations. For heights the oracle checks `stable` on each case and on its
  frontier slice. For ancestry and reachability there is no such check; only
  agreement with BEAM on the corpus covers them.
- The TypeScript and Rust reducers are not run on this corpus.

Two facts about the reducer that the modelling made explicit:

- A quarantined operation contributes no value, but it still raises the height
  of operations that depend on it, and so can change which later write wins. A
  hand-written case pins this.
- The register's "greater value wins on equal tags" clause should never fire in
  reduction: tags are `(height, id)` and each operation contributes at most one
  write per field. This is an argument from reading the code, not a theorem or
  a test.

### Quarantine (`Lattice.Authority`, `Lattice.Dag.topo_sort`)

`lean/LatticeFormal/Dag/Topo.lean` computes the canonical order: repeatedly
take the smallest-id operation none of whose dependencies is still waiting.
`lean/LatticeFormal/Authority/Model.lean` judges operations in that order and
gives each a verdict: honoured, or quarantined with a reason. `state` judges a
set of operations and reduces what was honoured, which is `Lattice.state`, and
`Lattice.state_at` when a frontier is given.

Scope: replicas of the legacy family. Genesis and root resolution, delegation
chains (signature flag, replica, parent, attenuation, expiry lease), revocation,
root beacons, role transfer, legacy succession, heartbeats, and the capability
and role-holder checks on commands and tombstones.

| Theorem | Plain statement |
|---|---|
| `topo_perm` | The canonical order is the same for any listing of the same operations. |
| `topo_deps_first` | In the canonical order no operation comes before one of its own dependencies. |
| `analyze_perm`, `analyze_eq_of_same_ops` | Two replicas holding the same operations give every operation the same verdict and reason, and agree on who holds each role and which beacons count. |
| `state_perm`, `state_eq_of_same_ops` | Two replicas holding the same operations show the same state, at every frontier, with the quarantine set computed by the judge rather than supplied. |

Assumption the theorems state: operation ids are distinct, as above.

Read with care:

- **These theorems are cheap, and say less than they may seem to.** The model
  judges a sorted list, so once sorting is shown not to depend on the input
  order, the rest follows in a few lines. They would hold just as well for a
  judge that quarantined everything. They say replicas agree; they do not say
  the verdicts are right. Nothing here proves that an operation without
  authority is always quarantined.
- **So the weight is on the corpus.** What makes the model the shipped judge is
  agreement on `vectors/authority_v1.json`, and what shows the corpus is
  sensitive is `formal/mutants.sh` (below).
- `topo_deps_first` covers dependencies inside the set. A dependency the
  replica does not hold counts as satisfied, as in `Lattice.Dag`.

How the model is tied to BEAM: `vectors/authority_v1.json` holds 246 operation
sets with what BEAM made of them: the canonical order, every quarantine reason,
the holder of each role, each role's history of acquisitions, the accepted
beacons, and the final state. Eight scenarios are each kept in two variants
whose ids sort in opposite orders (for example two transfers by the same
holder, where the one that sorts first wins). Ten more are hand-written, and
220 are seeded random walks in which several actors grant, transfer, succeed,
revoke, beacon and post with partial views of each other. The corpus test
requires each modelled reason to appear at least three times. `formal/mutants.sh` plants 74 faults in
the order and judge models one at a time (for example accepting a transfer
from someone who is not the holder, or comparing a beacon against beacons it
never saw). The corpus catches 72. The other two cannot change a verdict, and
the script says why: two copies of a delegation that both verify are the same
delegation, and a valid child's lease never outlives its parent's.

One behaviour the fault-planting brought out, pinned by a corpus case: a holder
who transfers a role away and later gets it back can have an older transfer of
its own honoured, one it wrote before seeing either of those. The judge checks
that the author held the role as far as the operation could see, and holds it
when the operation is reached in canonical order; it does not require the
operation to have seen the latest change of holder. Whether that is intended
has not been decided here.

What this does not say:

- **The model is not the BEAM algorithm.** BEAM threads maps and structs
  through `Enum.reduce`; the model uses association lists and its own
  bookkeeping. Only the corpus connects them.
- **Facts taken as given.** For each delegation: that its signature and id
  verify, that it names this replica, and that its audience matches the
  replica's root commitment. For each command: its name, whether it is well
  formed, the roles its effects need, and the effects themselves. BEAM computes
  these and the corpus records them; the model does not check them. Operation
  signatures are checked at delivery, before the judge, and are not modelled.
- **Legacy family only.** Bounded continuation, the unsupported-profile
  verdict, witnessed beacons, witnessed recovery and every certificate are
  outside the model. The corpus test fails if a case produces a reason from
  those paths.
- **Application callbacks at their defaults.** `command_op_status` and
  `command_conflicts` are not modelled.
- **Ids are renamed.** The corpus replaces operation ids by their rank in byte
  order (`op000`, `op001`, ...), delegation ids by `d0`, `d1`, ... and keys by
  actor names. Order among operation ids is kept, which is all the judge uses.
- **Declared field defaults are not modelled** here either, and the judge
  model is not written for large logs: the corpus has at most 30 operations per
  case. Row 665 in `plans/README.md`.
- **Fuel.** Walking a delegation chain to its root stops after as many steps as
  there are delegations. `delegation_cycle` is modelled but never appears in
  the corpus: a delegation id is a hash over its parent id, so the generator
  cannot build a cycle.
- **A dependency cycle** makes `Lattice.Dag` raise; the model stops emitting
  instead. No theorem or corpus case covers that input.
- The TypeScript and Rust evaluators are not run on this corpus.

### CRDT merge laws (`Lattice.Crdt.Lww`, `OrSet`, `CausalList`)

`lean/LatticeFormal/Crdt/Laws.lean`. This is a mathematical model: Elixir maps
are functions and MapSets are predicates. It is not executable and is not run
against the code.

| Theorem | Plain statement |
|---|---|
| `Lww.merge_idem`, `merge_comm`, `merge_assoc` | The register's three-clause merge is "keep the greater write by tag, then by value", and is idempotent, commutative and associative for any total order on tags and values. |
| `OrSet.merge_idem`, `merge_comm`, `merge_assoc` | The set merge is idempotent, commutative and associative. |
| `OrSet.add_wins` | An add survives a merge with a remove that did not observe its tag. |
| `CausalList.merge_idem`, `merge_assoc` | Idempotent and associative with no conditions. |
| `CausalList.merge_comm` | Commutative when the two lists agree wherever they hold the same id. |
| `CausalList.merge_not_comm` | Without that condition the merge is not commutative: the right-hand element wins. |

What this does not say:

- **Nothing about reduction.** `Lattice.Reduce` builds state with `put`, `add`,
  `remove`, `insert`, `delete` and `edit`, and does not call `OrSet.merge` or
  `CausalList.merge`. Order-independence of reduction is the separate
  `reduce_perm` theorem above.
- **`CausalList` commutativity is conditional.** The condition holds in the
  shipped code only because element ids are content hashes of the inserting op.
- **`CausalList.entries` (the sorted read) is not modelled.**

## Not covered at all

Authority soundness (that an operation without authority is always
quarantined), the continuation, witness and recovery profiles, delivery and
signature checks, the carrier and relay, persistence, signatures and hashing,
the TypeScript and Rust evaluators, and everything in the M4 election work.
`docs/authority_invariants.md` remains accurate: the authority invariant is
validated by tests, not by mechanised proof.

## Updating

- Change to `Lattice.Canonical`: regenerate the corpus with
  `LATTICE_FORMAL_REGEN=1 mix test test/lattice2/formal_canonical_corpus_test.exs`
  from `apps/lattice_core`, review the diff, and update the model until
  `formal/check.sh` passes.
- Change to `Lattice.Reduce`, `Lattice.Dag` or the CRDT modules: the same with
  `test/lattice2/formal_reduce_corpus_test.exs` and `vectors/reduce_v1.json`.
- Change to `Lattice.Authority`, or to `Lattice.Dag.topo_sort`: the same with
  `test/lattice2/formal_authority_corpus_test.exs` and
  `vectors/authority_v1.json`. Then run `formal/mutants.sh` (about an hour).
- New audited theorem: add a `#print axioms` line to
  `lean/LatticeFormal/Audit.lean` and raise `EXPECTED_THEOREMS` in `check.sh`.
