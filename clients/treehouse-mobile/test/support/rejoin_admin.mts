import { createInterface } from "node:readline";
import { decodeTreehouseJoinRequest, decodeTreehouseOffer, encodeTreehouseOffer } from "@treetopdevs/lattice-client";
import { defaultJoinerRealm } from "../../src/session/ceremony/offer_routes";
import { launchAdmin, observeRelay, pause, PhoneDisks } from "./ceremony_harness";
import type { AdminPhone, CeremonyEnv } from "./ceremony_harness";
import { buildGroup, testIdentity } from "./group_fixture";
import type { TestIdentity } from "./group_fixture";
import { startLocalRelay } from "./local_relay";

// The admin counterpart for the row 837 simulator run: one Node admin on one local BEAM relay that can invite a phone,
// admit it, remove it and invite it again. Demo scaffolding for a person sitting next to the simulator; not part of
// the app. Loopback only. Needs the BEAM test build: `MIX_ENV=test ~/.asdf/shims/mix compile` from the repo root.
//
//   node_modules/.bin/tsx --preserve-symlinks test/support/rejoin_admin.mts      one command per line on stdin:
//
//   request <text>            the phone's join request; the first one starts the relay with that key in its manifest (G-1)
//   offer [localhost|refused] a new invitation; `localhost` names that address in every route, `refused` names another
//                             relay key for the Thread route, so the phone reaches the Space and not the Thread
//   acceptance <text>         reads the phone's acceptance and admits it
//   revoke                    revokes the open invitation
//   remove                    removes the member
//   quit
//
// Offers are printed on a line of their own. What the relay holds for the key is printed when it changes, from an
// observer's own pull judged by observeTreehouse. No seed is printed.

const say = (text: string) => console.log(`${new Date().toISOString()} [admin] ${text}`);
type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };
const must = <T,>(outcome: Outcome<T>, what: string): T => {
  if (!outcome.ok) throw new Error(`${what} refused: ${outcome.reason}`);
  return outcome.value;
};

const group = await buildGroup({ members: 0 });
const observer = testIdentity("observer");
const anotherRelay = testIdentity("another-relay").pubkey;
let started: { env: CeremonyEnv; admin: AdminPhone } | null = null;
let request = "";
let recipient = "";
let stopping = false;

async function stop(code: number): Promise<never> {
  stopping = true;
  await started?.admin.close().catch(() => undefined);
  await started?.env.stop().catch(() => undefined);
  process.exit(code);
}
process.on("SIGINT", () => void stop(130));
process.on("SIGTERM", () => void stop(143));

async function onRelay(what: string, holds: () => Promise<Outcome<boolean>>): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (must(await holds(), what)) return;
    await pause(200);
  }
  throw new Error(`${what} never reached the relay`);
}

async function start(key: string): Promise<void> {
  const joiner = { realm: defaultJoinerRealm(key), pubkey: key } as TestIdentity;
  const relay = await startLocalRelay(group, [group.admin, observer, joiner]);
  const env: CeremonyEnv = {
    group,
    relay,
    observer,
    routes: relay.routes.map((r) => ({ ...r, product: r.replica === group.space.replica ? ("Treehouse.Space" as const) : ("Treehouse.Thread" as const) })),
    takeSlot: () => 0,
    slotsUsed: () => 0,
    stop: () => relay.kill(),
  };
  started = { env, admin: await launchAdmin(env, new PhoneDisks()) };
  for (const route of relay.routes) say(`route ${route.replica === group.space.replica ? "space " : "thread"} ${route.url}`);
  void watch(env);
}

async function watch(env: CeremonyEnv): Promise<void> {
  let last = "";
  while (!stopping) {
    try {
      const seen = await observeRelay(env, recipient);
      const line = `invitations ${seen.honoredInvitations}, revokes ${seen.revokes}, admits ${seen.admits}, grants ${seen.grants}, posts ${JSON.stringify(seen.posts)}`;
      if (line !== last) console.log(`${new Date().toISOString()} [relay] ${line}`);
      last = line;
    } catch (error) {
      if (!stopping) console.log(`${new Date().toISOString()} [relay] ${error instanceof Error ? error.message : String(error)}`);
    }
    await pause(1000);
  }
}

async function run(line: string): Promise<void> {
  const [word, rest = ""] = line.trim().split(/\s+/, 2);
  if (!word) return;
  if (word === "quit") return void (await stop(0));
  if (word === "request") {
    const key = decodeTreehouseJoinRequest(rest).publicKey;
    if (recipient && key !== recipient) throw new Error("another key: the relay's manifest names the first one only");
    [request, recipient] = [rest, key];
    if (!started) await start(key);
    return say(`request read; joiner realm ${defaultJoinerRealm(key)}`);
  }
  if (!started) throw new Error("request first");
  const { ceremony, session } = started.admin;
  await session.syncNow();
  if (word === "offer") {
    must(await ceremony.scanRequest(request, { joinerRealm: defaultJoinerRealm(recipient), petname: "Robin" }), "scan request");
    must(await ceremony.createInvitation(recipient), "create invitation");
    await onRelay("invitation", () => ceremony.waitOnRelay(recipient));
    const offer = decodeTreehouseOffer(must(await ceremony.offer(recipient), "offer"));
    const routes = offer.routes.map((r) => ({
      ...r,
      ...(rest === "localhost" ? { url: r.url!.replace("127.0.0.1", "localhost") } : {}),
      ...(rest === "refused" && r.replica !== group.space.replica ? { expectedPeerPubkey: anotherRelay } : {}),
    }));
    say(`offer ${rest || "as saved"}:`);
    console.log(encodeTreehouseOffer({ ...offer, routes }));
  } else if (word === "acceptance") {
    must(await ceremony.scanAcceptance(rest), "scan acceptance");
    must(await ceremony.admit(recipient), "admit");
    await onRelay("admission", () => ceremony.waitAdmissionOnRelay(recipient));
    say("admission on relay");
  } else if (word === "revoke") {
    must(await ceremony.revoke(recipient), "revoke");
    await session.syncNow();
    say("invitation revoked");
  } else if (word === "remove") {
    must(await session.removeMember(recipient), "remove");
    await session.syncNow();
    say("member removed");
  } else throw new Error(`unknown command ${word}`);
}

say("ready");
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  try {
    await run(line);
  } catch (error) {
    say(`FAILED ${error instanceof Error ? error.message : String(error)}`);
  }
}
await stop(0);
