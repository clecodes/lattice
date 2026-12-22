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

/** JSON has no bigint: a tick is stored as the number an earlier client wrote, or as decimal text above it. */
function storedTick(tick: bigint): number | string {
  return tick <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(tick) : tick.toString();
}

/** Loading judges nothing: a value that is no tick is left for the judge, as before. */
function restoredTick(tick: bigint): bigint {
  return canonicalUint64Scalar(tick) ? tickBigInt(tick) : tick;
}

function restoreTicks(op: Op): Op {
  const authority = op.authority;
  if (authority?.type === "heartbeat" || authority?.type === "transfer") {
    return { ...op, authority: { ...authority, atTick: restoredTick(authority.atTick) } };
  }
  if (authority?.type === "succeed" && authority.proof?.mode === "legacy") {
    return { ...op, authority: { ...authority, proof: { ...authority.proof, atTick: restoredTick(authority.proof.atTick) } } };
  }
  if (authority?.type === "genesis" && authority.policies !== undefined) {
    const policies = Object.fromEntries(Object.entries(authority.policies).map(([role, policy]) =>
      [role, policy.mode === "legacy" ? { ...policy, dormantTicks: restoredTick(policy.dormantTicks) } : policy]));
    return { ...op, authority: { ...authority, policies } };
  }
  return op;
}

export function createJsonLocalOpLogStore(storage: LocalKeyValueStore, key: string): LocalOpLogStore {
  return {
    async load(): Promise<Op[]> {
      const raw = await storage.getItem(key);
      if (raw === null || raw === undefined || raw === "") return [];
      const ops = JSON.parse(raw) as unknown;
      if (!Array.isArray(ops)) throw new Error(`local op log ${key} is not an array`);
      return (ops as Op[]).map(restoreTicks);
    },

    async save(ops: Op[]): Promise<void> {
      await storage.setItem(key, JSON.stringify(ops, (_key, value: unknown) => typeof value === "bigint" ? storedTick(value) : value));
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
