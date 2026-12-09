import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// M1a.6 (covers M0.2 and the rest of M0.3): the demo fence, the trust card and the no relay access
// state. References: the import graph for the fence, the approved hosting sentence in 01 for the trust
// card, and the local BEAM relay's own admission for the refused route (it refuses any key it was not
// told to admit, as the demo relay refused the device key in M0.3).

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = join(APP, "src");
const DEMO = join(SRC, "demo");
const DOCS = resolve(APP, "../../docs/treehouse-mobile");

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mts)$/.test(name) ? [path] : [];
  });
}

/** Runtime module specifiers: `import ... from` (not `import type`), side-effect imports, import() and require(). */
function runtimeSpecifiers(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\bimport\s+(?!type\b)[^'";]*?\bfrom\s*["']([^"']+)["']/g,
    /\bexport\s+(?!type\b)[^'";]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) found.push(match[1]!);
  return found;
}

function allSpecifiers(text: string): string[] {
  const found = runtimeSpecifiers(text);
  for (const match of text.matchAll(/\b(?:import|export)\s+type\b[^'";]*?\bfrom\s*["']([^"']+)["']/g)) found.push(match[1]!);
  return found;
}

const intoDemo = (file: string, spec: string) => spec.startsWith(".") && resolve(dirname(file), spec).startsWith(DEMO);

test("session and ui import nothing from src/demo", () => {
  // Every layer except the composition root (src/composition.tsx since M1a.7) and the demo itself. Type-only imports
  // count too: a session or ui type that names a demo type ties the layer to the demo.
  const layers = ["session", "ui", "lib", "native", "local", "app"].flatMap((dir) => sourceFiles(join(SRC, dir)));
  const files = [...layers, join(SRC, "polyfills.ts"), join(APP, "index.ts")].filter(existsSync);
  assert.ok(files.some((f) => f.includes(`${join("src", "session")}`)), "src/session has files to scan");
  const offenders = files.flatMap((file) =>
    allSpecifiers(readFileSync(file, "utf8"))
      .filter((spec) => intoDemo(file, spec))
      .map((spec) => `${relative(APP, file)} -> ${spec}`),
  );
  assert.deepEqual(offenders, []);
});

test("the composition root reaches src/demo only behind __DEV__ or EXPO_PUBLIC_TREEHOUSE_DEMO=1, and EXPO_PUBLIC_TREEHOUSE_DEMO=0 turns it off", () => {
  const file = join(SRC, "composition.tsx");
  const text = readFileSync(file, "utf8");
  // The gate itself: the flag must be read by dot notation so Metro inlines it (SDK 58 env-var guide).
  // M2.1: "0" turns the demo off even in a dev build (the onboarding simulator gate); a release build still needs "1".
  assert.match(
    text,
    /const DEMO_ENABLED = process\.env\.EXPO_PUBLIC_TREEHOUSE_DEMO !== "0" && \(__DEV__ \|\| process\.env\.EXPO_PUBLIC_TREEHOUSE_DEMO === "1"\);/,
  );
  // No static runtime import of the demo: a release bundle without the flag never evaluates it.
  const staticImports = [...text.matchAll(/\bimport\s+(?!type\b)[^'";]*?\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]!);
  assert.deepEqual(staticImports.filter((spec) => intoDemo(file, spec)), []);
  const demoRequires = [...text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].filter((m) => intoDemo(file, m[1]!));
  assert.ok(demoRequires.length > 0, "the demo is wired through a guarded require");
  // Every demo require sits inside the one `DEMO_ENABLED ? { ... } : null` expression.
  const guard = /DEMO_ENABLED\s*\?\s*\{([\s\S]*?)\}\s*:\s*null/.exec(text);
  assert.ok(guard, "the demo modules are loaded by `DEMO_ENABLED ? { ... } : null`");
  const start = guard.index;
  const end = guard.index + guard[0].length;
  for (const m of demoRequires) assert.ok(m.index! > start && m.index! < end, `require(${m[1]}) is inside the guard`);
});

test("the demo bar states that demo keys are public, so anyone can post as them", async () => {
  const { DEMO_KEYS_PUBLIC, DEMO_ROLES } = await import("../../src/demo/identities");
  assert.match(DEMO_KEYS_PUBLIC, /public/i);
  assert.match(DEMO_KEYS_PUBLIC, /anyone can post as/i);
  assert.ok(readFileSync(join(DEMO, "DemoBar.tsx"), "utf8").includes("DEMO_KEYS_PUBLIC"), "DemoBar renders the notice");
  // The Keychain mode is gone from the switcher: only the public demo identities remain.
  assert.deepEqual([...DEMO_ROLES], ["founder", "neighbor"]);
  // Row 632: this phone's own key is a separate demo choice, never one of the public roles.
  const { DEMO_CHOICES, demoChoice } = await import("../../src/demo/identities");
  assert.deepEqual([...DEMO_CHOICES], ["founder", "neighbor", "own"]);
  assert.equal(demoChoice("own"), "own");
  assert.equal(demoChoice("unknown"), "founder");
  assert.ok(!/Keychain/.test(readFileSync(join(DEMO, "DemoBar.tsx"), "utf8")));
  for (const file of ["composition.tsx", join("app", "(tabs)", "group.tsx"), join("ui", "SessionProvider.tsx")])
    assert.ok(!/Keychain/.test(readFileSync(join(SRC, file), "utf8")), `${file} offers no Keychain demo mode`);
});

test("the demo admission literals live only in src/demo", () => {
  // Row 632: the app session, the session and the UI stay demo-agnostic; the demo realm prefix and the admit path
  // are reachable only through the composition root's guarded require.
  const files = ["native", "session", "ui", "local", "app"].flatMap((dir) => sourceFiles(join(SRC, dir)));
  const offenders = files.filter((file) => /demo-key-|\/demo\/admit/.test(readFileSync(file, "utf8"))).map((f) => relative(APP, f));
  assert.deepEqual(offenders, []);
  const composition = readFileSync(join(SRC, "composition.tsx"), "utf8");
  assert.ok(!/demo-key-|\/demo\/admit/.test(composition), "the composition root names neither literal");
  // The own-key status copy (src/demo/copy.ts) appears nowhere outside src/demo, so a release bundle cannot hold it.
  const copy = /demo access|already lists this phone's key|turned this phone's key away|time on the demo relay|has not asked the demo relay|must connect another way/i;
  const copyOffenders = [...files, join(SRC, "composition.tsx")].filter((file) => copy.test(readFileSync(file, "utf8"))).map((f) => relative(APP, f));
  assert.deepEqual(copyOffenders, []);
  assert.match(composition, /require\("\.\/demo\/own_key"\)/);
});

test("the relay-loss demo copy lives only in src/demo", async () => {
  // Row 625: the "relay lost its copy" section and its words are demo scaffolding. Reference: the copy module
  // itself, then every other layer's source text, so a release bundle cannot hold the words.
  const { RELAY_COPY, relayCopyConfirmSentence } = await import("../../src/demo/copy");
  assert.equal(RELAY_COPY.title, "Demo: the relay lost its copy");
  assert.equal(RELAY_COPY.send, "Send this phone's copy to the relay");
  // Plan 177 D1: the confirmation names who can read and who can withhold.
  assert.match(relayCopyConfirmSentence(3, "ws://relay"), /operator can read everything this phone sends and can withhold it\.$/);
  assert.ok(!/restore/i.test(Object.values(RELAY_COPY).join(" ") + relayCopyConfirmSentence(3, "x")), "never says restore");
  // read_only with nothing accepted cannot tell no submit access from a used-up share or a full relay (row 625
  // review): the line names all three and never says this key is unlisted.
  const { relayCopyResultLine, relayCopyRefusalLine } = await import("../../src/demo/copy");
  const none = relayCopyResultLine(0, false, { reason: "read_only", acceptedBeforeStop: 0 });
  assert.match(none, /may not be listed/);
  assert.match(none, /share may be used up/);
  assert.match(none, /may be full/);
  assert.doesNotMatch(none, /has to list/);
  assert.match(relayCopyResultLine(4, false, { reason: "read_only", acceptedBeforeStop: 4 }), /stopped taking more after 4 items/);
  // Row 681(b)(c): the result covers what this phone held when the copy started, and the relay only lists it (its
  // operator may still withhold it), so no result line says the relay holds the copy.
  const done = relayCopyResultLine(9, true, null);
  assert.match(done, /^Sent 9\. The relay now lists everything this phone held when the copy started\./);
  assert.match(done, /withhold/);
  assert.match(relayCopyResultLine(9, false, null), /held when the copy started/);
  for (const complete of [true, false]) assert.doesNotMatch(relayCopyResultLine(9, complete, null, 1), /relay (now |still )?holds/);
  // While the relay may be empty, no line points to Re-sync (it would open an empty group).
  for (const reason of ["relay_differs", "nothing_to_send", "sync_paused", "backgrounded", "no_relay_access", "no_space", "history_invalid", "identity_mismatch", "busy", "link_failed"])
    assert.ok(!/re-?sync/i.test(relayCopyRefusalLine(reason)), reason);
  const files = ["native", "session", "ui", "local", "app"].flatMap((dir) => sourceFiles(join(SRC, dir)));
  const words = /the relay lost its copy|Send this phone's copy|Check the relay's copy|Send copy"|stopped taking more|read but not send|The relay took nothing/i;
  const offenders = [...files, join(SRC, "composition.tsx")].filter((file) => words.test(readFileSync(file, "utf8"))).map((f) => relative(APP, f));
  assert.deepEqual(offenders, []);
  assert.match(readFileSync(join(SRC, "composition.tsx"), "utf8"), /require\("\.\/demo\/RelayCopyCard"\)/);
});

test("the start-group slot literals and copy live only in src/demo", async () => {
  // Row 641: Start a group is demo composition only. The claim path, the slot realms and URLs, and the start copy
  // are reachable only through the composition root's guarded require, so a release bundle cannot hold them.
  const files = ["native", "session", "ui", "local", "app"].flatMap((dir) => sourceFiles(join(SRC, dir)));
  const literals = /\/demo\/slots|slots\/claim|demo-slot|\/ws\/slot\//;
  const { START_GROUP_COPY, START_GROUP_DISCLOSURE } = await import("../../src/demo/copy");
  const phrases = [
    START_GROUP_DISCLOSURE,
    ...Object.values(START_GROUP_COPY.progress),
    ...Object.values(START_GROUP_COPY.refusal),
    START_GROUP_COPY.rateLimited(3),
  ];
  // Plan 177 D1: the disclosure names who can read and who can hold messages back, and that slots are not returned.
  assert.match(START_GROUP_DISCLOSURE, /Anyone can read it/);
  assert.match(START_GROUP_DISCLOSURE, /operator can read everything and can hold messages back/);
  assert.match(START_GROUP_DISCLOSURE, /never given back/);
  // No copy offers a new thread (05: the Thread root is gone by design).
  assert.ok(!phrases.some((p) => /new thread/i.test(p)));
  const offenders = [...files, join(SRC, "composition.tsx")]
    .filter((file) => {
      // The module paths of the guarded requires (`./demo/slots`) are not slot literals.
      const text = readFileSync(file, "utf8").replace(/(?:require|import)\(\s*"\.\/demo\/[a-z_]+"\s*\)/g, "");
      return literals.test(text) || phrases.some((p) => text.includes(p));
    })
    .map((f) => relative(APP, f));
  assert.deepEqual(offenders, []);
  const composition = readFileSync(join(SRC, "composition.tsx"), "utf8");
  assert.match(composition, /require\("\.\/demo\/start_group"\)/);
  assert.match(composition, /require\("\.\/demo\/slots"\)/);
  // The chained-grant option is set only by the demo's own-key path.
  const chained = [...files, join(SRC, "composition.tsx")].filter((file) => /chainedThreadGrants:\s*true/.test(readFileSync(file, "utf8")));
  assert.deepEqual(chained.map((f) => relative(APP, f)), ["src/composition.tsx"]);
  assert.equal([...composition.matchAll(/chainedThreadGrants:\s*true/g)].length, 1);
});

test("trust card text equals the approved hosting sentence", async () => {
  const { HOSTING_SENTENCE } = await import("../../src/ui/trust_card");
  // The reference is 01's "Hosting sentence (the one approved form)" block quote, not the app's copy.
  const doc = readFileSync(join(DOCS, "01-ubiquitous-language.md"), "utf8");
  const section = doc.split("## Hosting sentence (the one approved form)")[1]!;
  const quote = section
    .split("\n")
    .filter((line) => line.startsWith(">"))
    .map((line) => line.replace(/^>\s?/, "").trim())
    .join(" ")
    .trim();
  assert.ok(quote.length > 0, "01 has the approved block quote");
  assert.equal(HOSTING_SENTENCE, quote);
  // The M0 card omitted the reader; the Group tab (the trust card's home since M1a.7) must render the approved
  // constant and drop the old copy.
  const app = readFileSync(join(SRC, "app", "(tabs)", "group.tsx"), "utf8");
  assert.ok(app.includes("HOSTING_SENTENCE"), "the Group tab renders the approved sentence");
  assert.ok(!app.includes("holds a plaintext copy"), "the M0 trust-card copy is gone");
});

test("a refused space route yields the no relay access status", async (t) => {
  const { relayAccess, NO_RELAY_ACCESS } = await import("../../src/ui/trust_card");
  const { createTreehouseSession, createFeedRelayLink } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const { buildGroup, testIdentity } = await import("../support/group_fixture");
  const { startLocalRelay } = await import("../support/local_relay");

  const group = await buildGroup({ members: 1 });
  const relay = await startLocalRelay(group, [group.admin]);
  t.after(() => relay.kill());

  async function sessionFor(identity: { realm: string; signer: Parameters<typeof MemoryKeyCustody.holding>[0] }) {
    const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
    await store.open();
    await store.adopt(group.space.replica, "Treehouse.Space");
    await store.adopt(group.thread.replica, "Treehouse.Thread");
    let link: ReturnType<typeof createFeedRelayLink> | null = null;
    const session = createTreehouseSession({
    local: await (await import("../../src/local/local_store")).openMemoryLocalStore(),
      custody: MemoryKeyCustody.holding(identity.signer),
      store,
      clock: new ManualClock(2_000),
      link: (host) => (link = createFeedRelayLink(host, { pollMs: 0 })),
    });
    await session.open();
    t.after(() => session.close());
    await link!.configure({ localRealm: identity.realm, routes: relay.routes });
    await link!.start();
    await link!.syncNow();
    return session;
  }

  // Before any dial the status is not a refusal.
  assert.notEqual(relayAccess({ configured: false, routes: [] }, group.space.replica), "no_relay_access");

  // A key the relay was not told to admit (as the device key in M0.3): the relay refuses its hello.
  const stranger = await sessionFor(testIdentity("mobile-device"));
  const strangerLink = stranger.read().link;
  assert.equal(strangerLink.routes.find((r) => r.replica === group.space.replica)?.connection, "refused");
  assert.equal(relayAccess(strangerLink, group.space.replica), "no_relay_access");
  assert.match(NO_RELAY_ACCESS, /relay does not know this phone yet/i);

  // The admitted admin on the same relay is not refused, so the status follows the relay, not the app.
  const admin = await sessionFor(group.admin);
  assert.equal(relayAccess(admin.read().link, group.space.replica), "admitted");
});

test("a launch whose held history fails verification shows history_invalid and does not go online", async () => {
  const { HISTORY_INVALID } = await import("../../src/ui/trust_card");
  // The reference is 04's error table row for history_invalid.
  const row = readFileSync(join(DOCS, "04-screens-and-flows.md"), "utf8")
    .split("\n")
    .find((line) => line.startsWith("| `history_invalid` |"))!;
  assert.ok(row.includes(`"${HISTORY_INVALID}"`), "the notice is 04's wording");
  // The app session (M1a.7) reads the verify-on-open result after session.open() and goes online only when it
  // passed; the session's own goOnline refuses history_invalid as well (link_commands.test).
  const wiring = readFileSync(join(SRC, "native", "app_session.ts"), "utf8");
  const connect = wiring.slice(wiring.indexOf("await session.open();"));
  const check = connect.indexOf("session.read().history.ok");
  const online = connect.indexOf("await session.goOnline();");
  assert.ok(check > 0 && check < online, "history is checked before going online");
  // SessionProvider shows the notice with its reason; the screens turn sync on only through the session.
  const provider = readFileSync(join(SRC, "ui", "SessionProvider.tsx"), "utf8");
  assert.match(provider, /HISTORY_INVALID\} \(\$\{history\.reason\}\)/);
  const group = readFileSync(join(SRC, "app", "(tabs)", "group.tsx"), "utf8");
  assert.ok(!/host\.goOnline\(/.test(group + provider), "no M0 host path goes online");
  assert.match(group, /session\.goOnline\(\)/);
  assert.match(group, /disabled=\{!session\}/);
});
