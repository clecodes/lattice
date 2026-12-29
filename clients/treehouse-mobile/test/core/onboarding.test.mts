import assert from "node:assert/strict";
import { test } from "node:test";

// M2.1 onboarding as pure view helpers. References: 03's ceremony steps and the session's closed
// CeremonyRefusal list (CEREMONY_REFUSALS), and 04's launch rules as the typed helpers state them. No doc prose
// is read here.

test("launch stage by key and saved group", async () => {
  const { launchStage, onboardingStart } = await import("../../src/ui/onboarding_view");
  const at = (custody: "none" | "available" | "unavailable", ceremonyStep: string | null, groupSaved: boolean) =>
    launchStage({ custody, ceremonyStep, groupSaved });
  assert.equal(at("none", null, false), "onboarding", "no key: Welcome");
  assert.equal(at("unavailable", null, false), "key_unavailable", "a key store that does not answer is never 'no key'");
  assert.equal(at("unavailable", "acceptance_shown", true), "key_unavailable");
  assert.equal(at("available", null, false), "onboarding", "a key and nothing else: back to Choose");
  assert.equal(at("available", "key_ready", false), "onboarding");
  for (const step of ["request_shown", "routes_saved", "invitation_verified", "acceptance_shown", "admitted"])
    assert.equal(at("available", step, step !== "request_shown"), "joining", `${step} resumes the ceremony`);
  assert.equal(at("available", "ready", true), "group");
  assert.equal(at("available", null, true), "group", "a saved Group without a ceremony record opens");
  // A Group bound to a key this phone does not hold now is the key_mismatch problem, never onboarding (row 624).
  assert.equal(at("none", "acceptance_shown", true), "key_mismatch", "key missing with a saved Group: never a new key");
  assert.equal(at("none", null, true), "key_mismatch");
  assert.equal(at("none", "routes_saved", false), "key_mismatch");
  assert.equal(at("none", "request_shown", false), "onboarding", "nothing bound before routes_saved");
  const other = (step: string, groupSaved: boolean) => launchStage({ custody: "available", ceremonyStep: step, groupSaved, ceremonyOwnKey: false });
  assert.equal(other("acceptance_shown", true), "key_mismatch", "another key's ceremony is never resumed");
  assert.equal(other("ready", true), "key_mismatch");
  assert.equal(other("request_shown", false), "joining", "an unbound request of another key may be replaced");
  const { problemLine } = await import("../../src/ui/onboarding_view");
  const { identityMismatchCopy, phaseCopy } = await import("../../src/ui/strings");
  assert.equal(problemLine("key_mismatch", "none"), identityMismatchCopy.key_missing);
  assert.equal(problemLine("key_mismatch", "available"), phaseCopy.identity_mismatch);
  assert.equal(problemLine("joining", "available"), null);
  assert.equal(onboardingStart("none"), "/onboarding/welcome");
  assert.equal(onboardingStart("available"), "/onboarding/choose", "returning with a key goes straight to Choose");
});

test("every CeremonyRefusal has one line of copy", async () => {
  const { CEREMONY_REFUSALS, ARTIFACT_ERRORS, ceremonyRefusal } = await import("../../src/session/outcomes");
  const { ceremonyRefusalCopy } = await import("../../src/ui/strings");
  assert.deepEqual(Object.keys(ceremonyRefusalCopy).sort(), [...CEREMONY_REFUSALS].sort());
  for (const reason of CEREMONY_REFUSALS) {
    const line = ceremonyRefusalCopy[reason];
    assert.ok(line.trim().length > 0 && !line.includes("\n"), `${reason} has one line`);
  }
  for (const error of ARTIFACT_ERRORS) assert.ok((CEREMONY_REFUSALS as readonly string[]).includes(error));
  // The union stays closed: an unknown thrown string is "quarantined".
  assert.equal(ceremonyRefusal(new Error("something_new")), "quarantined");
  assert.equal(ceremonyRefusal(new Error("stale_scope")), "stale_scope");
  const { joinScreen } = await import("../../src/ui/join_view");
  const shown = joinScreen({ step: "routes_saved", publicKey: "k", review: null, acceptance: null, refusal: "relay_refused", busy: false, canDiscard: false, discardBlocked: false, refusedThreads: [] });
  assert.equal(shown.refusal, ceremonyRefusalCopy.relay_refused);
  assert.deepEqual(shown.actions.map((a) => a.id), ["retry", "paste"], "after a refusal: Try again, or paste a new offer");
  // After the acceptance: Paste only once the saved invitation can no longer admit (row 624).
  const at = (step: "acceptance_shown" | "admitted", refusal: (typeof CEREMONY_REFUSALS)[number] | null) =>
    joinScreen({ step, publicKey: "k", review: null, acceptance: "a", refusal, busy: false, canDiscard: false, discardBlocked: false, refusedThreads: [] });
  assert.deepEqual(at("acceptance_shown", null).actions.map((a) => a.id), ["share", "copy", "sync"]);
  assert.deepEqual(at("acceptance_shown", "revoked").actions.map((a) => a.id), ["share", "copy", "sync", "paste"]);
  assert.deepEqual(at("acceptance_shown", "stale_scope").actions.map((a) => a.id), ["share", "copy", "sync", "paste"]);
  assert.deepEqual(at("acceptance_shown", "relay_refused").actions.map((a) => a.id), ["share", "copy", "sync"]);
  // Admitted, then removed: no "You're in" and no Open.
  assert.equal(at("admitted", null).panel, "ready");
  const removed = at("admitted", "member_removed");
  assert.notEqual(removed.panel, "ready");
  assert.equal(removed.actions.some((a) => a.id === "open"), false);
  assert.equal(removed.refusal, ceremonyRefusalCopy.member_removed);
  // A failed save or sync is not a lost admission: Open stays, with the reason shown.
  const unsaved = at("admitted", "storage_failed");
  assert.equal(unsaved.panel, "ready");
  assert.ok(unsaved.actions.some((a) => a.id === "open"));
});

test("Choose explains group setup without a Start action", async () => {
  const { chooseView, keyCreationView, trustCardLines } = await import("../../src/ui/onboarding_view");
  const { HOSTING_SENTENCE, KEY_CREATION_FAILED, onboarding } = await import("../../src/ui/strings");
  const choose = chooseView();
  assert.deepEqual(choose.actions.map((a) => a.id), ["join"], "Join is the one action");
  assert.equal(choose.start.explanation, onboarding.startNotHere);
  assert.match(choose.start.explanation, /relay operator/i);
  // The trust card: the approved hosting sentence first, then three points.
  const lines = trustCardLines();
  assert.equal(lines[0], HOSTING_SENTENCE);
  assert.equal(lines.length, 4);
  // Key creation: a failure shows 04's line with Retry, never a fallback.
  assert.deepEqual(keyCreationView({ state: "failed" }), { button: onboarding.retry, disabled: false, error: KEY_CREATION_FAILED });
  assert.equal(keyCreationView({ state: "creating" }).disabled, true);
});

test("the tabs hand back to / once a stage other than the Group is known (#267 review)", async () => {
  const { tabsLeaveFor } = await import("../../src/ui/onboarding_view");
  assert.equal(tabsLeaveFor(null), false, "no stage: connecting, or a failed connect showing its banner");
  assert.equal(tabsLeaveFor("group"), false);
  for (const stage of ["onboarding", "joining", "key_unavailable", "key_mismatch"] as const)
    assert.equal(tabsLeaveFor(stage), true, `${stage} is routed by /`);
});

test("Review lists the offered threads, not only their count (#267 review)", async () => {
  const { joinScreen, groupCheck } = await import("../../src/ui/join_view");
  const review = (threads: { replica: string; archived: boolean }[]) =>
    joinScreen({
      step: "offer_reviewed",
      publicKey: "k",
      review: { space: "replica:treehouse:space:SpaceNonce01", invitationId: "i", localRealm: "m-1", threads, relayAddresses: ["ws://relay:1"] },
      acceptance: null,
      refusal: null,
      busy: false,
      canDiscard: false,
      discardBlocked: false,
      refusedThreads: [],
    }).body;
  const a = { replica: "replica:treehouse:thread:AaaaNonce0001", archived: false };
  const b = { replica: "replica:treehouse:thread:BbbbNonce0002", archived: true };
  const c = { replica: "replica:treehouse:thread:CcccNonce0003", archived: false };
  const lines = review([a, b]).split("\n");
  assert.ok(lines.includes("2 threads"));
  assert.ok(lines.includes(`Thread check ${groupCheck(a.replica)}`));
  assert.ok(lines.includes(`Thread check ${groupCheck(b.replica)} (archived)`));
  assert.notEqual(review([a, b]), review([a, c]), "the same count with another thread reads differently");
});
