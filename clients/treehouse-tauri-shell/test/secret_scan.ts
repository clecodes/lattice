import assert from "node:assert/strict";
import { assertNoSecrets, assertScannerDetects } from "@treetopdevs/lattice-shell-kit/testing/packaged";

// The enrollment gate scans oracle output whose `reasons.<log>` maps are keyed by op ids. An op id is 43 random
// base64url characters and can spell a secret-looking word, so a key of exactly that shape is not a field name.
// Only the key itself is exempt: the value under it is still scanned.

console.log("\n▸ Treehouse secret scan (op-id-shaped keys)");

const id = "qApRIvk7n" + "A".repeat(34);
const scan = (value: unknown): void => assertNoSecrets("scan", JSON.stringify(value), []);

assert.equal(id.length, 43);
scan({ reasons: { general: { [id]: "no_capability" } } });
console.log("  ✓ an op-id key that spells a secret word is not flagged");

assert.throws(() => scan({ [id]: { signingKey: "k" } }), /field names/);
console.log("  ✓ a secret-looking field under an op-id key is still flagged");

// The last two are 43 characters: an ending no canonical encoding has, and a character outside base64url.
const ending = `${id.slice(0, 42)}B`;
const alphabet = `${id.slice(0, 20)}.${id.slice(21)}`;
for (const key of [id.slice(0, 42), `${id}A`, `${id.slice(0, 42)}.`, ending, alphabet]) {
  assert.throws(() => scan({ [key]: "x" }), /field names/, `${key.length} characters`);
}
console.log("  ✓ 42 characters, 44 characters, a non-canonical ending and non-base64url keys are flagged");

assertScannerDetects("needle");
console.log("  ✓ the scanner still detects a planted needle and field");
