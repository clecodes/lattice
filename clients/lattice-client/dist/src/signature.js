import { abytes } from "@noble/hashes/utils.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
/** Verdicts of the final equation, a pure function of (signature, message, key). In memory only,
 * never persisted; the oldest entry leaves first. */
const MEMO_BOUND = 16384;
const memo = new Map();
let bound = MEMO_BOUND;
let misses = 0;
/** Test hook, deliberately not exported from the package index. */
export const signatureMemoTestHook = {
    misses: () => misses,
    reset(testBound = MEMO_BOUND) { memo.clear(); bound = testBound; misses = 0; },
};
/** Common strict Ed25519 profile, including the uncofactored equation.
 * Noble's zip215:false alone still checks a cofactored equation. All point and
 * scalar arithmetic here uses Noble; no secret material enters verification.
 */
export function verifyEd25519(signature, message, publicKey) {
    try {
        if (publicKey.length !== 32 || signature.length !== 64)
            return false;
        // Noble's byte-type gate must precede the lookup, or a cached true would answer for an array-like.
        abytes(publicKey, 32);
        abytes(signature, 64);
        // One private copy of R, A, M and s: what is keyed here is exactly what is verified below.
        const challenge = new Uint8Array(64 + message.length);
        challenge.set(signature.subarray(0, 32));
        challenge.set(publicKey, 32);
        challenge.set(message, 64);
        const sBytes = new Uint8Array(32);
        sBytes.set(signature.subarray(32));
        const digest = sha512(challenge);
        const id = String.fromCharCode(...digest, ...sBytes);
        const known = memo.get(id);
        if (known !== undefined)
            return known;
        misses++;
        const A = ed25519.Point.fromBytes(challenge.subarray(32, 64), false);
        const R = ed25519.Point.fromBytes(challenge.subarray(0, 32), false);
        if (A.isSmallOrder() || R.isSmallOrder())
            return false;
        const scalar = (bytes) => {
            let value = 0n;
            for (let i = bytes.length - 1; i >= 0; i--)
                value = value * 256n + BigInt(bytes[i]);
            return value;
        };
        const s = scalar(sBytes);
        const order = ed25519.Point.Fn.ORDER;
        if (s >= order)
            return false;
        const k = scalar(digest) % order;
        const valid = ed25519.Point.BASE.multiplyUnsafe(s).equals(R.add(A.multiplyUnsafe(k)));
        // Only a completed equation is remembered, never anything from the catch.
        if (memo.size >= bound)
            memo.delete(memo.keys().next().value);
        memo.set(id, valid);
        return valid;
    }
    catch {
        return false;
    }
}
