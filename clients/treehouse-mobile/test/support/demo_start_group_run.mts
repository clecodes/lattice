import { demoTransportRealm } from "../../src/demo/admission";
import { drive } from "./ceremony_harness";
import type { AdminPhone } from "./ceremony_harness";
import { startOwnKeyJoiner } from "./demo_ceremony_env";
import type { OwnKeyJoiner } from "./demo_ceremony_env";
import { adminFromApp, FounderDisks, founderPhone, founderSeedRefusals, freshObserver, observeSlots, postAndAwait, startDemoSlotsEnv, until } from "./demo_slots_env";
import type { DemoSlotsEnv, FounderPhone } from "./demo_slots_env";

// Row 641 (demo scaffolding; Core tier, loopback only): the runnable demo of "Start a group" on a local demo relay
// with slots (scripts/demo_relay_node.exs --slots-dir). A fresh key starts a group (its Space and its first Thread
// in two demo slots), lands in it and posts; a second fresh key joins through the invitation ceremony and posts;
// a freshly admitted observer judges both slots with lattice-client's observeTreehouse; the relay manifest's
// listed key is refused on both slots. Nothing is sent to any public relay and no seed is printed. From the repo
// root, once: `MIX_ENV=test ~/.asdf/shims/mix compile`, then `npm --prefix clients/treehouse-mobile run demo:start-group`.

const short = (realm: string) => `${realm.slice(0, "demo-key-".length + 8)}…`;
const label = (slot: number | undefined) => String(slot ?? 0).padStart(2, "0");

async function main(): Promise<void> {
  let env: DemoSlotsEnv | null = null;
  let founder: FounderPhone | null = null;
  let joiner: OwnKeyJoiner | null = null;
  let admin: AdminPhone | null = null;
  const disks = new FounderDisks();
  try {
    env = await startDemoSlotsEnv();
    console.log(`DEMO_ADMIT_READY ${new URL(env.admitOrigin).port}`);
    console.log(env.slotsReady);
    founder = await founderPhone(env, disks);
    // Create key, as on the Trust card: the wrapped custody asks the demo relay right away.
    await founder.custody.create();
    const admitted = await founder.ownKey.admission.ensure();
    if (!admitted.ok) throw new Error(`founder not admitted: ${admitted.reason}`);
    console.log(`FOUNDER admitted ${short(admitted.realm)}`);

    const view = await founder.startGroup.start("Demo group");
    if (!view.done) throw new Error(`start stopped at ${view.step}: ${view.refusal}`);
    const record = founder.local.provision()!;
    console.log(`STARTED space ${label(record.spaceSlot)} thread ${label(record.threadSlot)}`);

    const { stage, app } = await founder.launch();
    if (stage !== "group" || !app) throw new Error(`launch stage ${stage}`);
    if (app.routeConfig.localRealm !== demoTransportRealm(disks.publicKey)) throw new Error("the founder does not dial its demo realm");
    const thread = record.threadReplica!;
    const models = await until("the Group pulled", async () => {
      await app.session.syncNow();
      const m = app.session.read();
      return m.group && m.threads.threads.some((t) => t.replica === thread && t.held) ? m : null;
    });
    const title = models.threads.threads.find((t) => t.replica === thread)!.title;
    const canPost = models.abilities.replicas[thread]?.post?.allowed === true;
    const canInvite = models.abilities.replicas[record.spaceReplica!]?.issue_invitation?.allowed === true;
    console.log(`GROUP "${models.group!.name}" open; thread ${title}; can post ${canPost ? "yes" : "no"}; can invite ${canInvite ? "yes" : "no"}`);
    if (!canPost || !canInvite) throw new Error("the founder cannot post or invite");
    const founderPost = await postAndAwait(app.session, thread, "hello from the founder");
    console.log(`POSTED ${founderPost} on relay`);

    joiner = await startOwnKeyJoiner(env, 0);
    admin = await adminFromApp(founder, app);
    await joiner.phone.ceremony.createKey();
    const joinerAdmit = await joiner.ownKey.admission.ensure();
    if (!joinerAdmit.ok) throw new Error(`joiner not admitted: ${joinerAdmit.reason}`);
    const ready = await drive({ joiner: joiner.phone, admin, slot: 0, artifacts: {} }, { deadlineMs: 240_000 });
    if (ready !== "ready") throw new Error(`ceremony ${ready}`);
    const session = joiner.phone.ceremony.session();
    if (!session) throw new Error("no joiner session");
    const joinerPost = await postAndAwait(session, thread, "hello from the joiner");
    console.log(`JOINER admitted ${short(joinerAdmit.realm)}; CEREMONY ready; POSTED ${joinerPost} on relay`);

    const seen = await observeSlots(env, founder.local.group()!.routes, freshObserver());
    const by = (key: string) => seen.posts.filter((p) => p.author === key).length;
    const allHonored = seen.quarantined === 0;
    console.log(`OBSERVER members ${seen.members.length}; posts founder ${by(disks.publicKey)} joiner ${by(joiner.publicKey)}; ${allHonored ? "all honored" : `${seen.quarantined} not counted`}`);
    if (seen.members.length !== 2 || by(disks.publicKey) !== 1 || by(joiner.publicKey) !== 1 || !allHonored) throw new Error("observer disagrees");

    const seed = await founderSeedRefusals(env, founder.local.group()!.routes);
    if (seed.refused !== seed.tried || seed.admitStatus !== 409 || seed.admitError !== "key_in_use") throw new Error(`founder seed ${JSON.stringify(seed)}`);
    console.log(`FOUNDER SEED refused on both slots; admit ${seed.admitStatus} ${String(seed.admitError)}`);
    console.log("START_GROUP_DEMO OK");
  } finally {
    await admin?.close().catch(() => undefined);
    await joiner?.close().catch(() => undefined);
    await founder?.close().catch(() => undefined);
    await env?.stop().catch(() => undefined);
    disks.remove();
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.log(`START_GROUP_DEMO FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
