import assert from "node:assert/strict";
import { test } from "node:test";
import { setSession, takeButtons, takeRedirects } from "../support/screen_stubs";

// Row 675 (demo scaffolding; Core evidence): the join screen renders its demo slot and wires it to the session.
// The real src/app/join.tsx and src/demo/JoinStatus.tsx, over React Native stand-ins.

type Status = import("../../src/demo/copy").DemoOwnKeyStatus;

async function render(over: { stage?: string; step?: string; identity?: unknown; joiner?: unknown; error?: string | null; refusedThreads?: string[]; release?: boolean; status?: Status | null; line?: string | null }) {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { default: Join } = await import("../../src/app/join");
  const { joinStatusSlot } = await import("../../src/demo/JoinStatus");
  const calls: string[] = [];
  const status = over.status ?? null;
  const view = { step: over.step ?? "routes_saved", publicKey: "k", review: null, acceptance: null, refusal: null, busy: false, canDiscard: false, discardBlocked: false, refusedThreads: over.refusedThreads ?? [] };
  setSession({
    lease: 1,
    joiner: over.joiner === undefined ? { state: () => view, subscribe: () => () => undefined } : over.joiner,
    finishJoin: async () => false,
    stage: over.stage ?? "joining",
    identity: over.identity ?? null,
    loading: false,
    error: over.error ?? null,
    retry: () => calls.push("retry"),
    demo: over.release ? null : {
      reconnect: () => calls.push("apply-draft-and-reconnect"),
      setRole: (role: string) => calls.push(`role:${role}`),
      JoinStatus: joinStatusSlot({ subscribe: () => () => undefined, status: () => status, line: () => over.line ?? null }),
    },
  });
  takeButtons();
  takeRedirects();
  const html = renderToStaticMarkup(React.createElement(Join));
  const buttons = takeButtons();
  const press = (testID: string) => buttons.find((b) => b.testID === testID)?.onPress();
  return { html, ids: buttons.map((b) => b.testID), press, calls, redirects: takeRedirects() };
}

test("a stopped own join shows its status and a Reconnect that keeps the applied relay address", async () => {
  const screen = await render({ status: "refused", line: "The demo relay refused this key." });
  assert.match(screen.html, /The demo relay refused this key\./);
  assert.ok(screen.ids.includes("join-demo-reconnect"));
  screen.press("join-demo-reconnect");
  screen.press("join-demo-identity");
  assert.deepEqual(screen.calls, ["retry", "role:steward"]);
});

test("a running own join offers no Reconnect, only the way back", async () => {
  const screen = await render({ status: "admitted", line: "admitted line" });
  assert.doesNotMatch(screen.html, /admitted line/);
  assert.equal(screen.ids.includes("join-demo-reconnect"), false);
  assert.ok(screen.ids.includes("join-demo-identity"));
});

test("a reconnect that failed says why and offers one way to connect again, with and without the demo", async () => {
  for (const release of [false, true]) {
    // Stopped too: still one button that reconnects.
    const failed = await render({ joiner: null, status: "refused", line: "refused line", error: "manifest_unreachable", release });
    assert.match(failed.html, /manifest_unreachable/);
    assert.equal(/refused line/.test(failed.html), !release);
    assert.deepEqual(failed.ids, release ? ["join-connect_again"] : ["join-demo-identity", "join-connect_again"]);
    failed.press("join-connect_again");
    // The press is handled a few microtasks later.
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(failed.calls, ["retry"]);
  }
});

test("the waiting screen shows the refused Thread's line, and its Reconnect connects again", async () => {
  const screen = await render({ step: "acceptance_shown", refusedThreads: [`replica:treehouse:thread:${"T".repeat(43)}#0`], status: "refused", line: "l" });
  assert.match(screen.html, /TTTTTTTTTT/);
  assert.ok(!screen.ids.includes("join-demo-reconnect"), "one Reconnect");
  screen.press("join-connect_again");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(screen.calls, ["retry"]);
});

test("a reconnect that ended on a key problem leaves the join screen for the problem card", async () => {
  for (const stage of ["key_unavailable", "key_mismatch"]) assert.deepEqual((await render({ stage, joiner: null })).redirects, ["/"]);
});

test("a reconnect that found no key leaves the join screen for the launch route", async () => {
  assert.deepEqual((await render({ stage: "onboarding", step: "no_key" })).redirects, ["/"]);
  // Choose enters the join screen at the onboarding stage with a key: that one stays.
  assert.deepEqual((await render({ stage: "onboarding", step: "key_ready", identity: {} })).redirects, []);
  assert.deepEqual((await render({ stage: "onboarding", step: "no_key", identity: {} })).redirects, []);
  // A reconnect that failed leaves the stage, no joiner and no key read: it stays, with the error and Reconnect.
  const failed = await render({ stage: "onboarding", joiner: null, error: "manifest_unreachable" });
  assert.deepEqual(failed.redirects, []);
  assert.ok(failed.ids.includes("join-connect_again"));
});

test("the session provider hands the composition root's join slot to the screens", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { SessionProvider, useSession } = await import("../../src/ui/SessionProvider");
  const JoinStatus = () => null;
  let seen: ReturnType<typeof useSession> | null = null;
  const Probe = () => ((seen = useSession()), null);
  const boot = {
    demo: { initialOrigin: "http://127.0.0.1", initialError: null, defaultRole: "", Bar: () => null, safetyNote: "", JoinStatus },
    connect: () => new Promise<never>(() => undefined),
  };
  renderToStaticMarkup(React.createElement(SessionProvider, { boot, children: React.createElement(Probe) }));
  assert.equal(seen!.demo?.JoinStatus, JoinStatus);
});
