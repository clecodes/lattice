import assert from "node:assert/strict";
import { test } from "node:test";
import type { RejoinView } from "../../src/session/ceremony/rejoin";
import { JOIN_BACK_ACTION, rejoinChecks, rejoinScreen } from "../../src/ui/join_view";
import { ceremonyRefusalCopy } from "../../src/ui/strings";
import { setSession, takeButtons, takeRedirects } from "../support/screen_stubs";

// Row 636: the rejoin screen. The real src/app/rejoin.tsx over React Native stand-ins, and its pure view.

const view = (over: Partial<RejoinView> = {}): RejoinView => ({ offered: true, step: "request", request: "the request", review: null, acceptance: null, refusal: null, busy: false, redial: false, ...over });

async function render(over: { rejoin?: Partial<RejoinView> | null; stage?: string; loading?: boolean; error?: string | null }) {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { default: Rejoin } = await import("../../src/app/rejoin");
  const calls: string[] = [];
  const state = view(over.rejoin ?? {});
  const act = (name: string) => async () => (calls.push(name), { ok: true });
  setSession({
    rejoin: over.rejoin === null ? null : { state: () => state, subscribe: () => () => undefined, check: act("check"), cancel: act("cancel"), confirmOffer: act("confirm") },
    session: null,
    stage: over.stage ?? "group",
    loading: over.loading ?? false,
    error: over.error ?? null,
    retry: () => calls.push("retry"),
  });
  takeButtons();
  takeRedirects();
  const html = renderToStaticMarkup(React.createElement(Rejoin));
  const buttons = takeButtons();
  return { html, ids: buttons.map((b) => b.testID.replace("rejoin-", "")), press: (id: string) => buttons.find((b) => b.testID === `rejoin-${id}`)!.onPress(), calls, redirects: takeRedirects() };
}

test("each step shows its own actions, and a saved one can always be stopped", async () => {
  assert.deepEqual((await render({})).ids, ["share", "copy", "paste", JOIN_BACK_ACTION]);
  const review = { space: "replica:treehouse:space:AAAAAAAAAAAA", invitationId: "i", localRealm: "m", threads: [], relayAddresses: [] };
  assert.deepEqual((await render({ rejoin: { step: "offer_reviewed", review } })).ids, ["confirm", "cancel"]);
  assert.deepEqual((await render({ rejoin: { step: "routes_saved" } })).ids, ["retry", "cancel", JOIN_BACK_ACTION]);
  const refused = await render({ rejoin: { step: "routes_saved", refusal: "revoked" } });
  assert.deepEqual(refused.ids, ["retry", "paste", "cancel", JOIN_BACK_ACTION]);
  const waiting = await render({ rejoin: { step: "acceptance_shown", acceptance: "a" } });
  assert.deepEqual(waiting.ids, ["share", "copy", "sync", "cancel", JOIN_BACK_ACTION]);
  waiting.press("sync");
  waiting.press("cancel");
  assert.deepEqual(waiting.calls, ["check", "cancel"]);
});

test("it waits through its own reconnect, says why one failed, and otherwise hands back", async () => {
  for (const over of [{ rejoin: null, loading: true }, { rejoin: { step: "routes_saved" as const, redial: true } }]) {
    const connecting = await render(over);
    assert.deepEqual([connecting.ids, connecting.redirects], [[], []]);
  }
  const failed = await render({ rejoin: null, error: "local store unavailable" });
  assert.match(failed.html, /local store unavailable/);
  failed.press("connect_again");
  assert.deepEqual(failed.calls, ["retry"]);
  assert.deepEqual((await render({ rejoin: { offered: false } })).redirects, ["/threads"], "a member again");
  assert.deepEqual((await render({ rejoin: null })).redirects, ["/threads"], "a public demo role has no rejoin");
  assert.deepEqual((await render({ rejoin: null, stage: "key_mismatch" })).redirects, ["/"]);
});

test("the timer checks a saved step only while sync is on and asking again can help", () => {
  assert.equal(rejoinChecks(view({ step: "acceptance_shown" }), true), true);
  assert.equal(rejoinChecks(view({ step: "routes_saved", refusal: "relay_refused" }), true), true);
  assert.equal(rejoinChecks(view({ step: "acceptance_shown" }), false), false, "a check would turn sync on");
  assert.equal(rejoinChecks(view({ step: "acceptance_shown", refusal: "revoked" }), true), false);
  assert.equal(rejoinChecks(view({ step: "acceptance_shown", busy: true }), true), false);
  assert.equal(rejoinChecks(view(), true), false);
  assert.equal(rejoinScreen(view({ refusal: "wrong_replica" })).refusal, ceremonyRefusalCopy.wrong_replica);
});
