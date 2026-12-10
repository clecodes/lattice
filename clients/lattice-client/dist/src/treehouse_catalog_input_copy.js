import { diag } from "./diag";
import { CATALOG_RAW_NODE_LIMIT, CATALOG_RAW_STRING_LIMIT, CATALOG_RAW_EVIDENCE_DEPTH_LIMIT } from "./treehouse_catalog_raw_bounds";
function malformed() { const e = new Error("malformed_catalog"); diag("input_copy:malformed", e); throw e; }
export class CatalogInputResourceError extends Error {
}
const metricBits = BigInt(Math.ceil(Math.log2(Math.max(CATALOG_RAW_NODE_LIMIT, CATALOG_RAW_STRING_LIMIT) + 2)));
const metricMask = (1n << metricBits) - 1n;
function summary(nodes, bytes, depth) {
    return nodes < 1024 && bytes < 1024 && depth < 256 ? nodes * 256 + depth + bytes * 262144 :
        BigInt(nodes) | (BigInt(bytes) << metricBits) | (BigInt(depth) << (2n * metricBits));
}
const nodeCount = (v) => typeof v === "number" ? Math.floor(v / 256) % 1024 : Number(v & metricMask);
const stringCount = (v) => typeof v === "number" ? Math.floor(v / 262144) : Number((v >> metricBits) & metricMask);
const containerDepth = (v) => typeof v === "number" ? v % 256 : Number(v >> (2n * metricBits));
class CaptureMemo {
    buckets = [new WeakMap()];
    longStrings = [];
    nextLongString = 0;
    entries = 0;
    get(value) {
        for (let index = this.buckets.length - 1; index >= 0; index--) {
            const found = this.buckets[index].get(value);
            if (found !== undefined)
                return found;
        }
        return undefined;
    }
    byteLength(value) {
        // Keep at most four values, with pairwise distinguishing positions. Comparing
        // whole cached strings first would rescan common prefixes on every alternation.
        // Misses still scan; this is an optimization, never an additional input limit.
        if (value.length < 1024 || value.length > CATALOG_RAW_STRING_LIMIT)
            return stringBytes(value);
        for (const entry of this.longStrings) {
            if (value.length === entry.value.length &&
                entry.guards.every(guard => guard === undefined || value.charCodeAt(guard.index) === guard.code) &&
                value === entry.value)
                return entry.bytes;
        }
        const bytes = stringBytes(value);
        const added = { value, bytes, guards: [] };
        for (let slot = 0; slot < this.longStrings.length; slot++) {
            if (slot === this.nextLongString)
                continue;
            const entry = this.longStrings[slot];
            entry.guards[this.nextLongString] = undefined;
            if (value.length !== entry.value.length)
                continue;
            // A cache miss is distinct from every retained entry. Store the first
            // mismatch once, wherever it occurs, rather than relying on fixed samples.
            let index = 0;
            while (value.charCodeAt(index) === entry.value.charCodeAt(index))
                index++;
            added.guards[slot] = { index, code: value.charCodeAt(index) };
            entry.guards[this.nextLongString] = { index, code: entry.value.charCodeAt(index) };
        }
        this.longStrings[this.nextLongString] = added;
        this.nextLongString = (this.nextLongString + 1) % 4;
        return bytes;
    }
    add(value, metrics) {
        if (this.entries === 1_000_000) {
            this.buckets.push(new WeakMap());
            this.entries = 0;
        }
        this.buckets[this.buckets.length - 1].set(value, metrics);
        this.entries++;
    }
}
// Count UTF-8 bytes without allocating an input-sized Uint8Array. Lone
// surrogates cost the encoder's replacement bytes; validation still owns refusal.
function stringBytes(value) {
    if (value.length > CATALOG_RAW_STRING_LIMIT)
        return CATALOG_RAW_STRING_LIMIT + 1;
    let bytes = 0;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code < 0x80)
            bytes++;
        else if (code < 0x800)
            bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length &&
            value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) {
            bytes += 4;
            index++;
        }
        else
            bytes += 3;
        if (bytes > CATALOG_RAW_STRING_LIMIT)
            return CATALOG_RAW_STRING_LIMIT + 1;
    }
    return bytes;
}
function exhaust(budget) {
    const error = new CatalogInputResourceError();
    diag("input_copy:exhaust", error, JSON.stringify({ n: budget.nodes, b: budget.bytes }));
    budget.failure = error;
    throw error;
}
class CaptureFrame {
    owner;
    visible;
    depth;
    incomingRoot;
    values;
    json = false;
    nodes = 1;
    bytes = 0;
    height = 0;
    activate = false;
    constructor(owner, visible, depth, incomingRoot, budget, memo) {
        this.owner = owner;
        this.visible = visible;
        this.depth = depth;
        this.incomingRoot = incomingRoot;
        this.values = children(owner, this, budget, memo);
    }
}
function charge(budget, nodes, bytes) {
    budget.nodes += nodes;
    budget.bytes += bytes;
    if (budget.nodes > CATALOG_RAW_NODE_LIMIT || budget.bytes > CATALOG_RAW_STRING_LIMIT)
        exhaust(budget);
}
function add(frame, nodes, bytes, height = 0) {
    frame.nodes = Math.min(CATALOG_RAW_NODE_LIMIT + 1, frame.nodes + nodes);
    frame.bytes = Math.min(CATALOG_RAW_STRING_LIMIT + 1, frame.bytes + bytes);
    frame.height = Math.min(CATALOG_RAW_EVIDENCE_DEPTH_LIMIT, Math.max(frame.height, height));
}
function* children(value, frame, budget, memo) {
    const array = Array.isArray(value);
    let keys;
    try {
        keys = Reflect.ownKeys(value);
    }
    catch (error) {
        diag("input_copy:ownKeys:catch(121)", error);
        if (!array || !(error instanceof RangeError))
            throw error;
        // Preserve the operator-approved engine-ceiling exception. This early
        // capture failure is not reclassified as a later resource observation.
        const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
        if (!Number.isSafeInteger(length) || length < 0 || length > CATALOG_RAW_NODE_LIMIT)
            malformed();
        if (Object.getOwnPropertySymbols(value).length !== 0)
            malformed();
        for (const key of Object.keys(value)) {
            const index = Number(key);
            if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key)
                malformed();
        }
        for (let index = 0; index < length; index++) {
            const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
            if (descriptor === undefined)
                continue;
            if (!Object.hasOwn(descriptor, "value"))
                malformed();
            frame.activate = false;
            frame.json = descriptor.enumerable === true;
            yield descriptor.value;
        }
        return;
    }
    for (const key of keys) {
        if (array && key === "length")
            continue;
        if (typeof key !== "string")
            malformed();
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
            malformed();
        const index = array && budget !== undefined ? Number(key) : 0;
        frame.activate = frame.incomingRoot && key === "incoming";
        frame.json = budget !== undefined && descriptor.enumerable === true && (!array ||
            (Number.isInteger(index) && index >= 0 && index < 4294967295 && String(index) === key));
        if (budget !== undefined && frame.json && !array) {
            const bytes = memo.byteLength(key);
            add(frame, 1, bytes);
            if (frame.visible)
                charge(budget, 1, bytes);
        }
        yield descriptor.value;
    }
}
export function copyCatalogInput(input, evidenceBounds) {
    const budget = evidenceBounds !== undefined ? { nodes: 0, bytes: 0 } : undefined;
    try {
        return capture(input, evidenceBounds, budget);
    }
    catch (error) {
        diag("input_copy:copyCatalogInput:catch(168)", error);
        // Caller metadata may throw an error from another capture. Only this
        // walk's own measured overflow can change the owner's refusal priority.
        if (error instanceof CatalogInputResourceError && error !== budget?.failure)
            malformed();
        throw error;
    }
}
function capture(input, evidenceBounds, budget) {
    const pending = [{ values: [input].values(), json: true, visible: evidenceBounds === "snapshot", depth: -1, nodes: 0, bytes: 0, height: 0, activate: false, incomingRoot: false }];
    const active = new WeakSet(), memo = new CaptureMemo();
    while (pending.length > 0) {
        const current = pending[pending.length - 1], next = current.values.next();
        if (next.done) {
            if (current.owner !== undefined) {
                active.delete(current.owner);
                const metrics = budget === undefined ? 0 : summary(current.nodes, current.bytes, current.height);
                memo.add(current.owner, metrics);
                const parent = pending[pending.length - 2];
                if (budget !== undefined && parent.json)
                    add(parent, current.nodes, current.bytes, current.height + 1);
            }
            pending.pop();
            continue;
        }
        const value = next.value, visible = current.activate || (current.visible && current.json);
        if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
            if (budget !== undefined && current.json) {
                const bytes = typeof value === "string" ? memo.byteLength(value) : 0;
                add(current, 1, bytes);
                if (visible)
                    charge(budget, 1, bytes);
            }
            continue;
        }
        if (typeof value !== "object" || active.has(value))
            malformed();
        const cached = memo.get(value);
        if (cached !== undefined) {
            if (budget !== undefined && current.json) {
                const nodes = nodeCount(cached), bytes = stringCount(cached), height = containerDepth(cached);
                add(current, nodes, bytes, height + 1);
                if (visible) {
                    if ((current.activate ? 0 : current.depth + 1) + height >= CATALOG_RAW_EVIDENCE_DEPTH_LIMIT)
                        exhaust(budget);
                    charge(budget, nodes, bytes);
                }
            }
            continue;
        }
        if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
            malformed();
        const depth = visible && !current.activate ? current.depth + 1 : 0;
        if (budget !== undefined && visible) {
            if (depth >= CATALOG_RAW_EVIDENCE_DEPTH_LIMIT)
                exhaust(budget);
            charge(budget, 1, 0);
        }
        const frame = new CaptureFrame(value, visible, depth, evidenceBounds === "incoming" && value === input, budget, memo);
        active.add(value);
        pending.push(frame);
    }
    return structuredClone(input);
}
