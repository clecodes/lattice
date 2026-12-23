// TypeScript side of the differential judge check (plan 767).
//
// Usage: tsx test/support/judge_differential_peer.ts <corpus.json> <report.jsonl>
//
// The BEAM writes the corpus and judges it. This peer judges the same bytes with the
// production TypeScript stages and appends one JSON Lines report line per case variant, as
// it goes, so a crash loses one case and not the run. Each frame is the base64 of the exact
// JSON text of one frame; it is parsed here with the reader the client's pull path uses, so
// nothing crosses the boundary already decoded.
//
// The projection functions are exported so a test can check them directly; `main` runs only
// when this file is the entry point.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { carrierOpsToSemanticOps, decodeCarrierCommandJudgeFrame, decodeCarrierOpFrame, materialize, TreehouseDecoderProductError, V01UnvalidatedAuthorityError, treehouseCommandDecoders, treehouseSpaceSchema, verifyCarrierOp, verifyEd25519, } from "../../src/index";
import { parseCarrierMessage } from "../../src/wire_json";
const verifier = {
    verify: async (author, bytes, signature) => verifyEd25519(signature, bytes, Buffer.from(author, "base64")),
};
const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");
const hex = (text) => Buffer.from(text, "utf8").toString("hex");
const compareCodePoints = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// A value the projection cannot represent exactly, or two keys that would share one name:
// the variant is reported as a crash in stage `project`, never as a best-effort tree.
export class ProjectionError extends Error {
}
const byTree = (a, b) => compareCodePoints(JSON.stringify(a), JSON.stringify(b));
// Typed tree of a value, the same shape the BEAM projection emits, and injective: two
// values with different trees are different values. A string is the hex of its UTF-8
// bytes, an integer (number or bigint) is decimal text, `null` is `nil`. Byte arrays, a
// non-integer number and `undefined` have tags the BEAM never emits, so they always show
// as a difference. Only plain objects, arrays, Maps and Sets are containers.
export function tree(value) {
    if (value === undefined)
        return ["undefined"];
    if (value === null)
        return ["a", "nil"];
    if (typeof value === "boolean")
        return ["a", String(value)];
    if (typeof value === "bigint")
        return ["i", value.toString()];
    if (typeof value === "number")
        return Number.isInteger(value) ? ["i", BigInt(value).toString()] : ["f", String(value)];
    if (typeof value === "string")
        return ["b", hex(value)];
    if (Array.isArray(value))
        return ["l", value.map(tree)];
    if (ArrayBuffer.isView(value))
        return ["y", Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex")];
    if (value instanceof ArrayBuffer)
        return ["y", Buffer.from(value).toString("hex")];
    if (value instanceof Set)
        return ["s", [...value].map(tree).sort(byTree)];
    if (value instanceof Map)
        return ["m", [...value].map(([k, v]) => [tree(k), tree(v)]).sort((a, b) => byTree(a[0], b[0]))];
    if (typeof value === "object") {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null)
            throw new ProjectionError("an object of an unknown class");
        const pairs = Object.entries(value).map(([k, v]) => [tree(k), tree(v)]);
        return ["m", pairs.sort((a, b) => byTree(a[0], b[0]))];
    }
    throw new ProjectionError(`a value of type ${typeof value}`);
}
export const digest = (value) => sha256Hex(JSON.stringify(value));
// Representation table, TypeScript side. Each entry changes only the form in which this
// runtime holds a value, never which value it holds. State fields and role holders are
// kept in two separate maps (`field` and `holder`), so a field can never be read as a holder.
export const representation = {
    // TypeScript keeps a role's holder in the state, under the schema's authority field; the
    // BEAM keeps it in its authority analysis. Both emit it in the `holder` map under the
    // role's name. Where the holder is kept, not who it is.
    holderRole: (authority) => authority,
    // TypeScript carries a public key as base64 text, the BEAM as its raw bytes. In an
    // authority or gated field only, a canonical base64 string that decodes to exactly this
    // many bytes is a key and is tagged `k`, as the BEAM tags a key of that size, so a key
    // can only equal a key, never text or other bytes. Any other string stays text.
    keyBytes: 32,
};
function keyTree(value) {
    if (typeof value !== "string")
        return tree(value);
    const bytes = Buffer.from(value, "base64");
    if (bytes.length !== representation.keyBytes || bytes.toString("base64") !== value)
        return tree(value);
    return ["k", bytes.toString("hex")];
}
function put(map, key, value) {
    if (Object.hasOwn(map, key))
        throw new ProjectionError("two keys share one name");
    map[key] = value;
}
// The state projection: every key of the materialized state, as a typed tree. The schema
// is consulted only for the representation table; it filters nothing. A key that is
// present with the value `undefined` is kept, with its own tag.
export function projectState(schema, state) {
    const field = {};
    const holder = {};
    for (const [name, value] of Object.entries(state)) {
        const spec = schema.fields[name];
        if (spec?.authority !== undefined)
            put(holder, representation.holderRole(spec.authority), keyTree(value));
        else if (spec?.gatedBy !== undefined)
            put(field, name, keyTree(value));
        else
            put(field, name, tree(value));
    }
    return { field, holder };
}
function sortKeys(value) {
    if (Array.isArray(value))
        return value.map(sortKeys);
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort(compareCodePoints).map((k) => [k, sortKeys(value[k])]));
    }
    return value;
}
function schemaFor(corpus, profile) {
    if (profile === "space")
        return treehouseSpaceSchema;
    const schema = corpus.profiles[profile]?.schema;
    if (schema === null || schema === undefined)
        throw new Error(`no schema for profile ${profile}`);
    return schema;
}
// The client reads frames as part of a carrier message, and its rule for number spellings
// applies to a message that carries ops, so the frame text is read inside one.
function parseFrame(text) {
    const { ops } = parseCarrierMessage(`{"type":"ops","ops":[${text}]}`);
    if (ops.length !== 1)
        throw new Error("not one JSON value");
    return ops[0];
}
async function admit(text, profile) {
    let parsed;
    try {
        parsed = parseFrame(text);
    }
    catch {
        return { entry: { parse: false, admit: false, authentic: null, id: null }, frame: null };
    }
    let frame;
    try {
        frame = profile === "space" ? decodeCarrierCommandJudgeFrame(parsed) : decodeCarrierOpFrame(parsed);
    }
    catch {
        return { entry: { parse: true, admit: false, authentic: null, id: null }, frame: null };
    }
    let authentic = false;
    try {
        authentic = (await verifyCarrierOp(frame, verifier)).valid;
    }
    catch {
        authentic = false;
    }
    return { entry: { parse: true, admit: true, authentic, id: frame.id }, frame };
}
// Mirrors the BEAM log: frames for another replica are rejected, a bad signature is
// structurally quarantined, and a frame whose dependencies never arrive stays pending.
function deliver(replica, admitted) {
    const verdicts = new Map();
    const accepted = new Map();
    let waiting = [];
    const seen = new Set();
    for (const { entry, frame } of admitted) {
        if (frame === null || seen.has(frame.id))
            continue;
        seen.add(frame.id);
        if (frame.replica !== replica)
            verdicts.set(frame.id, { verdict: "rejected", reason: "wrong_replica" });
        else if (entry.authentic !== true)
            verdicts.set(frame.id, { verdict: "quarantined", reason: "bad_signature" });
        else
            waiting.push(frame);
    }
    let progressed = true;
    while (progressed) {
        progressed = false;
        const still = [];
        for (const frame of waiting) {
            if (frame.deps.every((id) => accepted.has(id))) {
                accepted.set(frame.id, frame);
                progressed = true;
            }
            else
                still.push(frame);
        }
        waiting = still;
    }
    for (const frame of waiting)
        verdicts.set(frame.id, { verdict: "pending", reason: null });
    return { verdicts, accepted: [...accepted.values()] };
}
async function judgeVariant(corpus, kase, variant) {
    const report = { case: kase.id, variant: variant.name, crash: null, frames: [], ops: {}, state: null };
    const texts = variant.frames.map((b64) => Buffer.from(b64, "base64").toString("utf8"));
    const admitted = [];
    for (const text of texts)
        admitted.push(await admit(text, kase.profile));
    report.frames = admitted.map((a) => a.entry);
    let delivered;
    try {
        delivered = deliver(kase.replica, admitted);
    }
    catch {
        report.crash = "deliver";
        return report;
    }
    for (const [id, verdict] of delivered.verdicts)
        report.ops[id] = verdict;
    // What delivery decided is kept whatever happens after it.
    for (const frame of delivered.accepted)
        report.ops[frame.id] = { verdict: "accepted", reason: null };
    const schema = schemaFor(corpus, kase.profile);
    const decoders = kase.profile === "space" ? treehouseCommandDecoders("Treehouse.Space") : undefined;
    let ops = [];
    try {
        ops = carrierOpsToSemanticOps(delivered.accepted, {}, decoders);
    }
    catch {
        report.crash = "convert";
        return report;
    }
    // `materialize` judges and reduces in one call, and src/ offers no public way to run the
    // judging alone, so a throw inside it is named by its error where that says the stage
    // (`analyze`), and otherwise `materialize`: it may have come from judging or reduction.
    let projection;
    try {
        projection = materialize(schema, ops, undefined, null, kase.replica);
    }
    catch (error) {
        const judging = error instanceof V01UnvalidatedAuthorityError || error instanceof TreehouseDecoderProductError;
        report.crash = judging ? "analyze" : "materialize";
        return report;
    }
    const quarantined = new Set(projection.quarantine);
    for (const op of ops) {
        report.ops[op.id] = quarantined.has(op.id)
            ? { verdict: "quarantined", reason: projection.quarantineReasons.get(op.id) ?? null }
            : { verdict: "honoured", reason: null };
    }
    try {
        report.state = projectState(schema, projection.state);
    }
    catch {
        report.crash = "project";
    }
    return report;
}
async function main() {
    const [corpusPath, outPath] = process.argv.slice(2);
    if (corpusPath === undefined || outPath === undefined)
        throw new Error("usage: judge_differential_peer <corpus> <report>");
    const corpus = JSON.parse(readFileSync(corpusPath, "utf8"));
    writeFileSync(outPath, "");
    for (const kase of corpus.cases) {
        for (const variant of kase.variants) {
            let report;
            try {
                report = await judgeVariant(corpus, kase, variant);
            }
            catch {
                report = { case: kase.id, variant: variant.name, crash: "judge", frames: [], ops: {}, state: null };
            }
            appendFileSync(outPath, `${JSON.stringify(sortKeys(report))}\n`);
        }
    }
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
    await main();
