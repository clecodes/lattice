import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashEvidenceFile, writeJsonEvidence } from "./support/json_evidence_file";
test("JSON evidence streams escaped text, Unicode boundaries and negative zero losslessly", () => {
    const directory = mkdtempSync(join(tmpdir(), "json-evidence-"));
    try {
        const shared = { payload: "x".repeat(8191) + "😀\n\\\"\ud800" + "y".repeat(20000) };
        const value = { left: shared, right: shared, scalars: [null, true, false, -0, 1.25, 1e30] };
        const path = join(directory, "call.json"), reference = writeJsonEvidence(path, value), bytes = readFileSync(path);
        assert.deepEqual(JSON.parse(bytes.toString()), value);
        assert.equal(reference.bytes, bytes.length);
        assert.equal(reference.sha256, createHash("sha256").update(bytes).digest("hex"));
        assert.equal(hashEvidenceFile(path), reference.sha256);
    }
    finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
test("JSON evidence refuses unsupported values and getters without claiming a completed file", () => {
    const directory = mkdtempSync(join(tmpdir(), "json-evidence-"));
    let reads = 0;
    try {
        const accessor = Object.defineProperty({}, "payload", { enumerable: true, get() { reads++; return "hidden"; } });
        const cyclic = [];
        cyclic.push(cyclic);
        const values = [new Map(), new Set(), new Uint8Array([1]), undefined, NaN, Infinity, 1n, accessor, cyclic, Array(1)];
        for (const [index, value] of values.entries())
            assert.throws(() => writeJsonEvidence(join(directory, `${index}.json`), value));
        assert.equal(reads, 0);
    }
    finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
test("JSON evidence cannot overwrite an existing diagnostic", () => {
    const directory = mkdtempSync(join(tmpdir(), "json-evidence-"));
    try {
        const path = join(directory, "call.json");
        writeJsonEvidence(path, { original: true });
        const before = readFileSync(path);
        assert.throws(() => writeJsonEvidence(path, { replacement: true }));
        assert.deepEqual(readFileSync(path), before);
    }
    finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
