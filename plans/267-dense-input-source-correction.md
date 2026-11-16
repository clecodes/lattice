# Plan 267: isolated dense-input source correction

## Status

IN VERIFICATION. Native adoption remains blocked until the reviewed source tip
has complete local and exact-tip hosted evidence. This is source capture work,
not full native resource, installation, route, or freshness closure.
Source reviews and density reciprocity are complete; the full repository gate
remains non-green. The hosted gate is prepared but has not been dispatched.

Detailed reproduction, validation receipts and review dispositions are in
[the source verification record](../docs/evidence/267-dense-source-verification.md).

## Behavior

Dense JSON arrays below the existing evidence limits can exceed V8's own-key
enumeration ceiling. An early capture failure must not hide an authenticated
security freeze. The source helper uses iterative descriptor traversal and
bucketed completed-object tracking. It retains the existing logical and wire
limits, actual authority evaluation, and full-input authentication order.

Only an array own-key `RangeError` activates the approved exception: hidden named
array metadata is ignored without reading or copying it. Indexed accessors,
enumerable non-index metadata, symbols and cycles still refuse. Ordinary arrays
retain all-own-key checking. Own-only enumeration avoids prototype callbacks.
`structuredClone` preserves aliases and holes and isolates both captured origins.

Input values and metadata must remain stable during synchronous capture.
Adversarial callbacks that mutate already-inspected input are unsupported; this
API is not a sandbox for in-process JavaScript. Changes after the API returns its
Promise cannot change captured evaluation. Saved corruption retains priority over
incoming capture errors. This clarification changes no runtime behavior.

## Verification and hosted gate

The source-only branch includes regenerated client artifacts, capture-safety tests,
a real-engine JSON density regression, and fresh TS/Elixir reciprocal peers.

- Prepare client and shell dependencies as required by `AGENTS.md`.
- Run formatting, the complete umbrella suite and strict Credo; preserve existing
  deadlines and exclusions. Run both boundary Sobelow scans.
- Run the client catalog suite, build, and desktop consumer tests/build.
- Run `npm --prefix clients/lattice-client run catalog:capture-density`.
- Run `MIX_ENV=test mix run --no-compile --no-start scripts/treehouse_catalog_density_gate.exs`
  through the documented asdf shims and OTP 28 PATH locally. The script authors
  four fresh exact-64-MiB profiles, validates hashes and density, executes both
  actual owners, and fails unless their complete decisions match expected refusal
  or authority-freeze behavior. It retains receipts and fails closed on errors.

Flagship's unit job executes both density commands and uploads source receipts.
A workflow-dispatch run on the isolated branch must identify the reviewed head SHA;
a passing gate on another revision does not authorize native adoption. Do not
submit a duplicate source implementation PR or modify the native workstream here.
