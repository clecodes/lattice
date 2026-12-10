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
  state: Record<string, unknown> | null;
}

const verifier = {
  verify: async (author: string, bytes: Uint8Array, signature: Uint8Array): Promise<boolean> =>
    verifyEd25519(signature, bytes, Buffer.from(author, "base64")),
};

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const hex = (text: string): string => Buffer.from(text, "utf8").toString("hex");
const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Typed tree of a value, the same shape the BEAM projection emits. A string is the hex
// of its UTF-8 bytes, a number or bigint is decimal text, `null` is `nil`.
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

// Representation table, TypeScript side. Each entry changes only the form in which this
// runtime holds a value, never which value it holds. Every other state key passes through
// under its own name, so a field only one runtime has shows as a difference.
export const representation = {
  // TypeScript keeps a role's holder in the state, under the schema's authority field; the
  // BEAM keeps it in its authority analysis. Both emit it as `holder:<role>`. Where the
  // holder is kept, not who it is.
  holderKey: (role: string): string => `holder:${role}`,
  // TypeScript carries a public key as base64 text, the BEAM as its raw bytes. In an
  // authority or gated field only, a canonical base64 string that decodes to exactly this
  // many bytes is a key and is projected as those bytes; any other string stays text.
  keyBytes: 32,
} as const;

function keyTree(value: unknown): unknown {
  if (typeof value !== "string") return tree(value);
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== representation.keyBytes || bytes.toString("base64") !== value) return tree(value);
  return ["b", bytes.toString("hex")];
}

// The state projection: every key of the materialized state, as a typed tree. The schema
// is consulted only for the representation table; it filters nothing. A key whose value is
// `undefined` holds nothing and is left out, as a missing key is on the BEAM.
export function projectState(schema: ReplicaSchema, state: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(state)) {
    if (value === undefined) continue;
    const spec = schema.fields[name] as {authority?: string; gatedBy?: string} | undefined;
    if (spec?.authority !== undefined) fields[representation.holderKey(spec.authority)] = keyTree(value);
    else if (spec?.gatedBy !== undefined) fields[name] = keyTree(value);
    else fields[name] = tree(value);
  }
  return fields;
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
