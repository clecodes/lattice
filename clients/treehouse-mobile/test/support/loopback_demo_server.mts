import { decodeTreehouseJoinRequest } from "@treetopdevs/lattice-client";
import { defaultJoinerRealm } from "../../src/session/ceremony/offer_routes";
import { startLoopbackDemo } from "./loopback_demo";

// Runs the loopback demo server until SIGINT/SIGTERM. Stdin is not read: a background launch starts with it at
// EOF, so stop it by PID. Prints the origin and the relay ids it can be asked for; never a seed. Usage, from clients/treehouse-mobile (BEAM built once with
// `MIX_ENV=test ~/.asdf/shims/mix compile` at the repo root):
//
//   node_modules/.bin/tsx --preserve-symlinks test/support/loopback_demo_server.mts [port]
//   npm run ceremony:relay -- [port] --join-request '<text>' --watch [public key]
//   npm run ceremony:relay -- [port] --demo-admission --watch <public key>
//   npm run ceremony:relay -- [port] --allow-wipe
//   npm run ceremony:relay -- [port] --demo-admission --allow-wipe --allow-restart
//
// then start Metro with EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN=<origin> and --clear. Keep this one process alive
// across app relaunches: its relay logs and demo keys exist only for its lifetime.
//
// Row 624 (M2 exit, demo scaffolding): `--join-request` decodes a join request (a public key only), admits that
// key with its default transport realm in the relay manifest, which is fixed at start, so the phone can join this
// relay through the app. `--watch [key]` (the join request's key when none is given) prints once a second, when they change, the honored issue_invitation,
// revoke, admit and grant counts for that key and the Space's revoke count, then each of its posts, all from an
// observer's own pull judged by observeTreehouse. Nothing here prints a seed.
//
// Row 625 (relay loss, demo scaffolding): with `--allow-wipe`, a line `wipe` on stdin kills the relay, rewrites
// both its logs empty and boots it again on the same ports and relay keys, then prints RELAY_WIPED (or
// RELAY_WIPE_FAILED). Without the flag stdin is not read.
//
// Row 644 (simulator pass, demo scaffolding): with `--allow-restart`, a line `restart` on stdin kills the relay
// and boots it again on the same manifest, ports, relay keys and logs (demo admissions are forgotten), then
// prints RELAY_RESTARTED (or RELAY_RESTART_FAILED). With `--demo-admission` every forwarded admit prints one
// ADMIT_FORWARDED line with its time and status (never the key).

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(args[0] && !args[0].startsWith("--") ? args[0] : 4100);
const request = flag("join-request");
const requestKey = request ? decodeTreehouseJoinRequest(request).publicKey : undefined;
// `--watch` with no key (or a key check only) watches the join request's key: the app shows only its key check.
const watchArg = flag("watch");
const watch = args.includes("--watch") ? (watchArg && !watchArg.startsWith("--") && watchArg.length > 10 ? watchArg : requestKey) : undefined;
const admit: { realm: string; pubkey: string }[] = [];
if (request && requestKey) {
  const pubkey = requestKey;
  const realm = defaultJoinerRealm(pubkey);
  admit.push({ realm, pubkey });
  console.log(`joiner realm ${realm} in the relay manifest`);
}
// Row 632 (demo scaffolding): `--demo-admission` runs the relay with open demo admission and forwards
// POST /demo/admit, so the app's "This phone's key" demo choice can join with its own key.
const demoAdmission = args.includes("--demo-admission");
if (demoAdmission) console.log("demo admission on: anyone on this machine can admit a key to this relay");
const demo = await startLoopbackDemo({ port, admit, observer: watch !== undefined, demoAdmission, logAdmits: demoAdmission });
console.log(`LOOPBACK_DEMO_ORIGIN=${demo.origin}`);
console.log(`relay ids: ${demo.origin}/relay-ids/space ${demo.origin}/relay-ids/thread`);
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await demo.stop().catch(() => undefined);
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const allowWipe = args.includes("--allow-wipe");
const allowRestart = args.includes("--allow-restart");
if (allowWipe || allowRestart) {
  if (allowWipe) console.log("wipe allowed: type `wipe` and Enter to empty the relay's logs and restart it on the same address and key");
  if (allowRestart) console.log("restart allowed: type `restart` and Enter to restart the relay on the same address, key and logs");
  const { createInterface } = await import("node:readline");
  let busy = false;
  createInterface({ input: process.stdin }).on("line", (line) => {
    const word = line.trim();
    const run = word === "wipe" && allowWipe ? demo.wipeRelay : word === "restart" && allowRestart ? demo.restartRelay : null;
    if (!run || busy) return;
    busy = true;
    const done = word === "wipe" ? "RELAY_WIPED" : "RELAY_RESTARTED";
    const failed = word === "wipe" ? "RELAY_WIPE_FAILED" : "RELAY_RESTART_FAILED";
    run().then(
      () => console.log(`${new Date().toISOString()} ${done}`),
      (error: unknown) => console.log(`${new Date().toISOString()} ${failed} ${error instanceof Error ? error.message : String(error)}`),
    ).finally(() => {
      busy = false;
    });
  });
}

if (watch) {
  let last = "";
  const posts = new Set<string>();
  const tick = async () => {
    try {
      const seen = await demo.observe(watch);
      const line = `watch ${watch.slice(0, 10)}: invitations ${seen.honoredInvitations}, revokes ${seen.revokes}, admits ${seen.admits}, grants ${seen.grants}; space revokes ${seen.spaceRevokes}`;
      if (line !== last) {
        last = line;
        console.log(`${new Date().toISOString()} ${line}`);
      }
      for (const post of seen.posts)
        if (!posts.has(post)) {
          posts.add(post);
          console.log(`${new Date().toISOString()} post seen on relay (observer pull, judged by observeTreehouse): ${JSON.stringify(post)}`);
        }
    } catch (error) {
      console.log(`watch error: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!stopping) setTimeout(() => void tick(), 1000);
  };
  void tick();
}
