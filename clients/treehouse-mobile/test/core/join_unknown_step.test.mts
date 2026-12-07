import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { launchStage } from "../../src/ui/onboarding_view";
import { JOIN_DISCARD_ACTION, JOIN_RECONNECT_ACTION, joinScreen, reconnectFailedScreen } from "../../src/ui/join_view";
import type { JoinerView } from "../../src/session/ceremony/joiner_saga";
import { launchJoiner, PhoneDisks } from "../support/ceremony_harness";

// Plan 693 step 3: a saved joiner step this build does not know (written by a newer build) reads, and can be
// discarded. Behaviour only: the views are pure functions and the saga runs over memory disks.

const seed = () => new Uint8Array(randomBytes(32));
const view = (step: string): JoinerView => ({ step: step as JoinerView["step"], publicKey: "k", review: null, acceptance: null, refusal: null, busy: false });

test("a record with an unknown step shows a body and one enabled discard action; known empty steps stay as they were", () => {
  const shown = joinScreen(view("future_step"));
  assert.ok(shown.body.length > 0);
  assert.deepEqual(shown.actions.map((a) => [a.id, a.disabled]), [[JOIN_DISCARD_ACTION, false]]);
  assert.equal(joinScreen({ ...view("future_step"), busy: true }).actions[0]!.disabled, true, "disabled while a step runs");
  for (const step of ["no_key", "key_unavailable"]) assert.deepEqual(joinScreen(view(step)).actions, [], `${step} keeps its empty screen`);
});

test("a discarded record whose reconnect failed shows the error and one enabled reconnect action", () => {
  const shown = reconnectFailedScreen("the key store did not answer");
  assert.equal(shown.body, "the key store did not answer");
  assert.deepEqual(shown.actions.map((a) => [a.id, a.disabled]), [[JOIN_RECONNECT_ACTION, false]]);
});

test("discarding an unknown step deletes the record and the launch stage is no longer joining", async () => {
  const disks = new PhoneDisks();
  const s = seed();
  const first = await launchJoiner(disks, s);
  assert.ok((await first.ceremony.createKey()).ok);
  const publicKey = first.ceremony.state().publicKey!;
  await first.local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: "future_step" as never, recipient: publicKey });
  await first.close();

  const phone = await launchJoiner(disks, s);
  try {
    const stageOf = () =>
      launchStage({ custody: "available", ceremonyStep: phone.local.ceremony(JOINER_CEREMONY_ID)?.step ?? null, groupSaved: phone.local.group() !== null, ceremonyOwnKey: true });
    assert.equal(phone.ceremony.state().step, "future_step");
    assert.equal(stageOf(), "joining");
    assert.ok(joinScreen(phone.ceremony.state()).actions.some((a) => a.id === JOIN_DISCARD_ACTION && !a.disabled));

    assert.deepEqual(await phone.ceremony.discardUnrecognized(), { ok: true, value: null });
    assert.equal(phone.local.ceremony(JOINER_CEREMONY_ID), null, "no joiner record remains");
    assert.notEqual(stageOf(), "joining");
    assert.equal(stageOf(), "onboarding");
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
  } finally {
    await phone.close();
  }
});
