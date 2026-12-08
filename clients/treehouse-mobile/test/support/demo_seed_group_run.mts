import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { carrierOpsToSemanticOps, decodeTreehouseJoinRequest, observeTreehouse, treehouseCommandDecoders } from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import type { MessageView } from "../../src/session/projections/thread_timeline";
import { defaultJoinerRealm } from "../../src/session/ceremony/offer_routes";
import type { TreehouseSession } from "../../src/session/session";
import { authorAs, rootCap } from "./authoring";
import { drive, launchAdmin, launchJoiner, observeRelay, pause, PhoneDisks, POOL_SIZE, poolIdentity, slotSeed } from "./ceremony_harness";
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
//   --join-request <t> with --keep: a join request copied from the app on a Simulator; its key is admitted to the
//                      relay manifest and the admin side then offers it an invitation (paste the acceptance back)
//
// From the repo root, once: `MIX_ENV=test ~/.asdf/shims/mix compile`. Without --keep the relay stops on exit.

export interface SeedOptions {
  members: number;
  seed: string;
  keep: boolean;
  joinRequest: string | null;
}

export interface MemberView {
  name: string;
  pubkey: string;
  /** Root ids of the thread's messages in timeline order (placeholders included). */
  order: string[];
  roster: string[];
  unread: number;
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
  wallMs: number;
  judgeMs: number;
  /** One view per current (not removed) member, after the final sync. */
  views: MemberView[];
  adminUnread: number;
}

const ADJECTIVES = ["Quiet", "Brisk", "Amber", "Mossy", "Lucky", "Gentle", "Rapid", "Sunny", "Hazel", "Plucky", "Windy", "Cobalt", "Tidy", "Merry", "Steady", "Bold"];
const ANIMALS = ["Heron", "Otter", "Finch", "Badger", "Marten", "Wren", "Lynx", "Newt", "Swift", "Vole", "Stoat", "Crane", "Hare", "Tern", "Mole", "Robin"];
const LINES = ["Morning all", "Anyone seen the notes", "Count me in", "Thanks for setting this up", "Back after lunch", "Saturday works for me", "Agreed", "I can bring chairs"];

export function parseSeedArgs(argv: string[]): SeedOptions {
  const flag = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const members = Number(flag("members") ?? 12);
  if (!Number.isInteger(members) || members < 3 || members > 15) throw new Error("--members must be a whole number from 3 to 15");
  if (members > POOL_SIZE) throw new Error("the joiner pool is smaller than --members");
  return { members, seed: flag("seed") ?? "treehouse", keep: argv.includes("--keep"), joinRequest: flag("join-request") ?? null };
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
  if (!outcome.ok) throw new Error(`${what} refused: ${outcome.reason}`);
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

async function onRelay(env: CeremonyEnv, who: TestIdentity, id: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await observeRelay(env, who.pubkey)).threadFrames.some((f) => f.id === id)) return;
    await pause(150);
  }
  throw new Error("an operation never reached the relay log");
}

function judged(product: "Treehouse.Space" | "Treehouse.Thread", frames: CarrierOpFrame[]) {
  const ops = carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders(product));
  return { ops, view: observeTreehouse(product, ops) };
}

export async function seedGroup(options: SeedOptions, say: (text: string) => void = (t) => console.log(t)): Promise<SeedReport> {
  const started = Date.now();
  const { members: size, seed } = options;
  const names = scriptedNames(seed, size);
  const extra: TestIdentity[] = [];
  if (options.joinRequest) {
    const recipient = decodeTreehouseJoinRequest(options.joinRequest).publicKey;
    extra.push({ realm: defaultJoinerRealm(recipient), pubkey: recipient } as TestIdentity);
  }
  const env = await startEnv(extra);
  const joiners: JoinerPhone[] = [];
  let admin: AdminPhone | null = null;
  let keepRunning = false;
  try {
    say(`[seed] local relay up (loopback); routes ${env.relay.routes.length}`);
    admin = await launchAdmin(env, new PhoneDisks());
    const thread = env.group.thread.replica;
    const thisAdmin = admin;
    const people: { name: string; pubkey: string; session: TreehouseSession }[] = [{ name: names[0]!, pubkey: env.group.admin.pubkey, session: admin.session }];
    must(await admin.session.setPetname(env.group.admin.pubkey, names[0]!), "admin petname");

    for (let i = 1; i < size; i++) {
      const slot = env.takeSlot();
      const joiner = await launchJoiner(new PhoneDisks(), slotSeed(slot));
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
    const removedIndex = size - 1;
    const editor = 1;
    const deleter = size >= 4 ? 2 : 0;
    const firsts: string[] = [];
    for (const [i, who] of people.entries()) firsts.push(await postAwait(who.session, thread, line(seed, i, 1)));
    const seconders = people.map((_, i) => i).filter((i) => i !== removedIndex).slice(0, 3);
    for (const i of seconders) await postAwait(people[i]!.session, thread, line(seed, i, 2));
    say(`[seed] ${people.length + seconders.length} posts sent`);

    const editRef = { root: firsts[editor]!, latest: firsts[editor]! };
    const edited = must(await people[editor]!.session.editMessage(thread, editRef, `${line(seed, editor, 1)} (edited)`), "edit");
    await onRelay(env, env.group.admin, edited.id);
    const deleted = must(await people[deleter]!.session.deleteMessage(thread, { root: firsts[deleter]!, latest: firsts[deleter]! }), "delete");
    await onRelay(env, env.group.admin, deleted.id);

    // The admin removes one member: a root-signed remove_member in the Space, relayed over the admin's own socket.
    const removed = people[removedIndex]!;
    const space = (await observeRelay(env, env.group.admin.pubkey)).spaceFrames;
    const removal = await authorAs(env.group.admin, "Treehouse.Space", space, { command: "remove_member", recipient: removed.pubkey }, rootCap(space));
    const spaceRoute = env.relay.routes.find((r) => r.replica === env.group.space.replica)!;
    const client = await connectAs(env.group.admin, spaceRoute);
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
    const attempt = await removed.session.postMessage(thread, "this post must not be signed (scripted)");
    const removedAttempt = { ok: attempt.ok, reason: attempt.ok ? null : String(attempt.reason) };
    if (attempt.ok) throw new Error("the removed member's session signed a post");
    say(`[seed] ${removed.name} tried to post: refused by the session (${removedAttempt.reason}); non-claim: nothing is said about how the Thread judge would treat a post signed outside the session`);

    // Sync all, twice so every member holds every op the others sent.
    const current = people.filter((_, i) => i !== removedIndex);
    for (let round = 0; round < 2; round++) for (const who of current) must(await who.session.syncNow(), "final sync");

    // The admin's judged view, and an independent observer pull judged with lattice-client.
    const adminModels = thisAdmin.session.read();
    const timeline = adminModels.timelines[thread]!;
    const live = timeline.messages.filter((m: MessageView) => m.removed === null && m.standing === "honored");
    const observed = await observeRelay(env, env.group.admin.pubkey);
    const judgeStart = Date.now();
    const space2 = judged("Treehouse.Space", observed.spaceFrames);
    const thread2 = judged("Treehouse.Thread", observed.threadFrames);
    const judgeMs = Date.now() - judgeStart;
    const quarantined = [...space2.view.quarantineReasons, ...thread2.view.quarantineReasons].map(([id, reason]) => ({ id, reason }));
    const removals = space2.ops.filter((op) => op.command === "remove_member" && !space2.view.quarantineReasons.has(op.id)).length;

    const views: MemberView[] = current.map((who) => {
      const models = who.session.read();
      return {
        name: who.name,
        pubkey: who.pubkey,
        order: models.timelines[thread]!.messages.map((m: MessageView) => m.ref.root),
        roster: models.roster.members.map((m) => m.pubkey).sort(),
        unread: models.timelines[thread]!.unreadCount,
      };
    });
    const first = views[0]!;
    for (const view of views)
      if (view.order.join() !== first.order.join() || view.roster.join() !== first.roster.join()) throw new Error(`${view.name}'s view differs from ${first.name}'s`);

    const report: SeedReport = {
      seeded,
      members: adminModels.roster.members.length,
      removed: removals,
      threads: adminModels.threads.threads.length,
      postsVisible: live.length,
      edits: live.filter((m: MessageView) => m.edited).length,
      deletions: timeline.messages.filter((m: MessageView) => m.removed === "by_author").length,
      quarantined,
      opsSpace: observed.spaceFrames.length,
      opsThread: observed.threadFrames.length,
      removedAttempt,
      wallMs: Date.now() - started,
      judgeMs,
      views,
      adminUnread: timeline.unreadCount,
    };
    printSummary(report, say);

    if (options.keep) {
      keepRunning = true;
      await keepOpen(env, thisAdmin, options, say).catch((error: unknown) => {
        keepRunning = false;
        throw error;
      });
    }
    return report;
  } finally {
    if (!keepRunning) {
      for (const joiner of joiners) await joiner.close().catch(() => undefined);
      await admin?.close().catch(() => undefined);
      await env.stop().catch(() => undefined);
    }
  }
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
  say(`  wall time            ${(r.wallMs / 1000).toFixed(1)} s total; final full judge of the largest replica (${r.opsThread >= r.opsSpace ? "thread" : "space"}) ${r.judgeMs} ms in Node`);
  say("  tier                 Core (Node, loopback relay); says nothing about a phone's performance");
}

/** --keep: leave the relay and the admin up; with --join-request, run the admin side of one more ceremony. */
async function keepOpen(env: CeremonyEnv, admin: AdminPhone, options: SeedOptions, say: (text: string) => void): Promise<void> {
  let stopping = false;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    await admin.close().catch(() => undefined);
    await env.stop().catch(() => undefined);
    process.exit(code);
  };
  process.on("SIGINT", () => void stop(130));
  process.on("SIGTERM", () => void stop(143));
  for (const route of env.relay.routes) say(`[keep] route ${route.replica.startsWith("replica:treehouse:space:") ? "space " : "thread"} ${route.url}`);
  if (!options.joinRequest) {
    say("[keep] the relay and the admin are up. To join from the mobile app on an iOS Simulator through the ceremony:");
    say("[keep]   1. in the app, create a key and copy its join request;");
    say("[keep]   2. stop this run and start again with --keep --join-request <text> (the relay admits only keys in its manifest, so the key must be known at start);");
    say("[keep]   3. paste the offer this script prints into the app, then paste the acceptance it shows back here.");
    say("[keep] Ctrl-C stops the relay.");
    await new Promise<never>(() => undefined);
  }
  const recipient = decodeTreehouseJoinRequest(options.joinRequest!).publicKey;
  const realm = defaultJoinerRealm(recipient);
  const lines = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
  const readLine = async (prompt: string): Promise<string> => {
    process.stderr.write(`${prompt}\n> `);
    for (;;) {
      const next = await lines.next();
      if (next.done) throw new Error("stdin closed");
      const text = String(next.value).trim();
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
  say(`[keep] admitted: admit and ${admitted.grantIds.length} grant(s) signed. Ctrl-C stops the relay.`);
  await new Promise<never>(() => undefined);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedGroup(parseSeedArgs(process.argv.slice(2))).then(
    () => process.exit(0),
    (error: unknown) => {
      console.log(`SEED_GROUP FAILED: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
