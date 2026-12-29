import assert from "node:assert/strict";
import { test } from "node:test";
import type { JoinerView } from "../../src/session/ceremony/joiner_saga";
import type { ReadModels } from "../../src/session/session";
import { groupCheck, JOIN_CONNECT_AGAIN_ACTION, joinScreen } from "../../src/ui/join_view";
import { launchAdmin, launchJoiner, PhoneDisks, slotSeed, startCeremonyEnv, withThreadsRefused } from "../support/ceremony_harness";

// Session step 5: the Space route alone decides joining, and a Thread the relay refuses is named while the phone
// waits (03, "One owner, one lease"; the operator's decision not to let a phone in while one Thread refuses).

test("a refused Thread does not hold back the invitation check, keeps the phone waiting, and is named until it is live", { timeout: 300_000 }, async () => {
  const env = withThreadsRefused(await startCeremonyEnv());
  const admin = await launchAdmin(env, new PhoneDisks());
  const slot = env.takeSlot();
  const joiner = await launchJoiner(new PhoneDisks(), slotSeed(slot));
  try {
    const c = joiner.ceremony;
    await c.createKey();
    const request = await c.joinRequest();
    assert.ok(request.ok);
    const scanned = await admin.ceremony.scanRequest(request.value, { joinerRealm: `j-0${slot}` });
    assert.ok(scanned.ok);
    const key = c.state().publicKey!;
    assert.ok((await admin.ceremony.createInvitation(key)).ok);
    for (let i = 0; i < 100 && admin.ceremony.state()[0]?.step === "invitation_saved"; i++) await admin.ceremony.waitOnRelay(key);
    const offer = await admin.ceremony.offer(key);
    assert.ok(offer.ok);
    assert.ok((await c.reviewOffer(offer.value)).ok);
    assert.ok((await c.confirmOffer()).ok);

    // The Space is enough to check the invitation and sign the acceptance.
    assert.deepEqual(await c.verify(), { ok: true, value: null });
    assert.deepEqual(c.state().refusedThreads, [], "nothing is named before the phone waits");
    const acceptance = await c.acceptance();
    assert.ok(acceptance.ok);
    const threads = [env.group.thread.replica];
    assert.deepEqual(c.state().refusedThreads, threads);

    // Admitted in the Space, with a grant it cannot fetch: it keeps waiting. Each check redials the refused route, and
    // the name does not come and go with that.
    assert.ok((await admin.ceremony.scanAcceptance(acceptance.value)).ok);
    assert.ok((await admin.ceremony.admit(key)).ok);
    const seen: (readonly string[])[] = [];
    const off = c.subscribe((v) => seen.push(v.refusedThreads));
    for (let i = 0; i < 40 && c.session()!.read().status.phase !== "member"; i++) assert.deepEqual(await c.checkAdmitted(), { ok: true, value: false });
    assert.equal(c.session()!.read().status.phase, "member", "the Space says this key is in");
    assert.deepEqual(await c.checkAdmitted(), { ok: true, value: false });
    off();
    assert.equal(c.state().step, "acceptance_shown");
    assert.ok(seen.length > 0 && seen.every((named) => named.join() === threads.join()));

    // A grant this phone already holds does not let it in while the relay refuses its Thread.
    const review = c.session()!.reviewInvitation;
    c.session()!.reviewInvitation = async (...args) => {
      const r = await review(...args);
      return r.ok ? { ok: true, value: { ...r.value, canPostEverywhere: true } } : r;
    };
    assert.deepEqual(await c.checkAdmitted(), { ok: true, value: false });
    assert.equal(c.state().step, "acceptance_shown");
    c.session()!.reviewInvitation = review;

    // An ended Thread is not waited for, so it is not named; one that comes live is not refused any more.
    const session = c.session()!;
    const read = session.read;
    const shown = async (change: (models: ReadModels) => Partial<ReadModels>) => {
      session.read = () => ({ ...read(), ...change(read()) });
      await c.checkAdmitted();
      return c.state().refusedThreads;
    };
    assert.deepEqual(
      await shown((m) => ({ timelines: { ...m.timelines, [threads[0]!]: { ...m.timelines[threads[0]!]!, postRefusal: "thread ended" } } })),
      [],
    );
    assert.deepEqual(await shown(() => ({})), threads);
    assert.deepEqual(await shown((m) => ({ link: { ...m.link, routes: m.link.routes.map((r) => ({ ...r, connection: "live" as const })) } })), []);
  } finally {
    await joiner.close();
    await admin.close();
    await env.stop();
  }
});

test("the waiting screen names each refused Thread and offers Reconnect, unless a refusal says what to do", () => {
  const thread = `replica:treehouse:thread:${"AbCdEfGhIjKl".padEnd(43, "x")}#0`;
  const view = (extra: Partial<JoinerView>): JoinerView => ({
    step: "acceptance_shown",
    publicKey: "k",
    review: null,
    acceptance: "a",
    refusal: null,
    busy: false,
    canDiscard: true,
    discardBlocked: false,
    refusedThreads: [thread],
    ...extra,
  });
  const offered = (v: JoinerView) => joinScreen(v).actions.some((a) => a.id === JOIN_CONNECT_AGAIN_ACTION);
  assert.ok(joinScreen(view({})).refusedThreads!.includes(`thread check ${groupCheck(thread)},`));
  assert.ok(offered(view({ busy: true })) && !joinScreen(view({ busy: true })).actions.find((a) => a.id === JOIN_CONNECT_AGAIN_ACTION)!.disabled);
  for (const quiet of [view({ refusedThreads: [] }), view({ refusal: "relay_refused" }), view({ refusal: "revoked" }), view({ discardBlocked: true })]) {
    assert.equal(joinScreen(quiet).refusedThreads, null);
    assert.ok(!offered(quiet));
  }
});
