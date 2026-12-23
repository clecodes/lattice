import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { produce, check } from "./catalog_valid_capacity_fixture";
// Both modes go through the file, so the client and the BEAM judge the same wire values.
const [mode, path] = process.argv.slice(2);
assert.ok(path !== undefined, "usage: catalog_valid_capacity_peer.ts <produce|consume> <path>");
if (mode === "produce") {
    const bundle = await produce();
    writeFileSync(path, JSON.stringify(bundle), { flag: "wx" });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), bundle, "capacity bundle must be a lossless JSON value");
    console.log(JSON.stringify({ produced: true }));
}
else {
    assert.equal(mode, "consume");
    await check(JSON.parse(readFileSync(path, "utf8")));
    console.log(JSON.stringify({ checked: true }));
}
