import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setSession, takeButtons } from "../support/screen_stubs";

// Row 838: small screen faults seen on a Simulator (row 837). The real components over React Native stand-ins.

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../../src");

async function html(element: (React: typeof import("react")) => unknown): Promise<string> {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  takeButtons();
  return renderToStaticMarkup(element(React) as never);
}

test("a notice shows at the step it was set for, not at the next one nor on coming back", async () => {
  const React = await import("react");
  const { useNotice } = await import("../../src/ui/useNotice");
  const places = ["offer", "offer", "ready", "offer", "paste", "paste", "paste"];
  const seen: [string, string | null][] = [];
  const Screen = () => {
    const [turn, setTurn] = React.useState(0);
    const [late, setLate] = React.useState<((text: string) => void) | null>(null);
    const [notice, setNotice] = useNotice(places[turn]!);
    // React renders again after a dropped notice: only what a turn ends with is seen.
    seen[turn] = [places[turn]!, notice];
    if (turn === 0) {
      setNotice("Copied");
      setLate(() => setNotice);
    }
    if (turn === 4) setNotice("Nothing to paste");
    // The offer step's slow copy finishes while the paste step shows its own notice.
    if (turn === 5) late!("Copied");
    if (turn < places.length - 1) setTurn(turn + 1);
    return null;
  };
  await html(() => React.createElement(Screen));
  assert.deepEqual(seen, [["offer", null], ["offer", "Copied"], ["ready", null], ["offer", null], ["paste", null], ["paste", "Nothing to paste"], ["paste", "Nothing to paste"]]);
});

test("every ceremony screen with a notice takes it from useNotice", () => {
  for (const file of ["join.tsx", "rejoin.tsx", "invite.tsx"]) assert.match(readFileSync(join(SRC, "app", file), "utf8"), /\[notice, setNotice\] = useNotice\(/, file);
});

test("a removed phone reads that it was removed before it is offered to join again", async () => {
  const model = { status: { phase: "removed", reason: null, replica: null }, linkStatus: null, link: null, group: null };
  setSession({ model, session: {}, loading: false, error: null, notice: null, identity: null, rejoin: { state: () => ({ offered: true, step: "request" }), subscribe: () => () => undefined } });
  const { SessionBanner } = await import("../../src/ui/SessionBanner");
  const shown = await html((React) => React.createElement(SessionBanner, { compact: true }));
  assert.ok(shown.indexOf("removed from this group") >= 0, shown);
  assert.ok(shown.indexOf("Join again") > shown.indexOf("removed from this group"), shown);
});

test("the chosen demo identity is marked for a screen reader, not by colour only", async () => {
  const { DemoBar } = await import("../../src/demo/DemoBar");
  const nothing = () => undefined;
  await html((React) => React.createElement(DemoBar, { colors: {} as never, role: "neighbor", onRole: nothing, originDraft: "", onOriginDraft: nothing, onReconnect: nothing } as never));
  const states = takeButtons().map((b) => b.accessibilityState?.selected);
  assert.equal(states.filter((s) => s === true).length, 1);
  assert.equal(states[1], true, "Neighbor is the second choice");
  assert.deepEqual(states.slice(0, 3), [false, true, false]);
});

test("every text field has an accessible label", () => {
  let fields = 0;
  for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"))) {
    for (const [field] of readFileSync(join(SRC, file), "utf8").matchAll(/<TextInput\b[\s\S]*?\/>/g)) {
      fields += 1;
      assert.match(field, /accessibilityLabel=/, file);
    }
  }
  assert.ok(fields >= 5, `found ${fields}`);
});
