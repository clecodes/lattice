// TypeScript side of the differential judge check (plan 767).
//
// Usage: tsx test/support/judge_differential_peer.ts <corpus.json> <report.jsonl>
//
// The BEAM writes the corpus and judges it. This peer judges the same bytes with the
// production TypeScript stages and appends one JSON Lines report line per case variant, as
// it goes, so a crash loses one case and not the run. Each frame is the base64 of the exact
// JSON text of one frame; it is parsed here with `JSON.parse`, so nothing crosses the
// boundary already decoded.
//
// The projection functions are exported so a test can check them directly; `main` runs only
// when this file is the entry point.
import {appendFileSync, readFileSync, writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
import {
  carrierOpsToSemanticOps,
  decodeCarrierCommandJudgeFrame,
  decodeCarrierOpFrame,
  materialize,
  treehouseCommandDecoders,
  treehouseSpaceSchema,
  verifyCarrierOp,
  verifyEd25519,
} from "../../src/index";
import type {CarrierOpFrame, Op, ReplicaSchema} from "../../src/index";

interface Variant {name: string; frames: string[]}
interface Case {id: string; class: string; profile: string; replica: string; variants: Variant[]}
interface Corpus {format: number; profiles: Record<string, {schema: ReplicaSchema | null}>; cases: Case[]}

interface FrameEntry {parse: boolean; admit: boolean; authentic: boolean | null; id: string | null}
interface Verdict {verdict: string; reason: string | null}
interface Report {
  case: string;
  variant: string;
  crash: string | null;
  frames: FrameEntry[];
  ops: Record<string, Verdict>;
  state: {digest: string; fields: Record<string, string>} | null;
}

const verifier = {
  verify: async (author: string, bytes: Uint8Array, signature: Uint8Array): Promise<boolean> =>
    verifyEd25519(signature, bytes, Buffer.from(author, "base64")),
};

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const hex = (text: string): string => Buffer.from(text, "utf8").toString("hex");
const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Typed tree of a value, the same shape the BEAM projection emits. A string is the hex
// of its UTF-8 bytes, a number or bigint is decimal text. `undefined` (no value at all) is
// `absent` and `null` is `nil`: the two hash differently, as on the BEAM.
export function tree(value: unknown): unknown {
  if (value === undefined) return ["absent"];
  if (value === null) return ["a", "nil"];
  if (typeof value === "boolean") return ["a", String(value)];
  if (typeof value === "number" || typeof value === "bigint") return ["i", String(value)];
  if (typeof value === "string") return ["b", hex(value)];
  if (Array.isArray(value)) return ["l", value.map(tree)];
  if (value instanceof Set) return ["s", [...value].map(tree).sort((a, b) => compareCodePoints(JSON.stringify(a), JSON.stringify(b)))];
  if (value instanceof Map) {
    const pairs = [...value].map(([k, v]) => [tree(k), tree(v)] as const);
    return ["m", pairs.sort((a, b) => compareCodePoints(JSON.stringify(a[0]), JSON.stringify(b[0])))];
  }
  if (typeof value === "object") {
    const pairs = Object.entries(value as Record<string, unknown>).map(([k, v]) => [tree(k), tree(v)] as const);
    return ["m", pairs.sort((a, b) => compareCodePoints(JSON.stringify(a[0]), JSON.stringify(b[0])))];
  }
  return ["x", String(value)];
}

export const digest = (value: unknown): string => sha256Hex(JSON.stringify(value));

// A holder is a public key: the materialized value is base64 text, compared as bytes.
function holderTree(value: unknown, keyBytes?: number): unknown {
  if (typeof value !== "string") return tree(value);
  const bytes = Buffer.from(value, "base64");
  if (keyBytes !== undefined && bytes.length !== keyBytes) return tree(value);
  return bytes.toString("base64") === value ? ["b", bytes.toString("hex")] : tree(value);
}

export function projectState(schema: ReplicaSchema, state: Record<string, unknown>) {
  const fields: Record<string, string> = {};
  for (const [name, spec] of Object.entries(schema.fields)) {
    const {authority, gatedBy} = spec as {authority?: string; gatedBy?: string};
    // A field missing from the state reads as `undefined`, which projects as `absent`.
    const value = Object.hasOwn(state, name) ? state[name] : undefined;
    if (authority !== undefined) fields[`holder:${authority}`] = digest(holderTree(value));
    // A gated field may hold a public key (compared as bytes) or ordinary text: only a
    // canonical base64 string that decodes to exactly 32 bytes is a key.
    else if (gatedBy !== undefined) fields[name] = digest(holderTree(value, 32));
    else fields[name] = digest(tree(value));
  }
  const sorted = Object.keys(fields).sort(compareCodePoints).map((k) => [k, fields[k]]);
  return {digest: digest(sorted), fields};
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as object).sort(compareCodePoints).map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]));
  }
  return value;
}

function schemaFor(corpus: Corpus, profile: string): ReplicaSchema {
  if (profile === "space") return treehouseSpaceSchema;
  const schema = corpus.profiles[profile]?.schema;
  if (schema === null || schema === undefined) throw new Error(`no schema for profile ${profile}`);
  return schema;
}

interface Admitted {entry: FrameEntry; frame: CarrierOpFrame | null}

async function admit(text: string, profile: string): Promise<Admitted> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {entry: {parse: false, admit: false, authentic: null, id: null}, frame: null};
  }
  let frame: CarrierOpFrame;
  try {
    frame = profile === "space" ? decodeCarrierCommandJudgeFrame(parsed) : decodeCarrierOpFrame(parsed);
  } catch {
    return {entry: {parse: true, admit: false, authentic: null, id: null}, frame: null};
  }
  let authentic = false;
  try {
    authentic = (await verifyCarrierOp(frame, verifier)).valid;
  } catch {
    authentic = false;
  }
  return {entry: {parse: true, admit: true, authentic, id: frame.id}, frame};
}

// Mirrors the BEAM log: frames for another replica are rejected, a bad signature is
// structurally quarantined, and a frame whose dependencies never arrive stays pending.
function deliver(replica: string, admitted: Admitted[]) {
  const verdicts = new Map<string, Verdict>();
  const accepted = new Map<string, CarrierOpFrame>();
  let waiting: CarrierOpFrame[] = [];
  const seen = new Set<string>();
  for (const {entry, frame} of admitted) {
    if (frame === null || seen.has(frame.id)) continue;
    seen.add(frame.id);
    if (frame.replica !== replica) verdicts.set(frame.id, {verdict: "rejected", reason: "wrong_replica"});
    else if (entry.authentic !== true) verdicts.set(frame.id, {verdict: "quarantined", reason: "bad_signature"});
    else waiting.push(frame);
  }
  let progressed = true;
  while (progressed) {
    progressed = false;
    const still: CarrierOpFrame[] = [];
    for (const frame of waiting) {
      if (frame.deps.every((id) => accepted.has(id))) {
        accepted.set(frame.id, frame);
        progressed = true;
      } else still.push(frame);
    }
    waiting = still;
  }
  for (const frame of waiting) verdicts.set(frame.id, {verdict: "pending", reason: null});
  return {verdicts, accepted: [...accepted.values()]};
}

async function judgeVariant(corpus: Corpus, kase: Case, variant: Variant): Promise<Report> {
  const report: Report = {case: kase.id, variant: variant.name, crash: null, frames: [], ops: {}, state: null};
  const texts = variant.frames.map((b64) => Buffer.from(b64, "base64").toString("utf8"));
  const admitted: Admitted[] = [];
  for (const text of texts) admitted.push(await admit(text, kase.profile));
  report.frames = admitted.map((a) => a.entry);

  let delivered: ReturnType<typeof deliver>;
  try {
    delivered = deliver(kase.replica, admitted);
  } catch {
    report.crash = "deliver";
    return report;
  }
  for (const [id, verdict] of delivered.verdicts) report.ops[id] = verdict;

  const schema = schemaFor(corpus, kase.profile);
  const decoders = kase.profile === "space" ? treehouseCommandDecoders("Treehouse.Space") : undefined;
  let ops: Op[] = [];
  let projection: ReturnType<typeof materialize>;
  try {
    ops = carrierOpsToSemanticOps(delivered.accepted, {}, decoders);
    projection = materialize(schema, ops, undefined, null, kase.replica);
  } catch {
    report.crash = "analyze";
    return report;
  }
  const quarantined = new Set(projection.quarantine);
  for (const op of ops) {
    report.ops[op.id] = quarantined.has(op.id)
      ? {verdict: "quarantined", reason: projection.quarantineReasons.get(op.id) ?? null}
      : {verdict: "honoured", reason: null};
  }
  try {
    report.state = projectState(schema, projection.state);
  } catch {
    report.crash = "state";
  }
  return report;
}

async function main(): Promise<void> {
  const [corpusPath, outPath] = process.argv.slice(2);
  if (corpusPath === undefined || outPath === undefined) throw new Error("usage: judge_differential_peer <corpus> <report>");
  const corpus = JSON.parse(readFileSync(corpusPath, "utf8")) as Corpus;
  writeFileSync(outPath, "");
  for (const kase of corpus.cases) {
    for (const variant of kase.variants) {
      let report: Report;
      try {
        report = await judgeVariant(corpus, kase, variant);
      } catch {
        report = {case: kase.id, variant: variant.name, crash: "judge", frames: [], ops: {}, state: null};
      }
      appendFileSync(outPath, `${JSON.stringify(sortKeys(report))}\n`);
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
