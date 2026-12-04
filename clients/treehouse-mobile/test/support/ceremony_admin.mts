import { createInterface } from "node:readline";
import { decodeTreehouseJoinRequest } from "@treetopdevs/lattice-client";
import { defaultJoinerRealm } from "../../src/session/ceremony/offer_routes";
import { launchAdmin, observeRelay, pause, PhoneDisks } from "./ceremony_harness";
import type { CeremonyEnv } from "./ceremony_harness";
import { buildGroup, testIdentity } from "./group_fixture";
import type { TestIdentity } from "./group_fixture";
import { startLocalRelay } from "./local_relay";

// The admin counterpart for the M2.1 simulator gate (row 624): a Node admin that runs the admin saga against a
// local BEAM relay it starts once it has read the join request, so the joiner's key and realm can be written
// into the relay manifest (G-1: the relay admits only manifest realms; row 621). Demo scaffolding for a
// person sitting next to the simulator; not part of the app.
//
//   npm run ceremony:admin            then paste the join request, later the acceptance (one line each)
//   --name <petname>                  the joiner's petname on the admin side
//   --wait <seconds>                  how long to watch for the joiner's post (default 600)
//
// Prints the offer (a public artifact) and then each post by the joiner seen in the relay log, pulled over an
// observer's own connection and judged by lattice-client. No seed is printed. Needs the BEAM test build:
// `MIX_ENV=test ~/.asdf/shims/mix compile` from the repo root. Stops its own relay on exit.

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const waitSeconds = Number(flag("wait") ?? 600);

const lines = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
async function readLine(prompt: string): Promise<string> {
  process.stderr.write(`${prompt}\n> `);
  for (;;) {
    const next = await lines.next();
    if (next.done) throw new Error("stdin closed");
    const line = String(next.value).trim();
    if (line) return line;
  }
}

const say = (text: string) => console.log(`[admin] ${text}`);

const request = await readLine("Paste the join request from the phone:");
const recipient = decodeTreehouseJoinRequest(request).publicKey;
const realm = defaultJoinerRealm(recipient);
say(`join request read (${request.length} characters); joiner realm ${realm}`);

const group = await buildGroup({ members: 0 });
const observer = testIdentity("observer");
const joiner = { realm, pubkey: recipient } as TestIdentity;
say("starting the local relay with the joiner's key in its manifest");
const relay = await startLocalRelay(group, [group.admin, observer, joiner]);
let stopping = false;
const stop = async (code: number) => {
  if (stopping) return;
  stopping = true;
  await relay.kill().catch(() => undefined);
  process.exit(code);
};
process.on("SIGINT", () => void stop(130));
process.on("SIGTERM", () => void stop(143));

try {
  const env: CeremonyEnv = {
    group,
    relay,
    observer,
    routes: relay.routes.map((r) => ({ ...r, product: r.replica === group.space.replica ? ("Treehouse.Space" as const) : ("Treehouse.Thread" as const) })),
    takeSlot: () => 0,
    slotsUsed: () => 0,
    stop: () => relay.kill(),
  };
  for (const route of relay.routes) say(`route ${route.replica.startsWith("replica:treehouse:space:") ? "space " : "thread"} ${route.url}`);
  const admin = await launchAdmin(env, new PhoneDisks());
  const must = <T,>(outcome: { ok: true; value: T } | { ok: false; reason: string }, what: string): T => {
    if (!outcome.ok) throw new Error(`${what} refused: ${outcome.reason}`);
    return outcome.value;
  };
  must(await admin.ceremony.scanRequest(request, { joinerRealm: realm, ...(flag("name") ? { petname: flag("name")! } : {}) }), "scan request");
  const created = must(await admin.ceremony.createInvitation(recipient), "create invitation");
  say(`invitation ${created.reused ? "reused" : "signed"}; waiting for it on the relay`);
  for (let i = 0; ; i++) {
    if (must(await admin.ceremony.waitOnRelay(recipient), "invitation on relay")) break;
    if (i > 300) throw new Error("the invitation never reached the relay");
    await pause(200);
  }
  const offer = must(await admin.ceremony.offer(recipient), "offer");
  say(`invitation on relay. Offer (${offer.length} characters), paste it into the phone:`);
  console.log(offer);
  const acceptance = await readLine("Paste the acceptance from the phone:");
  must(await admin.ceremony.scanAcceptance(acceptance), "scan acceptance");
  const admitted = must(await admin.ceremony.admit(recipient), "admit");
  say(`admitted: admit and ${admitted.grantIds.length} grant(s) signed; waiting for them on the relay`);
  for (let i = 0; ; i++) {
    if (must(await admin.ceremony.waitAdmissionOnRelay(recipient), "admission on relay")) break;
    if (i > 300) throw new Error("the admission never reached the relay");
    await pause(200);
  }
  say("admission on relay. The phone can now finish (\"You're in\"). Watching the relay log for its posts.");
  const seen = new Set<string>();
  const end = Date.now() + waitSeconds * 1000;
  while (Date.now() < end) {
    const observed = await observeRelay(env, recipient);
    for (const post of observed.posts)
      if (!seen.has(post)) {
        seen.add(post);
        say(`post seen on relay (observer pull, judged by observeTreehouse): ${JSON.stringify(post)}`);
      }
    if (seen.size > 0 && args.includes("--once")) break;
    await pause(1000);
  }
  await admin.close();
  await stop(0);
} catch (error) {
  console.error(`[admin] ${error instanceof Error ? error.message : String(error)}`);
  await stop(1);
}
