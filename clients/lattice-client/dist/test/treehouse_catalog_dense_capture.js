// Separate from the ordinary suite: exercises V8's own-key enumeration ceiling.
import assert from "node:assert/strict";
import test from "node:test";
import { trustFixture, fixtureSigner } from "./support/export_treehouse_catalog_trust";
import { authorTreehouseRoleTransfer } from "../src/treehouse";
import { prepareTreehouseCatalogInstallation, evaluateTreehouseCatalogTrust } from "../src/treehouse_catalog_trust";
test("dense malformed proof cannot conceal authenticated authority loss", async () => {
    const f = await trustFixture(0), expected = { trustRevision: 0, historyGeneration: 0 };
    const empty = { catalogs: [], rotations: [], histories: [], cutoffProofs: [] };
    const prepared = await prepareTreehouseCatalogInstallation({ review: f.review, history: f.histories[0], store: { kind: "verified_fresh", expected } });
    assert.equal(prepared.kind, "propose");
    const accepted = await evaluateTreehouseCatalogTrust({ installed: prepared.next, expected, incoming: { ...empty, catalogs: [f.catalogJson], histories: f.histories } });
    assert.equal(accepted.kind, "propose");
    const { frame } = await authorTreehouseRoleTransfer({ replica: f.space.replica, deps: [f.space.creation.id], signer: f.root, parent: f.space.delegation,
        recipient: fixtureSigner("density-successor").publicKey, action: "transfer_admin" });
    const changed = { ...f.histories[0], frames: [...f.space.frames, frame] };
    // Below the 64 MiB encoded page and logical node bounds, but enough keys to
    // fail eager property enumeration before the public owner's security fold.
    let reads = 0;
    const dense = Array(2 ** 24).fill(0);
    Object.defineProperty(dense, "hidden", { get() { reads++; throw new Error("hidden metadata read"); } });
    const incoming = { ...empty, histories: [changed], cutoffProofs: [dense] };
    const decision = await evaluateTreehouseCatalogTrust({ installed: accepted.next, expected, incoming });
    assert.equal(reads, 0);
    assert.equal(decision.kind, "retain_blocked");
    assert.equal(decision.reason, "authority_changed");
    if (decision.kind !== "retain_blocked")
        throw new Error("required authority freeze");
    assert.deepEqual(decision.routes, []);
    assert.deepEqual(decision.next.accepted, accepted.next.accepted);
});
