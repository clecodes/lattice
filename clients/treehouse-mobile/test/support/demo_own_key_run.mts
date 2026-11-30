import { demoTransportRealm } from "../../src/demo/admission";
import { refusedUnauthenticated } from "../../src/demo/own_key";
import { drive, launchAdmin, observeRelay, PhoneDisks, postOnRelay } from "./ceremony_harness";
import type { AdminPhone } from "./ceremony_harness";
import { startDemoCeremonyEnv, startOwnKeyJoiner } from "./demo_ceremony_env";
import type { DemoCeremonyEnv, OwnKeyJoiner } from "./demo_ceremony_env";

// Row 632 (demo scaffolding; Core tier, loopback only): the runnable demo of this phone's own key on a demo
// relay with open admission. A local `scripts/demo_relay_node.exs` relay admits the admin and an observer in its
// manifest; a fresh key admits itself, joins the Group through the ceremony, posts, survives a relay restart by
// re-admitting once, and posts again. Every "on relay" claim is the observer's own pull judged by lattice-client's
// observeTreehouse. Nothing is sent to any public relay, and no seed is printed. From the repo root, once:
// `MIX_ENV=test ~/.asdf/shims/mix compile`, then `npm --prefix clients/treehouse-mobile run demo:own-key`.

const short = (realm: string) => `${realm.slice(0, "demo-key-".length + 8)}…`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, check: () => boolean, ms = 120_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(150);
  }
}

async function main(): Promise<void> {
  let env: DemoCeremonyEnv | null = null;
  let joiner: OwnKeyJoiner | null = null;
  let admin: AdminPhone | null = null;
  try {
    env = await startDemoCeremonyEnv();
    console.log(`DEMO_ADMIT_READY ${new URL(env.admitOrigin).port}`);
    const slot = env.takeSlot();
    joiner = await startOwnKeyJoiner(env, slot);
    admin = await launchAdmin(env, new PhoneDisks());
    // Create key, as on the Trust card: the wrapped custody asks the demo relay right away.
    await joiner.phone.ceremony.createKey();
    const admitted = await joiner.ownKey.admission.ensure();
    if (!admitted.ok) throw new Error(`not admitted: ${admitted.reason}`);
    console.log(`ADMITTED ${short(admitted.realm)} budget_left_bytes ${admitted.budgetLeftBytes} expires_in_s ${admitted.expiresInS}`);

    const ready = await drive({ joiner: joiner.phone, admin, slot, artifacts: {} }, { deadlineMs: 240_000 });
    if (ready !== "ready") throw new Error(`ceremony ${ready}`);
    const app = joiner.app();
    const saved = joiner.phone.local.group();
    if (!app || !saved) throw new Error("no app session for the saved Group");
    if (app.routeConfig.localRealm !== demoTransportRealm(joiner.publicKey)) throw new Error("the link does not dial the derived realm");
    console.log(`JOINER dials ${short(app.routeConfig.localRealm)}; saved Group realm ${saved.localRealm} kept`);
    console.log("CEREMONY ready");

    const thread = env.group.thread.replica;
    const first = "hello from this phone's own key";
    const id = await postOnRelay(joiner.phone, thread, first, 60_000);
    console.log(`POSTED ${id} on relay`);
    let seen = await observeRelay(env, joiner.publicKey);
    console.log(`OBSERVER admits ${seen.admits} grants ${seen.grants} posts ${JSON.stringify(seen.posts)}`);

    const session = joiner.phone.ceremony.session()!;
    let sawRefused = false;
    const off = session.subscribe(
      (m) => m.link,
      (link) => {
        if (refusedUnauthenticated(link)) sawRefused = true;
      },
    );
    const before = joiner.ownKey.admission.state().posts;
    await env.restart();
    // The default one-minute re-admission window may still hold the first admit: allow for it.
    await until(
      "re-admitted and live",
      () => sawRefused && joiner!.ownKey.admission.state().posts > before && session.read().link.routes.every((r) => r.connection === "live"),
      180_000,
    );
    off();
    console.log(`RELAY RESTARTED; re-admitted ${joiner.ownKey.admission.state().posts - before}; live`);

    await postOnRelay(joiner.phone, thread, "second post after the relay restarted", 60_000);
    seen = await observeRelay(env, joiner.publicKey);
    console.log(`SECOND POST on relay; OBSERVER posts ${seen.posts.length}`);
    if (seen.admits !== 1 || seen.posts.length !== 2) throw new Error("observer disagrees");
    console.log("OWN_KEY_DEMO OK");
  } finally {
    await admin?.close().catch(() => undefined);
    await joiner?.close().catch(() => undefined);
    await env?.stop().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.log(`OWN_KEY_DEMO FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
