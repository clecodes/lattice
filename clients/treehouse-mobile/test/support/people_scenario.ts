import {
  carrierOpsToSemanticOps,
  decodeCarrierOpFrame,
  memberCapability,
  observeTreehouse,
  treehouseCommandDecoders,
  treehouseDelegationStates,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, TreehouseProduct } from "@treetopdevs/lattice-client";
import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import type { AuditView } from "../../src/session/projections/audit_view";
import type { Roster } from "../../src/session/projections/roster";
import type { TreehouseSession } from "../../src/session/session";
import { authorAs } from "./authoring";
import { drive, launchAdmin, launchJoiner, pause, PhoneDisks, poolIdentity, postOnRelay, slotSeed, startCeremonyEnv } from "./ceremony_harness";
import type { AdminPhone, CeremonyEnv, JoinerPhone } from "./ceremony_harness";
import type { TestIdentity } from "./group_fixture";
import { connectAs } from "./local_relay";

// Row 638 (M2.5, Core tier, loopback only): the member-management scenario shared by people_two_phones.test.mts
// and the scripted demo (`npm run demo:people`). One local BEAM relay (`pilot_node.exs`, the ceremony harness's
// env), the admin phone, and two joiners admitted through the real ceremony: robin and sam. The reference is an
// observer that pulls both relay logs over its own connection and judges them with lattice-client's
// observeTreehouse and treehouseDelegationStates. Nothing is sent to a public relay and no seed leaves a closure.

export interface Observed {
  spaceFrames: CarrierOpFrame[];
  threadFrames: CarrierOpFrame[];
  /** The judged Space roster keys: root, admin holder, moderator holder, admitted members, without repeats. */
  members: string[];
  admin: string | null;
  spaceModerator: string | null;
  threadModerator: string | null;
  /** Honored Thread delegations, by id: null (usable) or the judge's refusal. */
  threadGrants: Map<string, { audience: string; refusal: string | null }>;
  spaceGrants: Map<string, { audience: string; refusal: string | null }>;
  /** Counted (visible) post ids by author. */
  postsBy(author: string): string[];
  quarantine: Map<string, string>;
}

const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);

async function pull(identity: TestIdentity, route: CarrierRoute): Promise<CarrierOpFrame[]> {
  const client = await connectAs(identity, route);
  try {
    return (await client.pull([])).map((frame) => decodeCarrierOpFrame(frame as never));
  } finally {
    client.close();
  }
}

function grants(product: TreehouseProduct, frames: CarrierOpFrame[], replica: string) {
  return new Map(treehouseDelegationStates(product, frames, replica).map((s) => [s.delegation.id, { audience: s.delegation.audience, refusal: s.refusal }]));
}

/** Waits for `step` to return true, polling; throws after `ms`. */
export async function until(what: string, step: () => Promise<boolean>, ms = 120_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await step()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(150);
  }
}

export class PeopleScenario {
  private constructor(
    readonly env: CeremonyEnv,
    readonly admin: AdminPhone,
    readonly robin: { phone: JoinerPhone; id: TestIdentity },
    readonly sam: { phone: JoinerPhone; id: TestIdentity },
  ) {}

  get space(): string {
    return this.env.group.space.replica;
  }
  get thread(): string {
    return this.env.group.thread.replica;
  }

  /** The relay, the admin phone, and robin and sam admitted through the real ceremony. */
  static async start(): Promise<PeopleScenario> {
    const env = await startCeremonyEnv();
    try {
      const admin = await launchAdmin(env, new PhoneDisks());
      const join = async () => {
        const slot = env.takeSlot();
        const phone = await launchJoiner(new PhoneDisks(), slotSeed(slot));
        if ((await drive({ joiner: phone, admin, slot, artifacts: {} }, { deadlineMs: 180_000 })) !== "ready") throw new Error("a phone crashed");
        return { phone, id: poolIdentity(slot) };
      };
      const robin = await join();
      const sam = await join();
      return new PeopleScenario(env, admin, robin, sam);
    } catch (error) {
      await env.stop().catch(() => undefined);
      throw error;
    }
  }

  session(who: "robin" | "sam"): TreehouseSession {
    const s = this[who].phone.ceremony.session();
    if (!s) throw new Error(`${who} has no session`);
    return s;
  }

  async observe(): Promise<Observed> {
    const routeOf = (replica: string) => this.env.relay.routes.find((r) => r.replica === replica)!;
    const spaceFrames = await pull(this.env.observer, routeOf(this.space));
    const threadFrames = await pull(this.env.observer, routeOf(this.thread));
    const space = observeTreehouse("Treehouse.Space", carrierOpsToSemanticOps(spaceFrames, {}, treehouseCommandDecoders("Treehouse.Space")));
    const thread = observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps(threadFrames, {}, treehouseCommandDecoders("Treehouse.Thread")));
    const admitted = Array.isArray(space.state.members) ? (space.state.members as unknown[]).filter((m): m is string => typeof m === "string") : [];
    const root = this.env.group.admin.pubkey;
    const posts = thread.posts as { id: string; author: string }[];
    return {
      spaceFrames,
      threadFrames,
      members: [...new Set([root, text(space.state.admin), text(space.state.moderator), ...admitted].filter((k): k is string => k !== null))],
      admin: text(space.state.admin),
      spaceModerator: text(space.state.moderator),
      threadModerator: text(thread.state.moderator),
      threadGrants: grants("Treehouse.Thread", threadFrames, this.thread),
      spaceGrants: grants("Treehouse.Space", spaceFrames, this.space),
      postsBy: (author) => posts.filter((p) => p.author === author).map((p) => p.id),
      quarantine: new Map([...space.quarantineReasons, ...thread.quarantineReasons]),
    };
  }

  /** Sync `session` until nothing it authored waits for the relay. */
  async settle(session: TreehouseSession, what: string): Promise<void> {
    await until(what, async () => {
      await session.syncNow();
      return session.read().link.routes.every((r) => r.pending === 0);
    });
  }

  /** Each joiner posts once and waits for the relay's acknowledgement; the admin and robin then hold both posts. */
  async bothPost(): Promise<{ robin: string; sam: string }> {
    const robin = await postOnRelay(this.robin.phone, this.thread, "robin, before anything changed");
    const sam = await postOnRelay(this.sam.phone, this.thread, "sam, before the removal");
    for (const s of [this.admin.session, this.session("robin")])
      await until("both posts held", async () => {
        await s.syncNow();
        const ids = s.read().timelines[this.thread]?.messages.map((m) => m.id) ?? [];
        return ids.includes(robin) && ids.includes(sam);
      });
    return { robin, sam };
  }

  /** Sam's phone stops syncing and saves `count` posts that do not reach the relay. */
  async samOfflinePosts(count: number): Promise<string[]> {
    const s = this.session("sam");
    const off = await s.goOffline();
    if (!off.ok) throw new Error(`offline refused ${off.reason}`);
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const posted = await s.postMessage(this.thread, `sam, offline ${i + 1}`);
      if (!posted.ok) throw new Error(`offline post refused ${posted.reason}`);
      ids.push(posted.value.id);
    }
    return ids;
  }

  /** The admin removes sam and syncs until the relay has every frame. */
  async removeSam() {
    const removed = await this.admin.session.removeMember(this.sam.id.pubkey);
    if (!removed.ok) throw new Error(`removeMember refused ${removed.reason}`);
    await this.settle(this.admin.session, "the removal on the relay");
    return removed.value;
  }

  /** Sam's phone syncs again and pulls until the removal reached it and its offline posts have the judge's verdict. */
  async samOnline(offline: readonly string[]) {
    const s = this.session("sam");
    const on = await s.goOnline();
    if (!on.ok) throw new Error(`online refused ${on.reason}`);
    await until("sam sees its removal", async () => {
      await s.syncNow();
      const m = s.read();
      const mine = m.timelines[this.thread]?.messages.filter((x) => offline.includes(x.id)) ?? [];
      return m.status.phase === "removed" && mine.length === offline.length && mine.every((x) => x.standing === "not_counted");
    });
    // Its outbox is sent: the relay may accept or refuse the frames; either way the observer judges them.
    await until("sam's outbox drained", async () => {
      await s.syncNow();
      return s.read().link.routes.every((r) => r.pending === 0) || this.env.relay.routes.length === 0;
    }, 30_000).catch(() => undefined);
    return s.read();
  }

  /** The admin makes robin the moderator; robin pulls until it sees the change. */
  async moderatorToRobin() {
    const moved = await this.admin.session.changeModerator(this.robin.id.pubkey);
    if (!moved.ok) throw new Error(`changeModerator refused ${moved.reason}`);
    await this.settle(this.admin.session, "the moderator transfers on the relay");
    await this.pullUntil("robin", (m) => m.roster.members.find((e) => e.pubkey === this.robin.id.pubkey)?.roles.includes("moderator") === true);
    return moved.value;
  }

  /** The former moderator (the admin key) signs an archive outside the app and relays it directly. */
  async directArchiveByFormerModerator(): Promise<{ id: string; accepted: boolean }> {
    const frames = (await this.observe()).threadFrames;
    const cap = memberCapability(frames, this.env.group.admin.pubkey, this.thread, { product: "Treehouse.Thread", command: "archive_thread" });
    const frame = await authorAs(this.env.group.admin, "Treehouse.Thread", frames, { command: "archive_thread" }, cap?.id ?? null);
    const client = await connectAs(this.env.group.admin, this.env.relay.routes.find((r) => r.replica === this.thread)!);
    try {
      const report = await client.relay(frame);
      return { id: frame.id, accepted: report.accepted.includes(frame.id) };
    } finally {
      client.close();
    }
  }

  /** The admin makes robin the admin; robin pulls until it sees the change. */
  async adminToRobin() {
    const moved = await this.admin.session.transferAdmin(this.robin.id.pubkey);
    if (!moved.ok) throw new Error(`transferAdmin refused ${moved.reason}`);
    await this.settle(this.admin.session, "the admin transfer on the relay");
    await this.pullUntil("robin", (m) => m.roster.members.find((e) => e.pubkey === this.robin.id.pubkey)?.roles.includes("admin") === true);
    return moved.value;
  }

  async pullUntil(who: "robin" | "sam" | "admin", done: (m: ReturnType<TreehouseSession["read"]>) => boolean): Promise<void> {
    const s = who === "admin" ? this.admin.session : this.session(who);
    await until(`${who} pulled`, async () => {
      await s.syncNow();
      return done(s.read());
    });
  }

  async stop(): Promise<void> {
    for (const p of [this.robin.phone, this.sam.phone]) await p.close().catch(() => undefined);
    await this.admin.close().catch(() => undefined);
    await this.env.stop().catch(() => undefined);
  }
}

/** A phone's roster as comparable data: member keys and each one's role pills. */
export function rosterFacts(roster: Roster): { members: string[]; roles: Record<string, string[]> } {
  const members = roster.members.map((m) => m.pubkey).sort();
  return { members, roles: Object.fromEntries(roster.members.map((m) => [m.pubkey, [...m.roles]])) };
}

/** The observer's roster as the same data (the pills are the judged admin and moderator holders of the Space). */
export function observedRosterFacts(o: Observed): { members: string[]; roles: Record<string, string[]> } {
  return {
    members: [...o.members].sort(),
    roles: Object.fromEntries(o.members.map((k) => [k, [...(k === o.admin ? ["admin"] : []), ...(k === o.spaceModerator ? ["moderator"] : [])]])),
  };
}

/** A phone's AuditView grant states for the honored delegations the observer judged, as the observer's terms. */
export function auditGrantStates(audit: AuditView, replica: string, ids: Iterable<string>): Record<string, string | null> {
  const grantsHeld = audit.replicas.find((r) => r.replica === replica)?.grants ?? [];
  const FROM = { usable: null, revoked: "revoked_capability", lapsed: "lease_expired", not_usable: "not_usable" } as const;
  return Object.fromEntries([...ids].map((id) => [id, FROM[grantsHeld.find((g) => g.id === id)?.state ?? "not_usable"]]));
}

export function observedGrantStates(grantsSeen: Observed["threadGrants"]): Record<string, string | null> {
  return Object.fromEntries([...grantsSeen].map(([id, g]) => [id, g.refusal]));
}
