import { integrate } from "./sync";
import { canonicalUint64Scalar, tickBigInt } from "./uint64";
/**
 * JSON has no bigint. A tick up to 2^53-1 is stored as the number an earlier client wrote. That
 * client compares ticks as numbers, so a larger one keeps its exact value as decimal text in
 * `<field>Exact`, and the field itself holds a bound with which that client only ever finds a
 * succession premature: -1 for a claim, 2^64 for evidence of activity or a dormancy period.
 */
const claimBound = -1;
const activityBound = 2 ** 64;
function storeTick(holder, field, bound) {
    const tick = holder[field];
    if (typeof tick !== "bigint")
        return holder;
    return tick <= BigInt(Number.MAX_SAFE_INTEGER)
        ? { ...holder, [field]: Number(tick) }
        : { ...holder, [field]: bound, [`${field}Exact`]: tick.toString() };
}
/** Loading judges nothing: a value that is no tick is left for the judge, as before. */
function restoreTick(holder, field) {
    const { [`${field}Exact`]: exact, ...rest } = holder;
    const held = exact ?? holder[field];
    return canonicalUint64Scalar(held) ? { ...rest, [field]: tickBigInt(held) } : holder;
}
/** Visits every tick an operation holds. */
function mapTicks(op, visit) {
    const authority = op.authority;
    if (authority?.type === "heartbeat" || authority?.type === "transfer") {
        return { ...op, authority: visit(authority, "atTick", activityBound) };
    }
    if (authority?.type === "succeed" && authority.proof?.mode === "legacy") {
        return { ...op, authority: { ...authority, proof: visit(authority.proof, "atTick", claimBound) } };
    }
    if (authority?.type === "genesis" && authority.policies !== undefined) {
        const policies = Object.fromEntries(Object.entries(authority.policies).map(([role, policy]) => [role, policy.mode === "legacy" ? visit(policy, "dormantTicks", activityBound) : policy]));
        return { ...op, authority: { ...authority, policies } };
    }
    return op;
}
/** The text a JSON local op log holds. Plain `JSON.stringify` cannot write an operation's ticks. */
export function localOpLogText(ops) {
    return JSON.stringify(ops.map((op) => mapTicks(op, storeTick)));
}
export function createJsonLocalOpLogStore(storage, key) {
    return {
        async load() {
            const raw = await storage.getItem(key);
            if (raw === null || raw === undefined || raw === "")
                return [];
            const ops = JSON.parse(raw);
            if (!Array.isArray(ops))
                throw new Error(`local op log ${key} is not an array`);
            return ops.map((op) => mapTicks(op, restoreTick));
        },
        async save(ops) {
            await storage.setItem(key, localOpLogText(ops));
        },
        async append(op) {
            const ops = integrate(await this.load(), [op]);
            await this.save(ops);
            return ops;
        },
    };
}
export function createJsonCarrierFrameStore(storage, key) {
    return {
        async load() {
            const raw = await storage.getItem(key);
            if (raw === null || raw === undefined || raw === "")
                return [];
            const frames = JSON.parse(raw);
            if (!Array.isArray(frames))
                throw new Error(`carrier frame store ${key} is not an array`);
            return frames;
        },
        async save(frames) {
            await storage.setItem(key, JSON.stringify(frames));
        },
        async append(frame) {
            const byId = new Map((await this.load()).map((existing) => [existing.id, existing]));
            if (!byId.has(frame.id))
                byId.set(frame.id, frame);
            const frames = [...byId.values()];
            await this.save(frames);
            return frames;
        },
    };
}
