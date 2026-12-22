# Plan 214: one delegation shape on the wire (and why row 212 stays open)

## Goal

Row 214 found four delegation inputs that the BEAM admitted on the carrier wire and the TypeScript
client refused, so a TS pull of a log holding one threw while BEAM peers carried it. The operator
ruled (2026-10-30) to constrain the BEAM: an op frame carries a delegation only in the one shape
`isCarrierDelegation` admits, and every base64 field of an op frame in canonical form. TypeScript
does not change.

## Rule

`Lattice.Carrier.Wire.decode_op/1` (`:op` mode) refuses the whole batch as `:malformed_op` when a
delegation term:

- omits `parent_id` (it must be present, null or text);
- carries `expires_epoch` as anything other than an integer in 0..2^53-1, explicit `null`
  included (absent still means "no lease");
- spells `issuer`, `audience` or `sig` in non-canonical base64 (non-zero pad bits);

or when the op's own `author`, `sig` or any `["bin", ...]` term is non-canonical base64. TS
`base64ToBytes` already refuses all of these, so the canonical-base64 rule covers the whole frame,
not only the delegation signature named in the row.

On the authoring side, `Wire.encode_op_checked/1` and `Op.authored/6` refuse a delegation lease
above 2^53-1 with `{:error, :unportable_integer}` before anything is emitted or signed
(`Wire.portable_leases?/1`). Callers that matched only `{:error, :unknown_atom}` now accept either
refusal.

Unchanged: body and cap integers keep their uint64 range; raw observations and standalone values
(`decode_value/1`) keep their existing rules; `Lattice.Canonical` still signs up to 2^64-1.

## Pins this overturns

- `CarrierWireTest` "wire lease bounds" (Plan 149) pinned a wire lease up to 2^64-1; it now stops at
  2^53-1, matching `CatalogCutoff.portable_value?/1` and the TS client.
- `CatalogIncomingOrderTest` `padbits-*` pinned `decode_op` admitting a pad-bit alias that
  observation authentication refused; `decode_op` now refuses it too, and the test checks that the
  canonical re-spelling is admitted.

## Evidence

- Vector `township_wire_delegation_shape_refusal`: eleven refusal cases (four lease shapes, two
  `parent_id` shapes, three delegation base64 fields, op `author`/`sig`, a `bin` term), each paired
  with a good frame, plus two admit controls. On `main` the exporter's BEAM check raises on the first
  case; TS conformance already passes it.
- `apps/lattice_core/test/lattice2/carrier_wire_delegation_shape_test.exs`: the same cases on the
  BEAM in both batch orders, the authoring refusal, and a control that body integers keep uint64.
  Five of its seven tests fail on `main`.

## Residuals

- A path-backed carrier log that already holds a lease above 2^53-1 (Plan 149 allowed it) can no
  longer be served: `Holder` pull pages refuse with `unportable_integer`, the same way an off-list
  atom does. Nothing has been deployed and no production path authors such a lease.
- The same holds for the other stores that re-read frames through `decode_op`: a browser v1
  snapshot (`BrowserLogStore`, popcorn `Durable`) holding such a lease, accepted or quarantined,
  no longer restores, and the operator dry run's Space export (`SpaceExport.encode/2`, unchecked)
  still writes a file its own loader then refuses as `:invalid_space_export`. The export writer
  already behaved that way for off-list atoms. Neither path has deployed data.
- CatalogTrust's duplicate-frame check, after the op-mode comparison it already made, also
  accepts two frames whose id, signature and observation-mode signed payload
  (`Wire.observation_payload/1`) agree, the TypeScript fingerprint. A duplicate spelled with an
  alias this row refuses (for example an explicit `expires_epoch: null`) therefore still merges
  as the same op; with `decode_op` alone that replay became `invalid_verified_history` while
  TypeScript gave `trust_pending`.
- JSON number spelling (`3.0`, `1e3`) still diverges, wire-wide and before this change; recorded in the row 214 entry of `plans/README.md`, not yet its own row.
- At `CatalogTrust` scan, a catalog history frame with a high lease or a non-canonical
  `author`/`sig` now fails `decode_op` and classifies as unsupported rather than invalid. For the
  high lease the public verdict is unchanged (`entry-high-lease-profile` peer fixture still gives
  reject / `invalid_verified_history`); the base64 case was not probed separately.

## Row 212 finding (not implemented)

A first cut applied one 2^53-1 limit to every op-frame integer, as the 2026-10-30 ruling asked.
The full suite showed the uint64 wire range is specified, not leftover tolerance: Treehouse catalog
cutoff/trust/product readers (`Uint64.portable_scalar?`, TS `portableUint64Scalar`), the
application-compaction beacon mirror, application policy beacon context ("high legacy uint64 epochs
stay exact through signed Wire roundtrip") and Plan 179's beacon metadata vectors all carry canonical
high decimal text on purpose, and TS verifies it on those paths. Only the Township strict decode
refuses it, which `docs/research/succession_tick_provenance.md` section 4 already records as
portable-input parity. A global cap would be a rework of those plans, not row 212, so it was
reverted. Row 212 stays an operator question with two fitting options: widen the TS Township strict
decode to carry uint64 text and reach BEAM's verdicts, or leave the divergence documented.

## Status

DONE for row 214 (see the index row for the PR). Row 212 remains open.
