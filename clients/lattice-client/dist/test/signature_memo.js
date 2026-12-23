// The verdict memo inside verifyEd25519 must be invisible except in cost: every input gets the same
// answer as the unmemoised verifier, cold or warm, and a re-judged history verifies nothing again.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
import * as L from "../src/index";
import { signatureMemoTestHook as memo, verifyEd25519 } from "../src/signature";
const order = ed25519.Point.Fn.ORDER;
const scalar = (bytes) => {
    let value = 0n;
    for (let i = bytes.length - 1; i >= 0; i--)
        value = value * 256n + BigInt(bytes[i]);
    return value;
};
/** The strict verifier without a memo: the reference every answer is compared with. */
function reference(signature, message, publicKey) {
    try {
        if (publicKey.length !== 32 || signature.length !== 64)
            return false;
        const A = ed25519.Point.fromBytes(publicKey, false);
        const R = ed25519.Point.fromBytes(signature.subarray(0, 32), false);
        if (A.isSmallOrder() || R.isSmallOrder())
            return false;
        const s = scalar(signature.subarray(32));
        if (s >= order)
            return false;
        const challenge = new Uint8Array(64 + message.length);
        challenge.set(signature.subarray(0, 32));
        challenge.set(publicKey, 32);
        challenge.set(message, 64);
        const k = scalar(sha512(challenge)) % order;
        return ed25519.Point.BASE.multiplyUnsafe(s).equals(R.add(A.multiplyUnsafe(k)));
    }
    catch {
        return false;
    }
}
const seed = new Uint8Array(32).fill(7);
const publicKey = ed25519.getPublicKey(seed);
const message = Uint8Array.from({ length: 100 }, (_, i) => i);
const signature = ed25519.sign(message, seed);
const prime = () => assert.equal(verifyEd25519(signature, message, publicKey), true);
test("every flipped byte of signature, key and message after a cached true is judged fresh and false", () => {
    memo.reset();
    prime();
    prime();
    assert.equal(memo.misses(), 1);
    const parts = { signature, message, publicKey };
    for (const name of ["signature", "publicKey", "message"]) {
        for (let i = 0; i < parts[name].length; i++) {
            for (const bit of [1, 128]) {
                const flipped = { ...parts, [name]: new Uint8Array(parts[name]) };
                flipped[name][i] ^= bit;
                const before = memo.misses();
                const label = `${name}[${i}]^${bit}`;
                assert.equal(verifyEd25519(flipped.signature, flipped.message, flipped.publicKey), false, label);
                assert.equal(memo.misses(), before + 1, label);
                assert.equal(verifyEd25519(flipped.signature, flipped.message, flipped.publicKey), false, label);
            }
        }
    }
    prime();
});
test("odd types, lengths and encodings answer as the unmemoised verifier does, cold and warm", () => {
    const as = (value) => value;
    const Foreign = runInNewContext("Uint8Array");
    let s = scalar(signature.subarray(32)) + order;
    const unreduced = new Uint8Array(signature);
    for (let i = 32; i < 64; i++) {
        unreduced[i] = Number(s & 255n);
        s >>= 8n;
    }
    const identity = new Uint8Array(32);
    identity[0] = 1;
    const smallOrder = new Uint8Array(64);
    smallOrder.set(identity);
    const cases = [
        ["valid", signature, message, publicKey],
        ["s + L", unreduced, message, publicKey],
        ["small order", smallOrder, message, identity],
        ["short signature", signature.slice(0, 63), message, publicKey],
        ["long signature", Uint8Array.of(...signature, 0), message, publicKey],
        ["long key", signature, message, Uint8Array.of(...publicKey, 0)],
        ["short message", signature, message.slice(0, 99), publicKey],
        ["long message", signature, Uint8Array.of(...message, 0), publicKey],
        ["Buffers", Buffer.from(signature), Buffer.from(message), Buffer.from(publicKey)],
        ["cross-realm", new Foreign(signature), new Foreign(message), new Foreign(publicKey)],
        ["array key", signature, message, as(Array.from(publicKey))],
        ["array key + 256", signature, message, as(Array.from(publicKey, (x) => x + 256))],
        ["array signature", as(Array.from(signature)), message, publicKey],
        ["array message", signature, as(Array.from(message)), publicKey],
        ["Uint16 key", signature, message, as(Uint16Array.from(publicKey))],
        ["Uint16 signature", as(Uint16Array.from(signature)), message, publicKey],
        ["Uint16 message", signature, as(Uint16Array.from(message)), publicKey],
        ["clamped signature", as(new Uint8ClampedArray(signature)), message, publicKey],
        ["clamped key", signature, message, as(new Uint8ClampedArray(publicKey))],
        ["Int8 key", signature, message, as(new Int8Array(publicKey.slice().buffer))],
        ["null message", signature, as(null), publicKey],
        ["string key", signature, message, as("x".repeat(32))],
    ];
    for (const [name, sig, msg, key] of cases) {
        const expected = reference(sig, msg, key);
        memo.reset();
        assert.equal(verifyEd25519(sig, msg, key), expected, `${name}, cold`);
        prime();
        assert.equal(verifyEd25519(sig, msg, key), expected, `${name}, after the valid triple`);
        assert.equal(verifyEd25519(sig, msg, key), expected, `${name}, repeated`);
    }
});
test("a buffer changed in place after a hit is judged on its new bytes", () => {
    memo.reset();
    const parts = [new Uint8Array(signature), new Uint8Array(message), Buffer.from(publicKey)];
    for (const part of parts) {
        assert.equal(verifyEd25519(...parts), true);
        assert.equal(verifyEd25519(...parts), true);
        part[0] ^= 1;
        assert.equal(verifyEd25519(...parts), false);
        part[0] ^= 1;
    }
    assert.equal(verifyEd25519(...parts), true);
});
test("the memo holds its bound, evicting the oldest verdict and staying correct", () => {
    const triple = (n) => {
        const msg = Uint8Array.of(n);
        return [ed25519.sign(msg, seed), msg, publicKey];
    };
    const [a, b, c] = [triple(1), triple(2), triple(3)];
    const bad = [c[0], a[1], publicKey];
    const judge = (t, expected, fresh) => {
        const before = memo.misses();
        assert.equal(verifyEd25519(...t), expected);
        assert.equal(memo.misses() - before, fresh);
    };
    try {
        memo.reset(2);
        judge(a, true, 1);
        judge(b, true, 1);
        judge(a, true, 0);
        judge(b, true, 0);
        judge(c, true, 1); // evicts a
        judge(b, true, 0);
        judge(c, true, 0);
        judge(a, true, 1); // evicts b
        judge(bad, false, 1); // evicts c
        judge(bad, false, 0);
        judge(a, true, 0);
        judge(c, true, 1);
    }
    finally {
        memo.reset();
    }
});
const signer = (name) => {
    const secret = createHash("sha256").update(name).digest();
    return { publicKey: ed25519.getPublicKey(secret), sign: (bytes) => ed25519.sign(bytes, secret) };
};
test("a second judge of a held history verifies no signature again, at 2, 4 and 8 members", async () => {
    const product = "Treehouse.Space";
    const founder = signer("founder");
    const replica = `replica:treehouse:space:memo#root:${createHash("sha256").update(founder.publicKey).digest("base64url")}`;
    const ops = [...L.treehouseCommandDecoders(product).keys()];
    const frames = [
        await L.authorTownshipGenesis({ replica, signer: founder, ops, roles: ["admin"], live: false }),
    ];
    const capId = L.carrierDelegationsFromFrames(frames)[0].id;
    frames.push(await L.authorTreehouseCommand({ product, replica, deps: [frames[0].id], signer: founder, capId,
        command: { command: "create_space", name: "g" } }));
    const judge = () => {
        L.observeTreehouse(product, L.carrierOpsToSemanticOps(frames, {}, L.treehouseCommandDecoders(product)));
        return L.treehouseDelegationStates(product, frames, replica);
    };
    for (let member = 1; member <= 8; member++) {
        const joiner = signer(`joiner${member}`);
        const recipient = Buffer.from(joiner.publicKey).toString("base64");
        const invitation = await L.authorTreehouseIssueInvitation({ signer: founder, replica, frames, threadFrames: {},
            routes: [{ replica }], recipient });
        frames.push(invitation.frame);
        const acceptance = await L.signTreehouseAcceptance({ replica, frames, invitationId: invitation.frame.id, signer: joiner });
        frames.push((await L.authorTreehouseAdmitAndGrant({ signer: founder, replica, frames, threadFrames: {}, acceptance })).admit);
        if (![2, 4, 8].includes(member))
            continue;
        memo.reset();
        const first = judge();
        const fresh = memo.misses();
        assert.ok(fresh > member, `the first judge verified ${fresh} signatures at ${member} members`);
        assert.deepEqual(judge(), first);
        assert.equal(memo.misses(), fresh, `the second judge verified again at ${member} members`);
    }
});
