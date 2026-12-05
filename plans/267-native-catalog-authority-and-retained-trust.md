# Plan 267: native catalog authority and retained trust

## Status and dependency

**Read first (updated 2026-11-29, D-981, D-989, plan index row 610).** The source stack this plan was built against
(PRs #184 to #188 and #219, plans 280 to 284) and the native stack (PR #189 and the later native commits, with the
private retained resolver) merged into `codex/*` stack branches and were re-landed on `main` by row 610. Resume this
plan from `main`. Plan index row 614 gates wiring the resolver to any command. Row 381 keeps its gate as written.

IN PROGRESS. Authenticated DAGs, portable cutoffs, static delegation analysis, bounded roles/continuation, command
pre-policy, strict product readability and causal Thread application policy/projection are implemented. Space
application policy/projection and member-certificate consent checks are now implemented as a component. Private
catalog graph, retained replay and incoming decision folds are implemented; aggregate resource closure and native
publication remain unfinished. Closed rotation records and dual-purpose signature/binding-id evaluation are
implemented as graph inputs; parent/head, cutoff-completeness and transition authority remain unfinished. No component
checkpoint completes this plan or grants installed trust/freshness. The signature discrepancy and shared
artifact-integer profile are corrected by separately reviewed and hosted-verified source dependencies and adopted
locally. The operator-approved witness completion barrier is also gated and adopted; it serializes cancellation
consumption and final owner checks while preserving the existing conservative refusal policy. Its test-family cleanup
preserves physical callback-drain behavior and successful public reuse controls. Full native signoff still requires
aggregate resource closure and publication gates.

An explicit strict raw-artifact profile gate now precedes typed catalog/rotation normalization. It preserves original
bytes and refuses unsafe numeric tokens, small-text aliases and foreign delegation metadata. Legacy typed decoding is
unchanged. Fresh signed BEAM/TS public-owner cases cover malformed scalar forms, nested foreign records and exact-size
controls; escaped strings and duplicate object names are independently pinned. This supplies no signature, authority,
freshness or graph verdict. Entry proofs and graph transitions follow in step 5; no new frontier-count cap is
introduced.

The entry-fact component now binds authenticated raw histories to honored bootstrap, root genesis, causal creation and
Space reference evidence. Fresh BEAM/TS producers and Rust-signed child creation/reference/catalog inputs exercise
actual public owners. Authentication precedes portability, with depth65 observation distinct from depth64 admission.
High lease metadata retains the common public raw-input refusal; the broader typed BEAM helper is not the raw
contract. Component review is resolved; full ordinary/tracing native, repository, desktop and security gates pass.
Graph, retained trust, historical views, whole-page budgets and incoming adapters remain unfinished.

Fresh Thread application-policy work exposed a source discrepancy for malformed edit lineage: BEAM follows raw
arguments that TypeScript refused to normalize. Separate plan 270 corrects the source behavior and literal leading
U+FEFF text. Its independently reviewed source is now adopted, and the original reciprocal regression agrees without
changing its expected result. The separately reviewed lifecycle source correction is also adopted. Its final hosted
gates are green at source tip 8342c5b7b. Thread policy/projection is a component, not full application/catalog or
installed parity.

## Current chain checkpoint

The source no-op rotation disagreement is corrected by reviewed/gated plan 274
and adopted locally. Native structural observations now match actual public
owner heads, links and exact refusals across 21 TypeScript and 29 independent
BEAM cases, both delivery orders. This clears the source STOP without changing
the native transition reason. Authentication, chain resolution and head
observations still do not establish cutoff completeness, historical entry
proofs, route history, fork policy, retained trust, aggregate candidate bounds
or incoming/installation integration. Final combined gates and hosted native
publication remain open. The separate operator-approved production witness completion barrier is now
hosted-verified and adopted. Final combined native gates remain required.

## Historical-view foundation

Retained authority witnesses require the causal view at their saved frontier;
route reservation also depends on complete versus pending entry proof. Do not
port route checks while treating every structurally valid catalog as complete.
Add a native causal slice of the already authenticated immutable DAG first.
Share verified frame ownership, derive exact closure/order/frontier iteratively,
and return no view for an unknown checkpoint. Duplicate/redundant frontier inputs
normalize to the actual frontier; the future saved-witness owner must compare that
frontier exactly and apply stored recovery versus incoming pending classification.
Empty views remain valid DAG views, not valid authority witnesses by themselves.
Derive slices transiently in the future witness owner and account metadata in its
aggregate budgets; do not retain an unbounded cache of checkpoint views.
No slice establishes authority, portability, installed trust or an IPC boundary.
The next ownership step retains immutable original parsed transport alongside each
authenticated normalized DAG. Entry checks consume that shared owner rather than
reconstructing private maps. This does not identify a trusted saved origin or
validate an installed snapshot; the original-only pass below remains required.
Closed retained-snapshot decoding now owns an explicitly unverified value with
canonical review/record metadata, safe counters and existing storage/artifact
limits. It deliberately accepts valid-shaped false signatures and watermark
claims for the later authentication/graph pass; parsing never supplies trust.
Snapshot depth counts container levels separately from scalar leaves. Preserve
JavaScript numeric values for supported integral decimal/exponent metadata;
later counter consumers must perform checked safe-integer conversion rather
than assuming every valid retained number has an integer JSON representation.

Compare fresh BEAM/TypeScript/Rust causal views through both actual runtime DAG
owners, retain full-set authentication before selection, and prove long-chain
closure without recursion or payload copies. Review and combined gates remain
required before the future retained-authority consumer uses this primitive.

The shared initialization root-shape correction is separately reviewed and
adopted: malformed non-delegation genesis dependencies cannot complete a Space.
The existing quarantine filter and neutral role-free replay semantics remain
unchanged. This observes initialization only and supplies no authority receipt.

Raw-history ownership now authenticates the whole supplied set and validates
rejected evidence before returning sorted missing IDs. Complete histories retain
closed cutoff derivation and apply the product reader before policy evaluation.
The separately reviewed shared strict-integer context correction is adopted.
The entry observer remains a reason-only projection; the full resolver must map
original-state failures to recovery before considering incoming repair.

## Next integration: original-state validation and graph trust

Plan281 source is gated and adopted separately; the private native numeric view
is implemented and reviewed with raw evidence retention; combined full gates remain.
The original JSON1.0 disagreement is corrected by a catalog-only bounded numeric
view. Ordinary native frame/artifact parsing stays strict; retain the original-only
canonical-input proof and the independent witness/order regressions unchanged.

Plans282–283 source corrections are reviewed, hosted-gated and integrated as
explicit dependencies. Every supplied saved witness list is independently
validated, and catalog collection preflight, route blame and first-fork witness
precedence agree across the source owners. Native witness guards and the complete
102-request saved-witness matrix are implemented alongside the 67-case original-only and 36-decision ordering matrices.
A separate ordering regression requires corrupt originals to return recovery
before expected-token validation or opening incoming evaluation, and requires
valid historical controls to reach the incoming boundary. These component checks
do not establish aggregate resource closure or installed trust. Resource closure
and the final exact-tip hosted native publication gate remain required.

The isolated plan 280 source correction is reviewed, hosted-gated and adopted.
Both owners agree on unique saved row permutations and preserve original arrays
on wholly unadmitted overflow paths. The source adoption STOP is cleared; keep
the discrepancy STOP below for any new mismatch.

The shared available-invalid versus missing-entry source correction is reviewed,
hosted-verified and adopted, together with the independently required native CI
job and cold-process scheduling correction. The source adoption stop is cleared.
Preserve the completed input/graph components and use the corrected common rule
when implementing richer native entry folding; do not add a divergent Rust rule.
The bounded groundwork can be reviewed independently of the full retained resolver;
its native checkpoint is now exact-tip hosted-verified.

The next implementation consumes the historical-view foundation inside the full
retained resolver; a standalone caller-supplied witness checker is insufficient.
Keep one graph/proof algorithm with an original-only validation pass, followed by
an incoming-union pass. No incoming frame, artifact or cutoff proof may repair a
corrupt saved snapshot, even when the saved snapshot is already blocked.

1. Introduce sealed authenticated history/page ownership and closed retained-state
   decoding. Keep original and incoming origins separate until the original-only
   pass succeeds. Authenticate every supplied accepted/rejected frame before
   missing-page, pending or portability shortcuts; preserve original raw evidence.
2. Refactor entry facts into complete, pending, invalid and authority-refused
   observations with exact operation IDs. Reuse actual Space/Thread policy;
   retain invalid-over-pending precedence across all entries. The existing
   complete-only observer remains a projection of this richer internal result.
3. Join structural chains with complete entry and exact historical cutoff proofs.
   Propagate pending proofs through parent bindings. Only complete entries reserve
   historical routes. Preserve immutable inventories and actual public heads;
   do not let a current maximum generation/revision select away a fork.
4. Validate saved accepted binding/catalog watermarks and every stored block.
   For authority witnesses, derive allowed bootstrap/genesis/creation/reference
   IDs from the selected review and accepted catalog, require canonical distinct
   replica/frontier/op-ID indexes and exact union, reconstruct each original-only
   causal slice, require exact frontier and replay every named refusal. Unknown,
   redundant, empty, foreign or re-honored-only witnesses require recovery.
   Historical bootstrap fork witnesses must be honored in their inclusive slice.
5. Apply incoming union only after that pass. Capture the first authority-freeze
   frontier and preserve it when later history re-honors evidence. Preserve
   overflow triggers in either event order. Originally retained nonaccepted
   siblings under a validated block may remain diagnostic/pending when new
   authentic history contradicts entry proof; new artifacts and accepted entries
   retain their stricter rules. All blocked results expose no eligible routes.
6. Compare complete decisions, refusal details, retained snapshots and routes
   through both public source resolvers with fresh independently signed evidence.
   Include saved corruption plus otherwise repairing incoming input, historical
   refusal followed by re-honor, current refusal with false historical frontier,
   pending-route reuse, frozen contradictory sibling/reopen, watermark rollback,
   both fork orders and overflow/authority event orders. Add aggregate candidate,
   history and temporary-view accounting before exposing the incoming boundary.

Keep this in the existing native evaluator workstream. No new IPC, storage,
installation, dial or freshness claim is introduced before the full resolver and
its required gates are complete. A source discrepancy stops adoption and gets an
independently reviewed correction rather than a native compatibility exception.

## Retained resolver integration interfaces

Keep the next implementation in one full resolver, with typed internal evidence
rather than a caller-supplied status or standalone witness verdict. The current
structural chain component originally required complete EntryObservation merely
to obtain its bootstrap. Its sealed bootstrap input now exists before all catalog
entry proof is complete and retains the actual authenticated source. The full
resolver must still bind that observation to the selected Space/root/bootstrap;
a parsed Bootstrap record alone is insufficient. Preserve complete-only entry
observation as a compatibility projection of the richer facts.

Use one graph/proof fold for original-only validation and incoming union. Its
internal context owns the authenticated histories, decoded artifact inventory,
reviewed bootstrap, per-view entry facts, exact cutoff proofs, accepted support
and saved-witness replay. Construct the incoming context only after original-only
validation succeeds; no public boolean may designate supplied input trusted.
Keep current-policy refusals distinct from structural invalidity for the existing
frozen-diagnostic path. Only complete eligible proof reserves historical routes.

The bootstrap/entry coupling is removed: a sealed borrowed observation
retains the authenticated source DAG and its Space policy independently of entry
completeness. It supplies structural chains with bootstrap evidence even when
inventory is empty or pending. It does not select a reviewed pin or prove the
observed-bootstrap inventory/profile; those remain original-state obligations.
Entry facts separately retain structural invalidity, sorted missing IDs and
sorted current-policy refusal IDs. The complete-only entry observer projects
those facts and preserves invalid-over-pending behavior. Frozen diagnostics can
later consume structure without treating current refusal as structural corruption.
This component supplies no standalone retained validator or routes.

Preparatory full-input runtime peers now cover ordinary accepted/pending/recovery
cases and historical authority freeze/reopen/witness-corruption requests. They
compare actual public BEAM/TypeScript decisions before any native port. Later
history preserves the first recorded frontier. Fresh concurrent issuer revocation
also re-honors the selected bootstrap in both actual public owners while the
original historical freeze stays closed; a substituted current honored frontier
requires recovery. Native historical witness consumption is implemented and
compared through the public owners. Remaining aggregate acceptance/resource
proof and native publication stay separate from these component results.

The internal retained module now joins rich entry facts at iterative graph-node
completion, derives exact cutoff proof membership from raw evidence, and replays
original-only authority witnesses through transient causal slices. Incoming raw
history fragments authenticate before merge; complete union keeps the first raw
representation and canonicalizes indexes. Aggregate node/string/depth accounting
is separate from external encoded transport limits. These stages are not a public
evaluate API. A complete original-only pass now validates reviewed bootstrap/root,
graph signatures/support, cutoff proofs, canonical proof indexes, route reservation,
accepted watermarks and saved block/trigger/bootstrap/authority witnesses before
creating a private ValidatedOriginal owner. It matches67 fresh original-only
requests through both public source owners. The private incoming fold below owns
subsequent union sequencing, full decisions and sticky incoming/overflow handling;
final aggregate resource and publication gates remain unfinished.
The original-only replay owner accepts snapshot bytes alone, retaining both its
unverified snapshot and original authenticated histories. Witness allowed IDs
come only from its owned accepted catalog after the existing record-schema gate;
no external catalog/history can supply missing original support. The graph derives
current authority refusal from the selected bootstrap and actual accepted entry
facts, never a source-runtime block reason. Required cutoff claims remain owned
by the resolved graph; proof completion accepts no replacement rotation slice.
Saved catalog/rotation row labels are checked against schema-valid actual artifact
IDs before supplying diagnostic membership or witness allowed IDs. The public DAG
keeps its external encoded-input cap; an internal already-accounted union path
preserves frame bounds/authenticity/closure without reapplying that transport cap.
A native signed 1,300-frame regression proves the distinction and rejects a forged
last frame. An actual large request (73,381,291 encoded frame bytes, split across
16,933,991 saved and 56,447,301 incoming bytes) is proposed as trust_pending by both
public source owners; native union authenticates that same request and retains
all 1,300 Thread frames. This proves the input-profile distinction, not complete
native decision parity or acceptable peak-cost closure. Aggregate cost evidence
and remaining exact resource boundaries still precede any public boundary.
The reciprocal contract tests compare both complete source owners and separately
assert native union/graph/proof/replay stages; they do not claim complete native
decision parity. Keep that distinction when extending them into the full fold.

The private incoming fold now emits complete decisions after an owned
ValidatedOriginal pass: canonical history union, early security checkpoint,
shared graph/cutoff evaluation, accepted watermark and route candidates, sticky
freeze fallback and wholly unadmitted overflow. Reciprocal controls use fresh
TypeScript and independent BEAM inputs plus Rust-authored frames/catalogs.
The sticky fallback is issued only if its checkpoint replays original-only;
otherwise the candidate refusal is returned (row 614, D-990).
This remains private, without IPC or installation.
Numeric source adoption is implemented; complete aggregate resource and publication
gates remain required. No installed-app completion is claimed.

The first full-resolver tests must exercise an empty installed inventory, genuinely
pending entries, complete acceptance, first-invalid refusal IDs, frozen sibling
reopen and corrupt original evidence plus otherwise repairing incoming input.
Extend the same fresh public-owner harness to historical witness re-honor, exact
frontier equality, watermark rollback and fork/overflow ordering before closure.
Do not expose a partial resolver through IPC or installation while those cases and
aggregate input/temporary-view budgets remain incomplete. The original-only pass,
historical witnesses, incoming union and full gates remain required before any
retained resolver is exposed.

## Source adoption

The codec, exporter and continuation alias foundations are merged. The evaluator
now integrates the frozen incoming-owner correction as an explicit dependency;
its final gate/merge must complete before native signoff. The separately reviewed
Treehouse text/lineage correction is adopted as an explicit source dependency.
Preserve the codec's
wrapper-aware JSON depth, domain/empty-composite boundaries, flat delegation leaf
and operation protocol-wrapper accounting alongside the evaluator's observation
extensions. Run all component and reciprocal regressions after integration.

Authority compares unsigned header dependencies as the normalized signed set,
matching the adopted owner correction. Do not normalize signed witness claims or
relax consent, quorum, scope, epoch, predecessor or lease checks. Preserve supplied
header data as transport evidence. Member-continuity consent separately requires
its claim dependency list to equal the exact supplied envelope list in both owners;
retain that existing application predicate rather than normalize signed claims.

The native incoming boundary must adopt the current common owner contract:
authentication before fetch, pre-merge validation, signed-identity coalescing,
contextual complete-proof refusals, independent saved recovery and bounded state.
Every rejection must close current eligibility, including capacity exhaustion or a
freeze witness that cannot fit. Never reuse an earlier candidate as fresh, evict
retained evidence silently, or claim a rejection durably persisted a block.
No installation or dial is allowed before these adapter tests pass.

## Outcome and immutable contracts

Rust independently evaluates the complete raw evidence and retained catalog state
with the same decisions, reasons, routes, blocked records and retained snapshots as
BEAM and TS. Reuse plan 265's canonical/frame/catalog verification; never trust a
webview-supplied honor flag, decoded authority result or saved route. No IPC,
storage, custody, route installation or carrier dial is introduced here.

Read AGENTS.md, plans/README.md, plan 245 Designs A-D and build PR 3, the retained
trust research contract, both current CatalogTrust implementations and their
actual authority/continuation/cutoff owners. Existing canonical bytes, wire terms,
trust reasons and authority semantics are parity oracles, not editable targets.

## Implementation order

1. Authenticate every frame before returning a missing-dependency result. Require
   exact replica, unique ids and complete DAG closure. Normalize dependencies only
   as the existing canonical frame codec does. Kahn order uses ascending signed id
   among ready frames. Use iterative ancestor walks; do not allocate an unbounded
   transitive-closure matrix. Preserve author/kind/deps from verified payloads.
2. Port closed raw history and portable cutoff observation, including structural
   bad-signature evidence. Good signatures cannot be relabeled as rejected, and
   unknown signed vocabulary remains retained but refuses portable judgment.
   Distinguish incoming pending/invalid/unsupported from stored recovery failures.
3. Port the authority fold: root commitment, genesis/delegation validation and
   attenuation, causal revoke rules, roles/admin succession, continuation pins,
   witnessed leases/beacons/certificates, acquisition, transfer and expiry. Reuse
   the full current predicates; a root-only or selected-fixture approximation is
   not an acceptable final evaluator.
4. Port Treehouse Space/Thread semantic normalization needed for the current
   projection: creation, reference, catalog bootstrap/replacement, membership,
   grants and post/moderation effects. Preserve quarantine and causal precedence.
5. Port catalog entries and graph trust: explicit bootstrap review, exact inventory,
   route/service reservation, linear/forked chains, rotation/cutoff proofs, pending
   dependencies, rollback, historical authority witnesses and sticky blocked state.
   Preserve accepted watermarks on incomplete evidence and emit no blocked routes.
   The next entry-proof seam consumes a sealed Artifact and authenticated histories,
   not caller-supplied honor flags. Authenticate the entire supplied set before
   portability or missing-page classification. Bind the named honored bootstrap,
   bounded replica family, service identity, root-authorized genesis, honored
   creation with genesis in its causal past, and honored Space Thread reference.
   Evaluate every available entry: invalid evidence takes precedence over pending.
   Compare complete entry/bootstrap observations with fresh public BEAM/TS peers,
   including forged unrelated history plus missing target, missing creation,
   wrong root/service/family, quarantined creation/reference and delivery order.
   This seam establishes entry evidence only; selecting trusted signer bindings,
   historical cutoff views, forks and retained state still belongs to graph trust.
6. Add executable reciprocal peers: fresh BEAM/TS inputs consumed by Rust, fresh
   Rust inputs consumed by both actual runtimes. Replay the complete current trust
   fixture matrix and compare full decisions, reasons, routes and retained state.
   Missing prerequisites fail; no saved verdict or fixture fallback substitutes.
7. Run exact resource boundaries, full ordinary/dev-trace Rust, client build,
   shell typecheck/tests, full mix check and both boundary scans. Obtain requested
   Argon/Sonnet adversarial and independent native reviews, resolve findings, open
   the dependent PR and pass one final exact-tip hosted gate before completion.

## Resources and acceptance
Retain 128 KiB artifact, 1,024/16 MiB artifact-store, 64,000-byte push-frame,
64 MiB transport and 32 MiB local retained-store input limits. Canonical terms retain
existing depth/node limits. Bound complete-input parsing before allocation without
clipping evaluator-valid maximum-size history. Frame-set authentication accounts
for encoded frame bytes and array separators before allocating verified state.
Pure values retain 64 MiB logical bounds; 32 MiB store and 64 MiB transport byte adapters stay separate.
Before exposing the full owner, account peak simultaneous owned JSON, merged
history/frame serialization, parsed catalog preflight rows, proof indexes and policy views;
a finite input cap alone is not proof of acceptable native memory/CPU cost.
Measure encoded dense-array and wide-object pages without caller-owned incoming trees; keep logical node and policy-view maxima separate.
Exact transport and pure-value node profiles pass. A valid TypeScript reopen refused during the full repository check and passed in a fresh diagnostic replay. That refusal is plan index row 611; it stays open and does not gate this plan (D-991).
Prove genuine ordinary/frozen/fallback logical maxima and +1 refusals; measure repeated proof/view costs. In one immutable
proof-observation context, reuse only exactly matching validated raw rows; changed
metadata and new histories must revalidate. Preserve first raw representation and
canonical output order; borrow comparisons and move owned output rows. Build
candidate fields once; borrow first union fragments until merged rows need ownership;
materialize security fallback only after refusal. Count derivations, not timing thresholds.
Measure saved/incoming/refusal processes, disclose buffers and avoid repeated policy/encoding.
Validate complete JSON before projecting malformed proof/cutoff schemas without owned trees;
retain syntax/depth precedence and deferred refusal. Internal cutoff summaries stream the
shared canonical encoder into SHA-256; public observations retain their exact bytes.
Publish no digest before validation completes; preserve scratch, bounds and refusals. Budgets remain unfinished.
Raw-observation JSON has fixed 64 MiB input/node and wrapper-depth-205 bounds;
it can retain malformed scalar types only to classify a refusal. A separate internal
canonical observation context permits 128 MiB of temporary output and 64 MiB nodes.
This accommodates aggregate cutoff records without widening public artifact bounds. Encoded
JSON retains duplicate-name, trailing-byte and malformed Unicode refusal before interpretation. Borrowed metadata preflight does not widen that transport grammar; its scratch/string costs remain in peak accounting.
Operation payload encoding excludes the fixed wrapper from depth-64; fresh depth-limit
and large signed-observation peers must prove byte parity. Empty
delegation text is representable data in both existing codecs; retain it for later
authority refusal instead of confusing shape with a semantic grant.

Tests must include fork delivery in both orders, rollback, blocked/pending states,
authorized and refused rotations, revoked and beacon-lapsed references, reserved
route/service drift and inventory growth. Malformed, duplicate, forged partial,
wrong-replica and absent-dependency histories need distinct exact refusals. Reopen
and mutation cases must compare actual runtime results, not merely JSON shape.

STOP and record the discrepancy if correct parity would require changing core
canonical encoding, wire grammar, catalog reasons or authority semantics. A source
bug needs its own reviewed correction, not a compensating Rust shortcut.

This earns pure native evaluator parity only. Native owner/commit tokens and
installed receipts remain plan 245 PR 5; ordinary UI/probe/CSP gates remain PRs 6-7.
Physical custody, operator ceremony and the public two-app field run stay separate.
