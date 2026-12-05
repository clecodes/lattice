import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
export function hashEvidenceFile(path) {
    const fd = openSync(path, "r"), hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
    try {
        for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer))
            hash.update(buffer.subarray(0, count));
    }
    finally {
        closeSync(fd);
    }
    return hash.digest("hex");
}
// Diagnostic JSON values only: no toJSON calls or silent conversion of foreign
// objects. A reference is issued only after the complete file has been closed.
export function writeJsonEvidence(path, value) {
    const fd = openSync(path, "wx"), hash = createHash("sha256"), active = new WeakSet();
    let bytes = 0;
    const append = (text) => {
        const chunk = Buffer.from(text);
        for (let offset = 0; offset < chunk.length;) {
            const written = writeSync(fd, chunk, offset, chunk.length - offset);
            if (written <= 0)
                throw new Error("JSON evidence write made no progress");
            offset += written;
        }
        hash.update(chunk);
        bytes += chunk.length;
    };
    const string = (text) => {
        append('"');
        for (let start = 0; start < text.length;) {
            let end = Math.min(start + 8192, text.length);
            const last = text.charCodeAt(end - 1), next = text.charCodeAt(end);
            if (end < text.length && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
                end--;
            append(JSON.stringify(text.slice(start, end)).slice(1, -1));
            start = end;
        }
        append('"');
    };
    const walk = (item, depth) => {
        if (depth > 256)
            throw new Error("JSON diagnostic nesting exceeds 256");
        if (item === null) {
            append("null");
            return;
        }
        if (typeof item === "string") {
            string(item);
            return;
        }
        if (typeof item === "boolean") {
            append(String(item));
            return;
        }
        if (typeof item === "number" && Number.isFinite(item)) {
            append(Object.is(item, -0) ? "-0" : String(item));
            return;
        }
        if (typeof item !== "object")
            throw new Error("Non-JSON diagnostic value");
        if (active.has(item))
            throw new Error("Cyclic diagnostic value");
        const proto = Object.getPrototypeOf(item);
        if (!Array.isArray(item) && proto !== Object.prototype && proto !== null)
            throw new Error("Foreign diagnostic object");
        if (Object.getOwnPropertySymbols(item).length > 0)
            throw new Error("Symbol diagnostic field");
        active.add(item);
        try {
            if (Array.isArray(item)) {
                append("[");
                for (let i = 0; i < item.length; i++) {
                    const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
                    if (descriptor === undefined || !("value" in descriptor))
                        throw new Error("Non-data diagnostic array entry");
                    if (i > 0)
                        append(",");
                    walk(descriptor.value, depth + 1);
                }
                append("]");
            }
            else {
                append("{");
                let first = true;
                for (const key of Object.keys(item)) {
                    const descriptor = Object.getOwnPropertyDescriptor(item, key);
                    if (descriptor === undefined || !("value" in descriptor))
                        throw new Error("Non-data diagnostic field");
                    if (!first)
                        append(",");
                    first = false;
                    string(key);
                    append(":");
                    walk(descriptor.value, depth + 1);
                }
                append("}");
            }
        }
        finally {
            active.delete(item);
        }
    };
    try {
        walk(value, 0);
    }
    finally {
        closeSync(fd);
    }
    return { path, bytes, sha256: hash.digest("hex") };
}
