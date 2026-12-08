import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { carrierOpsToSemanticOps, decodeTreehouseJoinRequest, observeTreehouse, treehouseCommandDecoders } from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import type { AdminCeremony } from "../../src/session/ceremony/admin_saga";
import type { MessageView } from "../../src/session/projections/thread_timeline";
import { defaultJoinerRealm } from "../../src/session/ceremony/offer_routes";
import { pubkeyFingerprint } from "../../src/session/key_check";
import type { TreehouseSession } from "../../src/session/session";
import { authorAs, rootCap } from "./authoring";
import { drive, FaultPlan, launchAdmin, launchJoiner, observeRelay, pause, PhoneDisks, POOL_SIZE, poolIdentity, slotSeed } from "./ceremony_harness";
import type { AdminPhone, CeremonyEnv, JoinerPhone } from "./ceremony_harness";
import { buildGroup, testIdentity } from "./group_fixture";
import type { TestIdentity } from "./group_fixture";
import { connectAs, startLocalRelay } from "./local_relay";

// Row 700 (demo scaffolding; Core tier, loopback only): seeds a 9 to 15 person Treehouse group on a local BEAM
// relay so one evaluator sees a populated group. Every member joins through the real invitation ceremony (join
// request, offer, acceptance) between a joiner phone and the admin phone, over the same sagas the app runs; the
// activity afterwards (posts, an edit, a deletion, a removal) goes through the same session commands. Nothing is
// sent to any public relay, no seed is printed, and every petname carries a "(scripted)" suffix.
//
//   npm run demo:seed-group -- --members 12
//   --members N        group size including the admin, 3 to 15 (default 12)
//   --seed <text>      deterministic petnames and message text; keys still come from secure randomness
//   --keep             leave the relay and the admin side running (Ctrl-C stops them), see below
//   --join-request <t> needs --keep: a join request copied from the app on a Simulator; its key is admitted to the
//                      relay manifest and the admin side then offers it an invitation (paste the acceptance back)
//
// From the repo root, once: `MIX_ENV=test ~/.asdf/shims/mix compile`. Without --keep the relay stops on exit.

export interface SeedOptions {
  members: number;
  seed: string;
  keep: boolean;
  joinRequest: string | null;
}

/** What every member must agree on about one message: lineage, author, winning text, edit and removal state, standing. */
export interface SharedMessage {
  root: string;
  latest: string;
  author: string;
  text: string;
  edited: boolean;
  removed: string | null;
  standing: string;
}

export interface MemberView {
  name: string;
  pubkey: string;
  /** Root ids of the thread's messages in timeline order (placeholders included). */
  order: string[];
  /** The thread's messages in timeline order, as this member's session renders them (placeholders included). */
  messages: SharedMessage[];
  roster: string[];
  edits: number;
  deletions: number;
  unread: number;
}

/** Petnames are device-local: a phone that joins later sees "Key check <fingerprint>" until it names the key itself. */
export interface LegendEntry {
  pubkey: string;
  keyCheck: string;
  name: string;
  removed: boolean;
}

export interface SeedReport {
  seeded: number;
  members: number;
  removed: number;
  threads: number;
  postsVisible: number;
  edits: number;
  deletions: number;
  quarantined: { id: string; reason: string }[];
  opsSpace: number;
  opsThread: number;
  removedAttempt: { ok: boolean; reason: string | null };
  /** Thread ops on the relay authored by the removed key: just before its post attempt, and after the final sync. */
  removedOnRelay: { before: number; after: number };
  /** Ops the removed member's own session held for the thread: just before its post attempt, and just after. */
  removedHeld: { before: number; after: number };
  wallMs: number;
  /** The final full judge of the largest replica alone (named by `judgedReplica`). */
  judgeMs: number;
  judgedReplica: "space" | "thread";
  judgeSpaceMs: number;
  judgeThreadMs: number;
  /** One view per current (not removed) member, after the final sync. */
  views: MemberView[];
  /** Every seeded member's scripted name and the key check the app shows for a key it has no name for. */
  legend: LegendEntry[];
  adminUnread: number;
}

const ADJECTIVES = ["Quiet", "Brisk", "Amber", "Mossy", "Lucky", "Gentle", "Rapid", "Sunny", "Hazel", "Plucky", "Windy", "Cobalt", "Tidy", "Merry", "Steady", "Bold"];
const ANIMALS = ["Heron", "Otter", "Finch", "Badger", "Marten", "Wren", "Lynx", "Newt", "Swift", "Vole", "Stoat", "Crane", "Hare", "Tern", "Mole", "Robin"];
const LINES = ["Morning all", "Anyone seen the notes", "Count me in", "Thanks for setting this up", "Back after lunch", "Saturday works for me", "Agreed", "I can bring chairs"];

/** A command-line or option value the script refuses (thrown before any relay starts). */
export class SeedArgumentError extends Error {}

/** A session or ceremony step that returned a refusal. */
export class SeedRefusal extends Error {
  constructor(
    readonly step: string,
    readonly reason: string,
  ) {
    super(`${step} refused: ${reason}`);
  }
}

/** A wait that ran out of attempts. */
export class SeedTimeout extends Error {}

/** The caller's abort signal fired (a test that timed out, for one): the run stopped its phones and relay. */
export class SeedAborted extends Error {}

/** An input line over the reader's limit. */
export class InputLineTooLong extends Error {
  constructor(readonly max: number) {
    super(`an input line longer than ${max} characters`);
  }
}

const VALUE_FLAGS = new Set(["--members", "--seed", "--join-request"]);

/** Strict: an unknown or repeated flag, a flag without its value, or --join-request without --keep is refused. */
export function parseSeedArgs(argv: string[]): SeedOptions {
  const values = new Map<string, string>();
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--keep") {
      if (keep) throw new SeedArgumentError("--keep given twice");
      keep = true;
    } else if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new SeedArgumentError(`${arg} needs a value`);
      if (values.has(arg)) throw new SeedArgumentError(`${arg} given twice`);
      values.set(arg, value);
      i++;
    } else throw new SeedArgumentError(`unknown argument ${JSON.stringify(arg.slice(0, 40))} (flags: --members N, --seed <text>, --keep, --join-request <text>)`);
  }
  const rawMembers = values.get("--members") ?? "12";
  if (!/^[0-9]{1,2}$/.test(rawMembers)) throw new SeedArgumentError("--members must be a whole number from 3 to 15");
  const joinRequest = values.get("--join-request") ?? null;
  if (joinRequest !== null && !keep) throw new SeedArgumentError("--join-request needs --keep (the admin side must stay up for the acceptance)");
  return validateSeedOptions({ members: Number(rawMembers), seed: values.get("--seed") ?? "treehouse", keep, joinRequest });
}

/** The same limits for a direct seedGroup call as for the command line. */
export function validateSeedOptions(options: SeedOptions): SeedOptions {
  const { members } = options;
  if (!Number.isInteger(members) || members < 3 || members > 15) throw new SeedArgumentError("--members must be a whole number from 3 to 15");
  if (members > POOL_SIZE) throw new SeedArgumentError("the joiner pool is smaller than --members");
  if (options.joinRequest !== null && !options.keep) throw new SeedArgumentError("--join-request needs --keep (the admin side must stay up for the acceptance)");
  if (options.joinRequest !== null && options.joinRequest.trim() === "") throw new SeedArgumentError("--join-request needs a non-empty join request");
  return options;
}

const digest = (seed: string, tag: string) => createHash("sha256").update(`${seed}:${tag}`).digest().readUInt32BE(0);

/** Distinct, deterministic petnames: a seed-chosen rotation of the animal list, a seed-chosen adjective. */
export function scriptedNames(seed: string, count: number): string[] {
  const animal = digest(seed, "animal");
  const adjective = digest(seed, "adjective");
  return Array.from({ length: count }, (_, i) => `${ADJECTIVES[(adjective + i * 5) % ADJECTIVES.length]} ${ANIMALS[(animal + i) % ANIMALS.length]} (scripted)`);
}

const line = (seed: string, who: number, round: number) => `${LINES[digest(seed, `line:${who}:${round}`) % LINES.length]} (scripted ${who}.${round})`;

function must<T>(outcome: { ok: true; value: T } | { ok: false; reason: string }, what: string): T {
  if (!outcome.ok) throw new SeedRefusal(what, outcome.reason);
  return outcome.value;
}

async function startEnv(extra: TestIdentity[]): Promise<CeremonyEnv> {
  const group = await buildGroup({ members: 0 });
  const observer = testIdentity("observer");
  const pool = Array.from({ length: POOL_SIZE }, (_, i) => poolIdentity(i));
  const relay = await startLocalRelay(group, [group.admin, observer, ...pool, ...extra]);
  let next = 0;
  return {
    group,
    relay,
    observer,
    routes: relay.routes.map((r) => ({ ...r, product: r.replica === group.space.replica ? ("Treehouse.Space" as const) : ("Treehouse.Thread" as const) })),
    takeSlot() {
      if (next >= POOL_SIZE) throw new Error("joiner pool exhausted");
      return next++;
    },
    slotsUsed: () => next,
    stop: () => relay.kill(),
  };
}

async function waitDelivered(session: TreehouseSession, thread: string, id: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await session.syncNow();
    const message = session.read().timelines[thread]?.messages.find((m) => m.id === id || m.ref.latest === id);
    if (message?.delivery === "on_relay") return;
    await pause(100);
  }
  throw new Error("an operation never reached on_relay");
}

async function postAwait(session: TreehouseSession, thread: string, text: string): Promise<string> {
  const posted = must(await session.postMessage(thread, text), "post");
  await waitDelivered(session, thread, posted.id);
  return posted.id;
}

/** Syncs the authoring session until an observer pull of the relay log holds `id` (a dropped feed or nudge is retried). */
async function onRelay(env: CeremonyEnv, author: TreehouseSession, id: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await author.syncNow();
    if ((await observeRelay(env, env.group.admin.pubkey)).threadFrames.some((f) => f.id === id)) return;
    await pause(150);
  }
  throw new Error("an operation never reached the relay log");
}

/** The fields every member must agree on, from one session's timeline. */
export function sharedMessages(messages: readonly MessageView[]): SharedMessage[] {
  return messages.map((m) => ({ root: m.ref.root, latest: m.ref.latest, author: m.author, text: m.text, edited: m.edited, removed: m.removed, standing: m.standing }));
}

export type Disagreement = { kind: "member_differs"; member: string } | { kind: "roster_differs" } | { kind: "observer_differs" };

/** What the remaining members are checked against. */
export interface ConvergenceOracle {
  /** The keys the script knows must be current: every seeded member but the removed one. */
  expectedRoster: readonly string[];
  /** The observer's own judgment of the Space (lattice-client over a fresh relay pull): its current member keys. */
  judgedRoster: readonly string[];
  /** The observer's own judgment of the Thread: its live posts in order. */
  judgedPosts: readonly { id: string; author: string; text: unknown }[];
  /** The observer's own judgment of the Thread: the author of every unquarantined post op by its id, deleted posts included. */
  judgedAuthors: Readonly<Record<string, string>>;
}

const sorted = (keys: readonly string[]) => JSON.stringify([...keys].sort());

/**
 * Null when every view renders the same thread (same messages in the same order, with the same author, text,
 * edit, removal and standing, and the same roster), that roster is exactly the expected one, and both the roster
 * and the live messages match the observer's independent judgment; otherwise which check failed.
 */
export function viewsDisagree(views: readonly MemberView[], oracle: ConvergenceOracle): Disagreement | null {
  const first = views[0];
  if (!first) return { kind: "observer_differs" };
  const key = (v: MemberView) => JSON.stringify([v.messages, v.roster]);
  for (const view of views) if (key(view) !== key(first)) return { kind: "member_differs", member: view.name };
  if (sorted(first.roster) !== sorted(oracle.expectedRoster)) return { kind: "roster_differs" };
  if (sorted(oracle.judgedRoster) !== sorted(oracle.expectedRoster)) return { kind: "observer_differs" };
  const live = first.messages.filter((m) => m.removed === null && m.standing === "honored").map((m) => [m.root, m.author, m.text]);
  const judged = oracle.judgedPosts.map((p) => [p.id, p.author, String(p.text)]);
  if (JSON.stringify(live) !== JSON.stringify(judged)) return { kind: "observer_differs" };
  // Every honored message, a deleted one's placeholder included, has the author the observer judged for its root.
  const honored = first.messages.filter((m) => m.standing === "honored");
  if (honored.length !== Object.keys(oracle.judgedAuthors).length) return { kind: "observer_differs" };
  if (honored.some((m) => !Object.hasOwn(oracle.judgedAuthors, m.root) || oracle.judgedAuthors[m.root] !== m.author)) return { kind: "observer_differs" };
  return null;
}

/** The judged author of every unquarantined post op in the Thread, deleted posts included. */
function judgedPostAuthors(thread: ReturnType<typeof judged>): Record<string, string> {
  const authors: Record<string, string> = {};
  for (const op of thread.ops)
    if (op.kind === "command" && op.command === "post" && !thread.view.quarantineReasons.has(op.id)) authors[op.id] = op.authorPubkey ?? op.author;
  return authors;
}

/** One post of the activity script: which member (index into the seeded members), which round, what text. */
export interface PlannedPost {
  who: number;
  round: 1 | 2;
  text: string;
}

/** Every member posts once, in join order, then the three second posters post again. */
export function postingPlan(size: number, seed: string): PlannedPost[] {
  const firsts = Array.from({ length: size }, (_, who): PlannedPost => ({ who, round: 1, text: line(seed, who, 1) }));
  return [...firsts, ...activityRoles(size).seconders.map((who): PlannedPost => ({ who, round: 2, text: line(seed, who, 2) }))];
}

const editedLine = (seed: string, who: number) => `${line(seed, who, 1)} (edited)`;

/**
 * Throws unless a report shows the activity script as planned: the convergence checks the two seed tests share, plus
 * every message (a deleted one's placeholder included) carried by the member the plan names, with the text the plan
 * gives it (the editor's first post edited, the deleter's first post deleted). Legend index i is seeded member i.
 */
export function assertSeedReport(report: SeedReport, size: number, seed: string): void {
  assert.equal(report.seeded, size);
  assert.equal(report.members, size - 1, "one member was removed");
  assert.equal(report.removed, 1);
  assert.equal(report.views.length, size - 1, "every remaining member is compared");
  assert.deepEqual(report.quarantined, [], "the judge quarantined nothing");
  const [first, ...rest] = report.views;
  assert.ok(first, "at least one remaining member");
  for (const view of rest) {
    assert.deepEqual(view.messages, first.messages, `${view.name} renders the same messages, text, edits and removals`);
    assert.deepEqual(view.roster, first.roster, `${view.name} sees the same roster`);
  }
  for (const view of report.views) {
    assert.equal(view.edits, 1, `${view.name} sees one edit`);
    assert.equal(view.deletions, 1, `${view.name} sees one deletion`);
  }
  assert.deepEqual(first.roster, report.views.map((v) => v.pubkey).sort(), "the roster is exactly the remaining members");
  assert.equal(report.legend.length, size);
  for (const entry of report.legend) assert.equal(entry.keyCheck, pubkeyFingerprint(entry.pubkey));
  assert.deepEqual(report.legend.filter((e) => e.removed).map((e) => e.pubkey), report.legend.map((e) => e.pubkey).filter((k) => !first.roster.includes(k)), "the legend marks exactly the removed member");
  assert.deepEqual(report.removedAttempt, { ok: false, reason: "no_capability" }, "the session refuses to sign the removed member's post");
  assert.equal(report.removedHeld.after, report.removedHeld.before, "the removed phone holds no new thread op");
  assert.equal(report.removedOnRelay.after, report.removedOnRelay.before, "no new op by the removed member reached the relay");
  assert.equal(first.order.length, size + 3, "a first post each and three second posts, and no post by the removed member afterwards");
  const { editor, deleter } = activityRoles(size);
  const expected = postingPlan(size, seed).map((p) => {
    const text = p.round === 1 && p.who === editor ? editedLine(seed, p.who) : p.round === 1 && p.who === deleter ? "" : p.text;
    return JSON.stringify([report.legend[p.who]!.pubkey, text]);
  });
  const actual = first.messages.map((m) => JSON.stringify([m.author, m.text]));
  assert.deepEqual(actual.sort(), expected.sort(), "each message is by the member the plan names, with the planned text");
}

/** Which members play which part in the activity script. Index 0 is the admin; the removed member is the last. */
export function activityRoles(size: number): { editor: number; deleter: number; removed: number; seconders: number[] } {
  // The removal comes after every post, so the member removed later may still be one of the three second posters.
  return { editor: 1, deleter: size >= 4 ? 2 : 0, removed: size - 1, seconders: [0, 1, 2] };
}

/** After admit: wait until the admit and every grant are on the relay (waitAdmissionOnRelay syncs each time). */
export async function awaitAdmissionOnRelay(
  ceremony: Pick<AdminCeremony, "waitAdmissionOnRelay">,
  recipient: string,
  opts: { tries?: number; pauseMs?: number } = {},
): Promise<void> {
  const tries = opts.tries ?? 300;
  for (let i = 0; i < tries; i++) {
    if (must(await ceremony.waitAdmissionOnRelay(recipient), "admission on relay")) return;
    await pause(opts.pauseMs ?? 200);
  }
  throw new SeedTimeout("the admission never reached the relay");
}

/**
 * One line at a time from a stream, refusing a line longer than `max` characters before it is buffered further
 * (the acceptance decoder's own limit applies only once a whole line exists).
 */
export function boundedLineReader(input: AsyncIterable<Buffer | string>, max: number): () => Promise<string> {
  const source = input[Symbol.asyncIterator]();
  let buffer = "";
  return async () => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const text = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (text.length > max) throw new InputLineTooLong(max);
        return text.replace(/\r$/, "");
      }
      if (buffer.length > max) throw new InputLineTooLong(max);
      const chunk = await source.next();
      if (chunk.done) {
        if (!buffer) throw new Error("stdin closed");
        const rest = buffer;
        buffer = "";
        return rest;
      }
      buffer += String(chunk.value);
    }
  };
}

function judged(product: "Treehouse.Space" | "Treehouse.Thread", frames: CarrierOpFrame[]) {
  const ops = carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders(product));
  return { ops, view: observeTreehouse(product, ops) };
}

/** The Space's current member keys as the observer judges them: the genesis author, admin, moderator and members. */
function judgedRoster(frames: CarrierOpFrame[]): string[] {
  const { ops, view } = judged("Treehouse.Space", frames);
  const genesis = ops.find((op) => op.kind === "authority" && op.authority?.type === "genesis" && !view.quarantineReasons.has(op.id));
  const state = view.state as Record<string, unknown>;
  const members = Array.isArray(state.members) ? state.members : [];
  const keys = [genesis ? (genesis.authorPubkey ?? genesis.author) : null, state.admin, state.moderator, ...members];
  return [...new Set(keys.filter((k): k is string => typeof k === "string" && k !== ""))];
}

/** Thread ops on the relay whose author is `pubkey`, judged by lattice-client from an observer pull. */
const authoredBy = (frames: CarrierOpFrame[], pubkey: string) =>
  judged("Treehouse.Thread", frames).ops.filter((op) => (op.authorPubkey ?? op.author) === pubkey).length;

function viewOf(who: { name: string; pubkey: string; session: TreehouseSession }, thread: string): MemberView {
  const models = who.session.read();
  const timeline = models.timelines[thread]!;
  const messages = sharedMessages(timeline.messages);
  const live = messages.filter((m) => m.removed === null && m.standing === "honored");
  return {
    name: who.name,
    pubkey: who.pubkey,
    order: messages.map((m) => m.root),
    messages,
    roster: models.roster.members.map((m) => m.pubkey).sort(),
    edits: live.filter((m) => m.edited).length,
    deletions: messages.filter((m) => m.removed === "by_author").length,
    unread: timeline.unreadCount,
  };
}

/**
 * Seeds the group and plays the activity script. With `signal`, an abort stops the phones and the relay and rejects
 * with SeedAborted at once (an abort while the relay is starting waits for the start, then stops it); the abandoned
 * steps then fail against closed phones and are ignored. An abort never exits the process.
 */
export async function seedGroup(options: SeedOptions, say: (text: string) => void = (t) => console.log(t), signal?: AbortSignal): Promise<SeedReport> {
  validateSeedOptions(options);
  if (signal?.aborted) throw new SeedAborted("aborted before the relay started");
  const started = Date.now();
  const { members: size, seed } = options;
  const names = scriptedNames(seed, size);
  const extra: TestIdentity[] = [];
  if (options.joinRequest !== null) {
    const recipient = decodeTreehouseJoinRequest(options.joinRequest).publicKey;
    extra.push({ realm: defaultJoinerRealm(recipient), pubkey: recipient } as TestIdentity);
  }
  const joiners: JoinerPhone[] = [];
  let admin: AdminPhone | null = null;
  let env: CeremonyEnv | null = null;
  let cleaned: Promise<void> | null = null;
  // Stops every phone and the relay (which removes its scratch logs, manifest and identity files); runs once.
  const cleanup = () =>
    (cleaned ??= (async () => {
      for (const joiner of joiners) await joiner.close().catch(() => undefined);
      await admin?.close().catch(() => undefined);
      await env?.stop().catch(() => undefined);
    })());
  // Ctrl-C or SIGTERM at any point (seeding included) cleans up before exiting. A signal while the relay is still
  // starting is held until the start settles, so the relay it started is stopped too.
  let signalled: number | null = null;
  let starting = true;
  const exitAfterCleanup = (code: number) => void cleanup().finally(() => process.exit(code));
  const onSignal = (code: number) => () => {
    if (signalled !== null) return;
    signalled = code;
    if (!starting) exitAfterCleanup(code);
  };
  const onSigint = onSignal(130);
  const onSigterm = onSignal(143);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  let keepRunning = false;
  // An abort while the relay is starting is held, like a signal, until the start settles (the outer finally waits for it).
  let startSettled: Promise<unknown> = Promise.resolve();
  let rejectAborted: (error: SeedAborted) => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => (rejectAborted = reject));
  aborted.catch(() => undefined);
  // Every phone shares one fault plan. An abort kills them all, so a ceremony in flight ends at its next step (drive
  // sees a crash) instead of spinning on refusals from closed phones until its 240 s deadline.
  const fault = new FaultPlan();
  const onAbort = () => {
    fault.dead = fault.tripped = true;
    rejectAborted(new SeedAborted("the seed run was aborted"));
    if (!starting) void cleanup();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  /** Closes a phone launched after an abort (cleanup has already walked the phones), then stops the run. */
  const closeIfAborted = async (phone: { close(): Promise<void> }) => {
    if (!signal?.aborted) return;
    await phone.close().catch(() => undefined);
    throw new SeedAborted("the seed run was aborted");
  };
  const run = async (): Promise<SeedReport> => {
    const starting$ = startEnv(extra);
    startSettled = starting$.catch(() => undefined);
    try {
      env = await starting$;
    } finally {
      starting = false;
      if (signalled !== null) exitAfterCleanup(signalled);
    }
    if (signal?.aborted) throw new SeedAborted("the seed run was aborted");
    const ready = env;
    say(`[seed] local relay up (loopback); routes ${ready.relay.routes.length}`);
    const launched = await launchAdmin(ready, new PhoneDisks(), fault);
    await closeIfAborted(launched);
    admin = launched;
    const thread = ready.group.thread.replica;
    const thisAdmin = admin;
    const people: { name: string; pubkey: string; session: TreehouseSession }[] = [{ name: names[0]!, pubkey: ready.group.admin.pubkey, session: admin.session }];
    must(await admin.session.setPetname(ready.group.admin.pubkey, names[0]!), "admin petname");

    for (let i = 1; i < size; i++) {
      const slot = ready.takeSlot();
      const joiner = await launchJoiner(new PhoneDisks(), slotSeed(slot), fault);
      await closeIfAborted(joiner);
      joiners.push(joiner);
      const outcome = await drive({ joiner, admin: thisAdmin, slot, artifacts: {} }, { deadlineMs: 240_000 });
      if (outcome !== "ready") throw new Error(`ceremony for member ${i} ${outcome}`);
      const pubkey = joiner.ceremony.state().publicKey!;
      const session = joiner.ceremony.session();
      if (!session) throw new Error(`member ${i} has no session`);
      must(await thisAdmin.ceremony.name(pubkey, names[i]!), "name");
      people.push({ name: names[i]!, pubkey, session });
      say(`[seed] member ${i + 1}/${size} joined through the ceremony: ${names[i]}`);
    }
    await thisAdmin.session.syncNow();
    const seeded = thisAdmin.session.read().roster.members.length;
    say(`[seed] seeded ${seeded} members; the admin's roster lists ${seeded}`);

    // Activity. Index 0 is the admin; the removed member is the last joiner (index size - 1 >= 2).
    const { editor, deleter, removed: removedIndex } = activityRoles(size);
    const plan = postingPlan(size, seed);
    const firsts: string[] = [];
    for (const post of plan) {
      const id = await postAwait(people[post.who]!.session, thread, post.text);
      if (post.round === 1) firsts[post.who] = id;
    }
    say(`[seed] ${plan.length} posts sent`);

    const editRef = { root: firsts[editor]!, latest: firsts[editor]! };
    const edited = must(await people[editor]!.session.editMessage(thread, editRef, editedLine(seed, editor)), "edit");
    await onRelay(ready, people[editor]!.session, edited.id);
    const deleted = must(await people[deleter]!.session.deleteMessage(thread, { root: firsts[deleter]!, latest: firsts[deleter]! }), "delete");
    await onRelay(ready, people[deleter]!.session, deleted.id);

    // The admin removes one member: a root-signed remove_member in the Space, relayed over the admin's own socket.
    const removed = people[removedIndex]!;
    const space = (await observeRelay(ready, ready.group.admin.pubkey)).spaceFrames;
    const removal = await authorAs(ready.group.admin, "Treehouse.Space", space, { command: "remove_member", recipient: removed.pubkey }, rootCap(space));
    const spaceRoute = ready.relay.routes.find((r) => r.replica === ready.group.space.replica)!;
    const client = await connectAs(ready.group.admin, spaceRoute);
    try {
      const report = await client.relay(removal);
      if (report.accepted.length !== 1 || report.accepted[0] !== removal.id) throw new Error(`removal not accepted: ${JSON.stringify(report)}`);
    } finally {
      client.close();
    }
    say(`[seed] the admin removed ${removed.name}`);

    // The removed member's session refuses to sign only once it has received the removal.
    const end = Date.now() + 60_000;
    while (removed.session.read().status.phase !== "removed") {
      if (Date.now() > end) throw new Error("the removed member never received the removal");
      await removed.session.syncNow();
      await pause(100);
    }
    const heldOps = () => removed.session.read().timelines[thread]!.health.ops;
    const removedOnRelayBefore = authoredBy((await observeRelay(ready, ready.group.admin.pubkey)).threadFrames, removed.pubkey);
    const removedHeldBefore = heldOps();
    const attempt = await removed.session.postMessage(thread, "this post must not be signed (scripted)");
    const removedHeld = { before: removedHeldBefore, after: heldOps() };
    const removedAttempt = { ok: attempt.ok, reason: attempt.ok ? null : String(attempt.reason) };
    if (attempt.ok) throw new Error("the removed member's session signed a post");
    if (removedAttempt.reason !== "no_capability") throw new Error(`the removed member's post was refused for ${removedAttempt.reason}, not no_capability`);
    if (removedHeld.after !== removedHeld.before) throw new Error("the removed member's session holds a new thread op after its refused post");
    say(`[seed] ${removed.name} tried to post: refused by the session (${removedAttempt.reason}); non-claim: nothing is said about how the Thread judge would treat a post signed outside the session`);

    // Sync all until every remaining member renders the same thread and roster, and the live posts match the
    // observer's own judgment of a fresh relay pull. A sync that returns before pulling an op is retried.
    const current = people.filter((_, i) => i !== removedIndex);
    const expectedRoster = current.map((who) => who.pubkey);
    const convergeBy = Date.now() + 60_000;
    let views: MemberView[];
    let observed: Awaited<ReturnType<typeof observeRelay>>;
    for (;;) {
      for (const who of current) must(await who.session.syncNow(), "final sync");
      observed = await observeRelay(ready, ready.group.admin.pubkey);
      views = current.map((who) => viewOf(who, thread));
      const judgedThread = judged("Treehouse.Thread", observed.threadFrames);
      const disagreement = viewsDisagree(views, {
        expectedRoster,
        judgedRoster: judgedRoster(observed.spaceFrames),
        judgedPosts: judgedThread.view.posts,
        judgedAuthors: judgedPostAuthors(judgedThread),
      });
      if (disagreement === null) break;
      if (Date.now() > convergeBy) throw new Error(`the remaining members never converged: ${convergenceFailure(disagreement)}`);
      await pause(200);
    }

    // The final full judge of each replica, timed apart, over the same observer pull.
    const spaceStart = Date.now();
    const space2 = judged("Treehouse.Space", observed.spaceFrames);
    const judgeSpaceMs = Date.now() - spaceStart;
    const threadStart = Date.now();
    const thread2 = judged("Treehouse.Thread", observed.threadFrames);
    const judgeThreadMs = Date.now() - threadStart;
    const judgedReplica = observed.threadFrames.length >= observed.spaceFrames.length ? ("thread" as const) : ("space" as const);
    const quarantined = [...space2.view.quarantineReasons, ...thread2.view.quarantineReasons].map(([id, reason]) => ({ id, reason }));
    const removals = space2.ops.filter((op) => op.command === "remove_member" && !space2.view.quarantineReasons.has(op.id)).length;
    const removedOnRelay = { before: removedOnRelayBefore, after: thread2.ops.filter((op) => (op.authorPubkey ?? op.author) === removed.pubkey).length };
    if (removedOnRelay.after !== removedOnRelay.before) throw new Error("a thread op by the removed member reached the relay after its refused post");

    const adminModels = thisAdmin.session.read();
    const adminView = views[0]!;
    const legend = people.map((who, i) => ({ pubkey: who.pubkey, keyCheck: pubkeyFingerprint(who.pubkey), name: who.name, removed: i === removedIndex }));
    const report: SeedReport = {
      seeded,
      members: adminModels.roster.members.length,
      removed: removals,
      threads: adminModels.threads.threads.length,
      postsVisible: adminView.messages.filter((m) => m.removed === null && m.standing === "honored").length,
      edits: adminView.edits,
      deletions: adminView.deletions,
      quarantined,
      opsSpace: observed.spaceFrames.length,
      opsThread: observed.threadFrames.length,
      removedAttempt,
      removedOnRelay,
      removedHeld,
      wallMs: Date.now() - started,
      judgeMs: judgedReplica === "thread" ? judgeThreadMs : judgeSpaceMs,
      judgedReplica,
      judgeSpaceMs,
      judgeThreadMs,
      views,
      legend,
      adminUnread: adminView.unread,
    };
    printSummary(report, say);

    if (options.keep) {
      keepRunning = true;
      await keepOpen(ready, thisAdmin, options, legend, say).catch((error: unknown) => {
        keepRunning = false;
        throw error;
      });
    }
    return report;
  };
  const working = run();
  // After an abort the abandoned steps fail against closed phones; that failure is not the outcome.
  working.catch(() => undefined);
  try {
    return await Promise.race([working, aborted]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!keepRunning || signal?.aborted) {
      // The handlers stay installed until the relay and its scratch files are gone: a signal during cleanup waits for
      // the same cleanup before it exits. A relay still starting is waited for first, so it is stopped too.
      await startSettled;
      await cleanup();
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
  }
}

function convergenceFailure(d: Disagreement): string {
  if (d.kind === "member_differs") return `${d.member}'s view differs from the first member's`;
  if (d.kind === "roster_differs") return "the members' roster is not the seeded members minus the removed one";
  return "the members' roster or live posts differ from the observer's judged relay log";
}

function printSummary(r: SeedReport, say: (text: string) => void): void {
  say("SEED SUMMARY");
  say(`  members seeded       ${r.seeded}`);
  say(`  members now          ${r.members} current, ${r.removed} removed`);
  say(`  threads              ${r.threads}`);
  say(`  posts visible        ${r.postsVisible}`);
  say(`  edits                ${r.edits}`);
  say(`  deletions            ${r.deletions}`);
  say(`  removed member post  ${r.removedAttempt.ok ? "SIGNED (unexpected)" : `refused by the session (${r.removedAttempt.reason})`}`);
  say(`  quarantined ops      ${r.quarantined.length}${r.quarantined.length ? ` (${r.quarantined.map((q) => q.reason).join(", ")})` : ""}`);
  say(`  ops per replica      space ${r.opsSpace}, thread ${r.opsThread}`);
  say(`  admin unread         ${r.adminUnread}`);
  say(`  wall time            ${(r.wallMs / 1000).toFixed(1)} s total`);
  say(`  final full judge     ${r.judgedReplica} (largest replica) ${r.judgeMs} ms in Node; space ${r.judgeSpaceMs} ms, thread ${r.judgeThreadMs} ms`);
  say("  tier                 Core (Node, loopback relay); says nothing about a phone's performance");
}

/** The acceptance artifact decoder refuses anything over 4,096 characters; a pasted line may carry a little padding. */
const MAX_INPUT_LINE = 8192;

/** --keep: leave the relay and the admin up (seedGroup's signal handlers stop them); with --join-request, run the admin side of one more ceremony. */
async function keepOpen(env: CeremonyEnv, admin: AdminPhone, options: SeedOptions, legend: readonly LegendEntry[], say: (text: string) => void): Promise<void> {
  for (const route of env.relay.routes) say(`[keep] route ${route.replica.startsWith("replica:treehouse:space:") ? "space " : "thread"} ${route.url}`);
  // Names are device-local: the app on the Simulator shows each scripted member as its key check until it names it.
  say("[keep] the scripted names live only on the script's phones; the app shows \"Key check <letters>\" for each. To see them, open a member in the app and save its name:");
  for (const entry of legend) say(`[keep]   Key check ${entry.keyCheck}  ${entry.name}${entry.removed ? "  (removed)" : ""}`);
  if (options.joinRequest === null) {
    say("[keep] the relay and the admin are up. To join from the mobile app on an iOS Simulator through the ceremony:");
    say("[keep]   1. in the app, create a key and copy its join request;");
    say("[keep]   2. stop this run and start again with --keep --join-request <text> (the relay admits only keys in its manifest, so the key must be known at start);");
    say("[keep]   3. paste the offer this script prints into the app, then paste the acceptance it shows back here.");
    say("[keep] Ctrl-C stops the relay.");
    await new Promise<never>(() => undefined);
  }
  const recipient = decodeTreehouseJoinRequest(options.joinRequest!).publicKey;
  const realm = defaultJoinerRealm(recipient);
  const nextLine = boundedLineReader(process.stdin, MAX_INPUT_LINE);
  const readLine = async (prompt: string): Promise<string> => {
    process.stderr.write(`${prompt}\n> `);
    for (;;) {
      const text = (await nextLine()).trim();
      if (text) return text;
    }
  };
  must(await admin.ceremony.scanRequest(options.joinRequest!, { joinerRealm: realm, petname: "Simulator guest (scripted)" }), "scan request");
  must(await admin.ceremony.createInvitation(recipient), "create invitation");
  for (let i = 0; !must(await admin.ceremony.waitOnRelay(recipient), "invitation on relay"); i++) {
    if (i > 300) throw new Error("the invitation never reached the relay");
    await pause(200);
  }
  const offer = must(await admin.ceremony.offer(recipient), "offer");
  say(`[keep] offer (${offer.length} characters), paste it into the app:`);
  console.log(offer);
  must(await admin.ceremony.scanAcceptance(await readLine("Paste the acceptance from the app:")), "scan acceptance");
  const admitted = must(await admin.ceremony.admit(recipient), "admit");
  say(`[keep] admit and ${admitted.grantIds.length} grant(s) signed; waiting for them on the relay`);
  await awaitAdmissionOnRelay(admin.ceremony, recipient);
  say("[keep] admitted: the admit and grants are on the relay, so the app can finish. Ctrl-C stops the relay.");
  await new Promise<never>(() => undefined);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve()
    .then(() => seedGroup(parseSeedArgs(process.argv.slice(2))))
    .then(
      () => process.exit(0),
      (error: unknown) => {
        console.log(`SEED_GROUP FAILED: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      },
    );
}
