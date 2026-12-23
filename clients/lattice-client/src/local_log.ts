import { integrate } from "./sync";
import type { CarrierOpFrame } from "./carrier";
import type { Op } from "./op";
import { canonicalUint64Scalar, tickBigInt } from "./uint64";

export interface LocalKeyValueStore {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(key: string, value: string): void | Promise<void>;
}

export interface LocalOpLogStore {
  load(): Promise<Op[]>;
  save(ops: Op[]): Promise<void>;
  append(op: Op): Promise<Op[]>;
}

export interface CarrierFrameStore {
  load(): Promise<CarrierOpFrame[]>;
  save(frames: CarrierOpFrame[]): Promise<void>;
  append(frame: CarrierOpFrame): Promise<CarrierOpFrame[]>;
}

/**
 * JSON has no bigint. A tick up to 2^53-1 is stored as the number an earlier client wrote. That
 * client compares ticks as numbers, so a larger one keeps its exact value as decimal text in
 * `<field>Exact`, and the field itself holds a bound with which that client only ever finds a
 * succession premature: -1 for a claim, 2^64 for evidence of activity or a dormancy period.
 */
const claimBound = -1;
const activityBound = 2 ** 64;

type TickField = "atTick" | "dormantTicks";
type TickHolder = { [field in TickField]?: unknown };

function storeTick<T extends TickHolder>(holder: T, field: TickField, bound: number): T {
  const tick = holder[field];
  if (typeof tick !== "bigint") return holder;
  return tick <= BigInt(Number.MAX_SAFE_INTEGER)
    ? { ...holder, [field]: Number(tick) }
    : { ...holder, [field]: bound, [`${field}Exact`]: tick.toString() };
}

/** Loading judges nothing: a value that is no tick is left for the judge, as before. */
function restoreTick<T extends TickHolder>(holder: T, field: TickField): T {
  const { [`${field}Exact`]: exact, ...rest } = holder as Record<string, unknown>;
  const held = exact ?? holder[field];
  return canonicalUint64Scalar(held) ? { ...rest, [field]: tickBigInt(held as string) } as T : holder;
}

/** Visits every tick an operation holds. */
function mapTicks(op: Op, visit: <T extends TickHolder>(holder: T, field: TickField, bound: number) => T): Op {
  const authority = op.authority;
  if (authority?.type === "heartbeat" || authority?.type === "transfer") {
    return { ...op, authority: visit(authority, "atTick", activityBound) };
  }
  if (authority?.type === "succeed" && authority.proof?.mode === "legacy") {
    return { ...op, authority: { ...authority, proof: visit(authority.proof, "atTick", claimBound) } };
  }
  if (authority?.type === "genesis" && authority.policies !== undefined) {
    const policies = Object.fromEntries(Object.entries(authority.policies).map(([role, policy]) =>
      [role, policy.mode === "legacy" ? visit(policy, "dormantTicks", activityBound) : policy]));
    return { ...op, authority: { ...authority, policies } };
  }
  return op;
}

/** The text a JSON local op log holds. Plain `JSON.stringify` cannot write an operation's ticks. */
export function localOpLogText(ops: readonly Op[]): string {
  return JSON.stringify(ops.map((op) => mapTicks(op, storeTick)));
}

export function createJsonLocalOpLogStore(storage: LocalKeyValueStore, key: string): LocalOpLogStore {
  return {
    async load(): Promise<Op[]> {
      const raw = await storage.getItem(key);
      if (raw === null || raw === undefined || raw === "") return [];
      const ops = JSON.parse(raw) as unknown;
      if (!Array.isArray(ops)) throw new Error(`local op log ${key} is not an array`);
      return (ops as Op[]).map((op) => mapTicks(op, restoreTick));
    },

    async save(ops: Op[]): Promise<void> {
      await storage.setItem(key, localOpLogText(ops));
    },

    async append(op: Op): Promise<Op[]> {
      const ops = integrate(await this.load(), [op]);
      await this.save(ops);
      return ops;
    },
  };
}

export function createJsonCarrierFrameStore(storage: LocalKeyValueStore, key: string): CarrierFrameStore {
  return {
    async load(): Promise<CarrierOpFrame[]> {
      const raw = await storage.getItem(key);
      if (raw === null || raw === undefined || raw === "") return [];
      const frames = JSON.parse(raw) as unknown;
      if (!Array.isArray(frames)) throw new Error(`carrier frame store ${key} is not an array`);
      return frames as CarrierOpFrame[];
    },

    async save(frames: CarrierOpFrame[]): Promise<void> {
      await storage.setItem(key, JSON.stringify(frames));
    },

    async append(frame: CarrierOpFrame): Promise<CarrierOpFrame[]> {
      const byId = new Map((await this.load()).map((existing) => [existing.id, existing]));
      if (!byId.has(frame.id)) byId.set(frame.id, frame);
      const frames = [...byId.values()];
      await this.save(frames);
      return frames;
    },
  };
}
