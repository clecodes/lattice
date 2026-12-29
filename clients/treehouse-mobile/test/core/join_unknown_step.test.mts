import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { launchStage } from "../../src/ui/onboarding_view";
import { afterDiscard, discardingScreen, JOIN_DISCARD_ACTION, JOIN_RECONNECT_ACTION, joinScreen, nextDiscardPhase, reconnectFailedScreen, runDiscardAction } from "../../src/ui/join_view";
import type { DiscardActionPorts, DiscardPhase } from "../../src/ui/join_view";
import { OTHER_KEY_UNRECOGNIZED, UNRECOGNIZED_STEP } from "../../src/session/ceremony/joiner_saga";
import type { JoinerView } from "../../src/session/ceremony/joiner_saga";
import { launchJoiner, PhoneDisks } from "../support/ceremony_harness";

// Plan 693 step 3: a saved joiner step this build does not know (written by a newer build) reads, and can be
// discarded. Behaviour only: the views are pure functions and the saga runs over memory disks. There is no render
// harness, so join.tsx's wiring of these functions is not exercised here.

const seed = () => new Uint8Array(randomBytes(32));
const view = (step: string, publicKey: string | null = "k"): JoinerView => ({ step: step as JoinerView["step"], publicKey, review: null, acceptance: null, refusal: null, busy: false, canDiscard: false, discardBlocked: false, refusedThreads: [] });

/** A phone whose saved joiner record, for its own key, is at `step`. */
async function phoneAt(step: string, group = false) {
  const disks = new PhoneDisks();
  const s = seed();
  const first = await launchJoiner(disks, s);
  assert.ok((await first.ceremony.createKey()).ok);
  const publicKey = first.ceremony.state().publicKey!;
  await first.local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: step as never, recipient: publicKey });
  if (group) await first.local.saveGroup({ localRealm: "j-00", space: "replica:treehouse:space:AAAAAAAAAAAAAAAA", routes: [] });
  await first.close();
  const phone = await launchJoiner(disks, s);
  const stageOf = () =>
    launchStage({ custody: "available", ceremonyStep: phone.local.ceremony(JOINER_CEREMONY_ID)?.step ?? null, groupSaved: phone.local.group() !== null, ceremonyOwnKey: true });
  return { phone, stageOf };
}

test("a record with an unknown step shows a body and one enabled discard action; the view's own empty steps stay as they were", () => {
  for (const step of ["future_step", UNRECOGNIZED_STEP]) {
    const shown = joinScreen(view(step));
    assert.ok(shown.body.length > 0);
    assert.deepEqual(shown.actions.map((a) => [a.id, a.disabled]), [[JOIN_DISCARD_ACTION, false]]);
    assert.equal(joinScreen({ ...view(step), busy: true }).actions[0]!.disabled, true, "disabled while a step runs");
  }
  for (const step of ["no_key", "key_unavailable"]) assert.deepEqual(joinScreen(view(step, null)).actions, [], `${step} keeps its empty screen`);
});

test("a saved step named like the view's own no_key or key_unavailable is unrecognised, offered the discard, and discarded", async () => {
  for (const step of ["no_key", "key_unavailable"]) {
    const { phone, stageOf } = await phoneAt(step);
    try {
      assert.equal(stageOf(), "joining", `${step}: the launch routes to /join`);
      assert.equal(phone.ceremony.state().step, UNRECOGNIZED_STEP);
      assert.deepEqual(joinScreen(phone.ceremony.state()).actions.map((a) => a.id), [JOIN_DISCARD_ACTION]);
      assert.deepEqual(await phone.ceremony.discardUnrecognized(), { ok: true, value: null });
      assert.equal(phone.local.ceremony(JOINER_CEREMONY_ID), null);
    } finally {
      await phone.close();
    }
  }
});

test("after a discard: wait while the reconnect runs, leave on any other stage (even with an earlier error), fail only when still joining with an error", () => {
  const facts = (over: Partial<Parameters<typeof afterDiscard>[0]>) => afterDiscard({ loading: false, stage: "joining", error: null, freshJoiner: false, ...over });
  // The first render after the discard: the old stage, the error the same update cleared, no new joiner yet.
  assert.equal(facts({}), "wait");
  assert.equal(facts({ loading: true, stage: "group" }), "wait", "still installing the session");
  // Finished, whether or not a render ever saw it running (a fast reconnect settles between two renders).
  assert.equal(facts({ stage: "onboarding" }), "leave");
  assert.equal(facts({ stage: "group" }), "leave", "a saved Group leaves through / too");
  assert.equal(facts({ stage: "group", error: "history_invalid (x)" }), "leave", "the tabs show the error");
  assert.equal(facts({ stage: "key_unavailable", error: "locked" }), "leave", "the problem card shows it");
  assert.equal(facts({ error: "local store unavailable" }), "failed", "an immediate failure shows its error");
  assert.equal(facts({ freshJoiner: true }), "resume", "a finished connect still joining shows its new ceremony");
  assert.deepEqual(discardingScreen().actions, [], "nothing to press while the reconnect runs");
});

test("a second discard press while one is under way changes nothing; only a refused delete returns to idle", () => {
  assert.equal(nextDiscardPhase("idle", "press"), "deleting");
  assert.equal(nextDiscardPhase("deleting", "press"), "deleting", "a second press during the delete is ignored");
  assert.equal(nextDiscardPhase("deleting", "deleted"), "reconnecting");
  assert.equal(nextDiscardPhase("reconnecting", "press"), "reconnecting", "a second press during the reconnect is ignored");
  // The second press's not_open refusal, had it run, cannot clear a discard that already deleted the record.
  assert.equal(nextDiscardPhase("reconnecting", "refused"), "reconnecting");
  assert.equal(nextDiscardPhase("deleting", "refused"), "idle", "a refused delete leaves the screen usable");
  assert.equal(nextDiscardPhase("reconnecting", "resumed"), "idle");
});

/** The Join screen's discard ports over a phase held like its ref, counting the provider's retry() calls. */
function screenPorts(joiner: DiscardActionPorts["joiner"], left = () => false) {
  let phase: DiscardPhase = "idle";
  const seen = { retries: 0 };
  const ports: DiscardActionPorts = {
    phase: () => phase,
    advance: (event) => {
      phase = nextDiscardPhase(phase, event);
    },
    joiner,
    retry: () => {
      seen.retries++;
    },
    left,
  };
  return { ports, seen, phase: () => phase };
}

test("the same discard dispatched twice deletes the record once, reconnects once, and the second press cannot undo it", async () => {
  const { phone, stageOf } = await phoneAt("future_step");
  try {
    let calls = 0;
    const screen = screenPorts({
      discardGroup: async () => assert.fail("not the Group discard"),
      discardUnrecognized: () => {
        calls++;
        return phone.ceremony.discardUnrecognized();
      },
    });
    assert.deepEqual(await Promise.all([runDiscardAction(JOIN_DISCARD_ACTION, screen.ports), runDiscardAction(JOIN_DISCARD_ACTION, screen.ports)]), [true, true]);
    assert.equal(screen.phase(), "reconnecting");
    assert.equal(screen.seen.retries, 1);
    assert.equal(phone.local.ceremony(JOINER_CEREMONY_ID), null);
    assert.equal(stageOf(), "onboarding");
    // A late third press after the record is gone is ignored too, not refused back to idle.
    assert.equal(await runDiscardAction(JOIN_DISCARD_ACTION, screen.ports), true);
    assert.equal(screen.phase(), "reconnecting");
    assert.equal(calls, 1, "the saga's discard ran once for all three presses");
  } finally {
    await phone.close();
  }
});

test("the reconnect action calls the provider's retry with no joiner, and only while a discard is reconnecting", async () => {
  const idle = screenPorts(null);
  assert.equal(await runDiscardAction(JOIN_RECONNECT_ACTION, idle.ports), true);
  assert.equal(idle.seen.retries, 0, "no discard under way: nothing to reconnect for");
  const failed = screenPorts({ discardUnrecognized: async () => ({ ok: true }), discardGroup: async () => assert.fail("not the Group discard") });
  assert.equal(await runDiscardAction(JOIN_DISCARD_ACTION, failed.ports), true);
  assert.equal(failed.seen.retries, 1);
  failed.ports.joiner = null; // the failed reconnect cleared the joiner
  assert.equal(await runDiscardAction(JOIN_RECONNECT_ACTION, failed.ports), true);
  assert.equal(failed.seen.retries, 2);
  assert.equal(await runDiscardAction("retry", failed.ports), false, "other ids are the ceremony's");
});

test("a discard that ends after the person chose a public demo role does not reconnect that role's session", async () => {
  let left = false;
  let written!: () => void;
  const write = new Promise<void>((resolve) => (written = resolve));
  const screen = screenPorts(
    { discardUnrecognized: () => write.then(() => ({ ok: true })), discardGroup: async () => assert.fail("not the Group discard") },
    () => left,
  );
  const pressed = runDiscardAction(JOIN_DISCARD_ACTION, screen.ports);
  assert.equal(screen.phase(), "deleting");
  left = true;
  written();
  await pressed;
  assert.equal(screen.phase(), "idle", "the screen follows the new stage");
  assert.equal(screen.seen.retries, 0);
});

test("a discard that is refused or throws returns to idle and does not reconnect", async () => {
  for (const discardUnrecognized of [async () => ({ ok: false }), async () => Promise.reject(new Error("disk"))]) {
    const screen = screenPorts({ discardUnrecognized, discardGroup: async () => assert.fail("not the Group discard") });
    assert.equal(await runDiscardAction(JOIN_DISCARD_ACTION, screen.ports), true);
    assert.equal(screen.phase(), "idle");
    assert.equal(screen.seen.retries, 0);
  }
});

test("a discarded record whose reconnect failed shows the error and one enabled reconnect action", () => {
  const shown = reconnectFailedScreen("the key store did not answer");
  assert.equal(shown.body, "the key store did not answer");
  assert.deepEqual(shown.actions.map((a) => [a.id, a.disabled]), [[JOIN_RECONNECT_ACTION, false]]);
});

test("discarding an unknown step deletes the record and the launch stage is no longer joining", async () => {
  const { phone, stageOf } = await phoneAt("future_step");
  try {
    assert.equal(phone.ceremony.state().step, UNRECOGNIZED_STEP);
    assert.equal(stageOf(), "joining");
    assert.ok(joinScreen(phone.ceremony.state()).actions.some((a) => a.id === JOIN_DISCARD_ACTION && !a.disabled));

    assert.deepEqual(await phone.ceremony.discardUnrecognized(), { ok: true, value: null });
    assert.equal(phone.local.ceremony(JOINER_CEREMONY_ID), null, "no joiner record remains");
    assert.equal(stageOf(), "onboarding");
  } finally {
    await phone.close();
  }
});

test("after a discard the ceremony saves nothing again: a request asked for at the exposed key_ready writes no record", async () => {
  const { phone, stageOf } = await phoneAt("future_step");
  try {
    // A request queued behind the discard (the Join screen's key_ready effect on the stale ceremony), and one after.
    const discard = phone.ceremony.discardUnrecognized();
    const queued = phone.ceremony.joinRequest();
    assert.deepEqual(await discard, { ok: true, value: null });
    assert.equal(phone.ceremony.state().step, "key_ready", "the stale ceremony now shows key_ready");
    assert.deepEqual(await queued, { ok: false, reason: "not_open" });
    assert.deepEqual(await phone.ceremony.joinRequest(), { ok: false, reason: "not_open" });
    assert.equal(phone.local.ceremony(JOINER_CEREMONY_ID), null, "no record was written back");
    assert.equal(stageOf(), "onboarding");
  } finally {
    await phone.close();
  }
});

test("with a saved Group, discarding an unknown step leaves the group stage", async () => {
  const { phone, stageOf } = await phoneAt("future_step", true);
  try {
    assert.equal(stageOf(), "joining");
    assert.ok((await phone.ceremony.discardUnrecognized()).ok);
    assert.equal(stageOf(), "group");
  } finally {
    await phone.close();
  }
});

test("discardUnrecognized never deletes a record with a step this build knows", async () => {
  const disks = new PhoneDisks();
  const phone = await launchJoiner(disks, seed());
  try {
    assert.ok((await phone.ceremony.createKey()).ok);
    assert.ok((await phone.ceremony.joinRequest()).ok);
    const before = JSON.parse(JSON.stringify(phone.local.ceremony(JOINER_CEREMONY_ID)));
    assert.deepEqual(await phone.ceremony.discardUnrecognized(), { ok: false, reason: "not_open" });
    assert.deepEqual(phone.local.ceremony(JOINER_CEREMONY_ID), before);
    assert.ok((await phone.ceremony.joinRequest()).ok, "a refused discard leaves the ceremony usable");
  } finally {
    await phone.close();
  }
});

test("a subscriber that asks for a request on the discard's busy notice runs after the discard, and writes nothing", async () => {
  const { phone, stageOf } = await phoneAt("future_step");
  try {
    let queued: Promise<unknown> | null = null;
    let asked = false;
    const unsubscribe = phone.ceremony.subscribe((v) => {
      if (asked || !v.busy) return;
      asked = true; // one-shot: the request's own busy notice reaches this listener too
      queued = phone.ceremony.joinRequest();
    });
    const discarded = await phone.ceremony.discardUnrecognized();
    unsubscribe();
    assert.deepEqual(discarded, { ok: true, value: null }, "the discard was not overtaken");
    assert.deepEqual(await queued, { ok: false, reason: "not_open" });
    assert.equal(phone.local.ceremony(JOINER_CEREMONY_ID), null);
    assert.equal(stageOf(), "onboarding");
    assert.equal(phone.ceremony.state().busy, false);
  } finally {
    await phone.close();
  }
});

test("another key's record at an unknown step over a saved Group: update the app, and nothing on this phone is changed", async () => {
  const disks = new PhoneDisks();
  const s = seed();
  const first = await launchJoiner(disks, s);
  assert.ok((await first.ceremony.createKey()).ok);
  const other = { side: "joiner" as const, step: "future_step" as never, recipient: Buffer.from(randomBytes(32)).toString("base64") };
  const group = { localRealm: "j-00", space: "replica:treehouse:space:AAAAAAAAAAAAAAAA", routes: [] };
  await first.local.saveCeremony(JOINER_CEREMONY_ID, other);
  await first.local.saveGroup(group);
  const epochs = first.local.setting("replicaStoreEpochs");
  await first.close();
  const phone = await launchJoiner(disks, s);
  try {
    assert.equal(launchStage({ custody: "available", ceremonyStep: "future_step", groupSaved: true, ceremonyOwnKey: false }), "joining", "the launch shows /join");
    assert.equal(phone.ceremony.state().step, OTHER_KEY_UNRECOGNIZED);
    const shown = joinScreen(phone.ceremony.state());
    assert.match(shown.title, /update the app/i);
    assert.deepEqual([shown.panel, shown.actions, shown.refusal], ["none", [], null]);

    for (const refused of [await phone.ceremony.joinRequest(), await phone.ceremony.reviewOffer("x"), await phone.ceremony.confirmOffer(), await phone.ceremony.discardUnrecognized(), await phone.ceremony.discardGroup()])
      assert.deepEqual(refused, { ok: false, reason: "not_open" });
    assert.equal(phone.ceremony.state().step, OTHER_KEY_UNRECOGNIZED);
    assert.deepEqual(joinScreen(phone.ceremony.state()).actions, [], "a refused step adds no way out");
    assert.deepEqual(phone.local.ceremony(JOINER_CEREMONY_ID), other);
    assert.deepEqual(phone.local.group(), group);
    assert.deepEqual(phone.local.setting("replicaStoreEpochs"), epochs);
  } finally {
    await phone.close();
  }
});

test("another key's unknown record without a saved Group leaves joining as it was", async () => {
  const disks = new PhoneDisks();
  const s = seed();
  const first = await launchJoiner(disks, s);
  assert.ok((await first.ceremony.createKey()).ok);
  await first.local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: "future_step" as never, recipient: Buffer.from(randomBytes(32)).toString("base64") });
  await first.close();
  const phone = await launchJoiner(disks, s);
  try {
    assert.equal(phone.ceremony.state().step, "key_ready");
    assert.ok((await phone.ceremony.joinRequest()).ok);
    assert.equal(phone.ceremony.state().step, "request_shown");
    // An offer is read, not refused as it is over a saved Group.
    const read = await phone.ceremony.reviewOffer("x");
    assert.ok(!read.ok && read.reason !== "not_open", "the paste reaches the offer reader");
  } finally {
    await phone.close();
  }
});
