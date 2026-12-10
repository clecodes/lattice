import { buildGroup, testIdentity } from "./group_fixture";
import { startLocalRelay } from "./local_relay";
import type { LocalRelay } from "./local_relay";
import { advertised, allLive, observe, openRelayPhone, routeFor, until } from "./relay_loss";
import type { Phone, RelaySnapshot } from "./relay_loss";

// Row 625 (AF-1 relay loss, demo of the mechanism; Core tier, loopback only): a local BEAM relay
// (`pilot_node.exs`) admits the admin, members A and B and an observer. Phone A (the real app session over
// node:sqlite) syncs and posts; the relay is killed, its logs are rewritten empty and it boots again on the same
// ports with the same relay key; ordinary sync does not bring the history back; A checks the relay's copy and
// sends its held copy; a fresh phone B pulls everything and the observer's own pull, judged by lattice-client's
// observeTreehouse, equals what it saw before. Nothing is sent to any public relay, and no seed is printed.
// From the repo root, once: `MIX_ENV=test ~/.asdf/shims/mix compile`, then
// `npm --prefix clients/treehouse-mobile run demo:relay-loss`.

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function main(): Promise<void> {
  let relay: LocalRelay | null = null;
  const phones: Phone[] = [];
  try {
    const group = await buildGroup({ members: 2 });
    const [a, b] = group.members as [(typeof group.members)[0], (typeof group.members)[0]];
    const observer = testIdentity("observer");
    relay = await startLocalRelay(group, [group.admin, a, b, observer]);
    const live = relay;
    const space = routeFor(live, group.space.replica);
    const thread = routeFor(live, group.thread.replica);

    const phoneA = await openRelayPhone(a, group, live);
    phones.push(phoneA);
    await until(
      "phone A pulled the group",
      async () => {
        await phoneA.app.session.syncNow();
        return (await phoneA.held(thread.replica)).length === group.thread.frames.length && (await phoneA.held(space.replica)).length === group.space.frames.length;
      },
      120_000,
    );
    const posted = await phoneA.app.session.postMessage(thread.replica, "phone A, before the relay lost its copy");
    if (!posted.ok) throw new Error(`post refused: ${posted.reason}`);
    await until(
      "phone A's held ids equal the relay's",
      async () => {
        await phoneA.app.session.syncNow();
        const relayThread = await advertised(observer, thread);
        return (
          same(await phoneA.held(space.replica), await advertised(observer, space)) &&
          same(await phoneA.held(thread.replica), relayThread) &&
          relayThread.includes(posted.value.id)
        );
      },
      120_000,
    );
    const before: RelaySnapshot = await observe(observer, group, live);
    console.log(`BEFORE space ${before.space.length} thread ${before.thread.length} posts ${before.posts.length} members ${before.members.length}`);

    let wentDown = false;
    const off = phoneA.app.session.subscribe(
      (m) => m.link,
      (link) => {
        if (link.routes.some((r) => r.connection !== "live")) wentDown = true;
      },
    );
    await live.wipeAndRestart();
    const emptied = await observe(observer, group, live);
    if (emptied.space.length + emptied.thread.length !== 0) throw new Error("the relay still holds frames after the wipe");
    console.log(`RELAY WIPED AND RESTARTED (same address, same relay key); observer sees ${emptied.space.length}/${emptied.thread.length}`);
    await until("phone A redialed", () => wentDown && allLive(phoneA), 180_000);
    off();

    await phoneA.app.session.syncNow();
    const afterSync = [await advertised(observer, space), await advertised(observer, thread)];
    if (afterSync[1]!.includes(posted.value.id)) throw new Error("ordinary sync took phone A's post");
    if (afterSync[0]!.length >= before.space.length || afterSync[1]!.length >= before.thread.length) throw new Error("ordinary sync reseeded the relay");
    console.log(
      `ORDINARY SYNC: relay holds ${afterSync[0]!.length}/${before.space.length} and ${afterSync[1]!.length}/${before.thread.length}; phone A's own post not taken (pending)`,
    );

    const check = await phoneA.app.session.checkRelayCopy();
    if (!check.ok) throw new Error(`check refused: ${check.reason}`);
    const verdicts = check.value.routes.map((r) => r.verdict);
    if (!verdicts.every((v) => v === "relay_empty")) throw new Error(`check: ${verdicts.join(", ")}`);
    console.log("CHECK: relay_empty on both routes");

    const sent = await phoneA.app.session.sendHeldCopyToRelay();
    if (!sent.ok) throw new Error(`send refused: ${sent.reason}`);
    if (sent.value.stopped) throw new Error(`send stopped: ${sent.value.stopped.reason}`);
    if (!sent.value.routes.every((r) => r.complete)) throw new Error("send incomplete");
    if (sent.value.unrouted.length > 0) throw new Error(`held with no route: ${sent.value.unrouted.join(", ")}`);
    const [sentSpace, sentThread] = sent.value.routes;
    console.log(`SENT space ${sentSpace!.relayNowHolds} thread ${sentThread!.relayNowHolds}; relay now holds everything phone A holds`);

    const phoneB = await openRelayPhone(b, group, live);
    phones.push(phoneB);
    await until(
      "phone B pulled everything",
      async () => {
        await phoneB.app.session.syncNow();
        return same(await phoneB.held(space.replica), before.space) && same(await phoneB.held(thread.replica), before.thread);
      },
      120_000,
    );
    const after = await observe(observer, group, live);
    const idsSame = same(after.space, before.space) && same(after.thread, before.thread);
    const judgedSame = same(after.posts, before.posts) && same(after.members, before.members) && same(after.grants, before.grants);
    console.log(
      `FRESH MEMBER B pulled ${(await phoneB.held(space.replica)).length}/${(await phoneB.held(thread.replica)).length}; OBSERVER ids identical to BEFORE: ${idsSame ? "yes" : "no"}; judged posts, members, grants equal: ${judgedSame ? "yes" : "no"}`,
    );
    if (!idsSame || !judgedSame) throw new Error("observer disagrees with BEFORE");

    const fromB = await phoneB.app.session.postMessage(thread.replica, "phone B, after the reseed");
    if (!fromB.ok) throw new Error(`B's post refused: ${fromB.reason}`);
    await until(
      "phone A sees B's post",
      async () => {
        await phoneB.app.session.syncNow();
        await phoneA.app.session.syncNow();
        return (await phoneA.held(thread.replica)).includes(fromB.value.id);
      },
      120_000,
    );
    console.log("B POSTED after the reseed; A sees it");
    console.log(
      "CLAIM: demo of the mechanism on one relay with unchanged routes and relay key; the operator can read everything that was sent. Not R16 (new-identity relay), not founder or phone loss.",
    );
    console.log("RELAY_LOSS_DEMO OK");
  } finally {
    for (const phone of phones) await phone.close().catch(() => undefined);
    await relay?.kill().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.log(`RELAY_LOSS_DEMO FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
