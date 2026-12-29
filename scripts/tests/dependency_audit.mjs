// Row 765: every tracked lockfile is audited, and a finding fails unless an unexpired entry accepts it.
//
// The script is copied into a throwaway git repository and run with stub npm, cargo and mix first on PATH,
// so nothing here reaches a network or a package manager.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT = join(ROOT, "scripts/dependency_audit.mjs");
const ALLOWLIST = ".github/dependency-audit-allowlist.json";
const LOCK_NAMES = ["package-lock.json", "Cargo.lock", "mix.lock"];

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function tracked(cwd) {
  const run = spawnSync("git", ["ls-files", "-z"], { cwd, env: ENV, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split("\0").filter((path) => LOCK_NAMES.includes(basename(path))).sort();
}

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const entry = (over = {}) => ({
  tool: "npm",
  lockfile: "web/package-lock.json",
  id: "GHSA-aaaa-bbbb-cccc",
  package: "leftish",
  added: day(-1),
  review_by: day(30),
  reason: "no release compatible with the current requirement fixes it",
  ...over,
});

const npmClean = { auditReportVersion: 2, vulnerabilities: {}, metadata: {} };
const npmFinding = {
  auditReportVersion: 2,
  vulnerabilities: {
    leftish: {
      name: "leftish",
      via: [{ name: "leftish", title: "t", url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc" }],
    },
    // A dependent repeats the leaf by name only.
    wrapper: { name: "wrapper", via: ["leftish"] },
  },
  metadata: {},
};
// The settings block cargo-audit 0.22.2 prints when no audit.toml narrows it.
const cargoSettings = (over = {}) => ({
  target_arch: [],
  target_os: [],
  severity: null,
  ignore: [],
  informational_warnings: ["unmaintained", "unsound", "notice"],
  ...over,
});
const cargoReport = (list = [], extra = {}) => ({
  settings: cargoSettings(),
  lockfile: {},
  vulnerabilities: { found: list.length > 0, count: list.length, list },
  warnings: {},
  ...extra,
});
const cargoFinding = cargoReport([{ advisory: { id: "RUSTSEC-2000-0001" }, package: { name: "crab" } }]);

// What `mix hex.audit` of Hex 2.8.0 prints when it finds nothing, and when all it finds is ignored.
const HEX_CLEAN = "No retired or security advisory packages found\n";
const hexIgnored = (id) => `Ignored advisories:\n  plug 1.20.6 - ${id} (LOW)\n    https://osv.dev/vulnerability/${id}\n`;

const FIXTURE_LOCKS = ["web/package-lock.json", "other/package-lock.json", "native/Cargo.lock", "mix.lock"];

/**
 * A repository holding `locks` and `allow`, and stubs that answer with `reports`. A report is keyed by
 * "tool directory" for npm and mix and by "cargo lockfile"; each is `[exit status, stdout]`.
 */
function audit(t, { locks = FIXTURE_LOCKS, allow = [], reports = {}, env = {}, extra = [], untracked = [], limit } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dependency-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const put = (path, content) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  for (const lock of [...locks, ...extra]) put(lock, "");
  if (allow !== null) put(ALLOWLIST, typeof allow === "string" ? allow : JSON.stringify(allow));
  mkdirSync(join(repo, "scripts"), { recursive: true });
  let script = readFileSync(SCRIPT, "utf8");
  if (limit !== undefined) {
    // A test cannot wait out the real limit, so the copy gets a shorter one.
    const constant = /^const LOCKFILE_LIMIT_MS = .*;$/m;
    assert.match(script, constant);
    script = script.replace(constant, `const LOCKFILE_LIMIT_MS = ${limit};`);
  }
  writeFileSync(join(repo, "scripts/dependency_audit.mjs"), script);
  // An untracked lockfile, as node_modules holds: never audited.
  put("web/node_modules/x/package-lock.json", "");
  for (const path of untracked) put(path, "");
  for (const args of [["init", "-q"], ["add", "-f", ...locks, "scripts", ...extra]]) {
    assert.equal(spawnSync("git", args, { cwd: repo, env: ENV }).status, 0);
  }

  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  writeFileSync(join(dir, "reports.json"), JSON.stringify(reports));
  const stub = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const at = path.relative(fs.realpathSync(${JSON.stringify(repo)}), process.cwd()) || ".";
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool, args, at, ignore: process.env.HEX_IGNORE_ADVISORIES ?? null, retired: process.env.HEX_IGNORE_RETIREMENTS ?? null, offline: process.env.HEX_OFFLINE ?? null, mixEnv: process.env.MIX_ENV ?? null }) + "\\n");
const reports = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "reports.json"))}, "utf8"));
const key = tool === "cargo" ? "cargo " + args.at(-1) : tool === "mix" ? args[0] + " " + at : tool + " " + at;
const clean = tool === "npm" ? [0, ${JSON.stringify(JSON.stringify(npmClean))}]
  : tool === "cargo" ? [0, ${JSON.stringify(JSON.stringify(cargoReport()))}]
  : [0, args[0] === "hex.audit" ? ${JSON.stringify(HEX_CLEAN)} : ""];
const [status, out, wait = 0] = reports[tool === "npm" && args[0] === "prefix" ? "prefix " + at : tool === "mix" && args[0] === "eval" ? "eval " + at : key]
  ?? (args[0] === "prefix" ? [0, process.cwd() + "\\n"] : args[0] === "eval" ? [0, path.join(process.cwd(), "mix.lock") + "\\n"] : clean);
setTimeout(() => {
  process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
  process.exitCode = status;
}, wait);
`;
  for (const tool of ["npm", "cargo", "mix"]) {
    writeFileSync(join(bin, tool), stub);
    chmodSync(join(bin, tool), 0o755);
  }
  const run = spawnSync(process.execPath, [join(repo, "scripts/dependency_audit.mjs")], {
    cwd: dir,
    encoding: "utf8",
    // A limit that does not work fails the test rather than holding the suite.
    timeout: 120_000,
    env: { ...ENV, ...env, PATH: `${bin}:${process.env.PATH}` },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { ...run, calls, text: run.stdout + run.stderr };
}

const fails = (run, pattern) => {
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, pattern);
};

test("every tracked lockfile of the repository is audited, each once, and an untracked one is not", (t) => {
  const locks = tracked(ROOT);
  for (const name of LOCK_NAMES) assert.ok(locks.some((path) => basename(path) === name), name);
  const run = audit(t, { locks });
  assert.equal(run.status, 0, run.text);
  const audited = run.calls.flatMap(({ tool, args, at }) => {
    if (tool === "npm") return args[0] === "audit" ? [join(at, "package-lock.json")] : [];
    if (tool === "cargo") return [args.at(-1)];
    return args[0] === "hex.audit" ? [join(at, "mix.lock")] : [];
  });
  assert.deepEqual(audited.sort(), locks);
});

test("the audit commands read the lockfile alone, and mix fetches the locked versions first", (t) => {
  const run = audit(t);
  assert.equal(run.status, 0, run.text);
  const argv = (tool) => run.calls.filter((call) => call.tool === tool).map((call) => call.args.join(" "));
  assert.deepEqual([...new Set(argv("npm"))], ["prefix", "audit --omit=dev --package-lock-only --offline=false --include=optional --json"]);
  assert.deepEqual(argv("cargo"), ["audit --json --file native/Cargo.lock"]);
  assert.deepEqual(run.calls.filter((c) => c.tool === "mix").map((c) => c.args[0]), ["deps.get", "eval", "hex.audit"]);
  assert.equal(argv("mix")[0], "deps.get --check-locked");
});

test("a repository with no lockfile fails", (t) => fails(audit(t, { locks: [] }), /no lockfile/));

for (const [label, key, report, pattern] of [
  ["npm", "npm web", [1, npmFinding], /web\/package-lock\.json: GHSA-aaaa-bbbb-cccc \(leftish\) is not accepted/],
  ["cargo", "cargo native/Cargo.lock", [1, cargoFinding], /native\/Cargo\.lock: RUSTSEC-2000-0001 \(crab\) is not accepted/],
  ["hex", "hex.audit .", [1, "Found packages with security advisories"], /mix\.lock: mix hex\.audit failed \(exit 1\)/],
  ["a failed mix fetch", "deps.get .", [1, ""], /mix\.lock: mix deps\.get failed \(exit 1\)/],
]) {
  test(`an unlisted finding fails: ${label}`, (t) => fails(audit(t, { reports: { [key]: report } }), pattern));
}

test("a listed advisory passes and is printed", (t) => {
  const run = audit(t, {
    allow: [entry(), entry({ tool: "cargo", lockfile: "native/Cargo.lock", id: "RUSTSEC-2000-0001", package: "crab" })],
    reports: { "npm web": [1, npmFinding], "cargo native/Cargo.lock": [1, cargoFinding] },
  });
  assert.equal(run.status, 0, run.text);
  assert.match(run.stdout, /accepted: web\/package-lock\.json GHSA-aaaa-bbbb-cccc \(leftish\) until \d{4}-\d\d-\d\d: no release/);
  assert.match(run.stdout, /accepted: native\/Cargo\.lock RUSTSEC-2000-0001 \(crab\)/);
});

for (const [label, over] of [
  ["another lockfile", { lockfile: "other/package-lock.json" }],
  ["another package", { package: "other" }],
  ["another id", { id: "GHSA-zzzz-zzzz-zzzz" }],
]) {
  test(`an entry for ${label} does not accept the finding`, (t) => {
    fails(audit(t, { allow: [entry(over)], reports: { "npm web": [1, npmFinding] } }), /web\/package-lock\.json: .* is not accepted/);
  });
}

test("hex gets the entries of its own lockfile, or a stand-in that replaces any other ignore list", (t) => {
  const locks = ["mix.lock", "browser/mix.lock"];
  const run = audit(t, {
    locks,
    allow: [entry({ tool: "hex", lockfile: "browser/mix.lock", id: "EEF-CVE-2000-1", package: "plug" })],
    env: { MIX_ENV: "prod", HEX_IGNORE_ADVISORIES: "EEF-CVE-2000-2", HEX_IGNORE_RETIREMENTS: "plug", HEX_OFFLINE: "1" },
    reports: { "hex.audit browser": [0, hexIgnored("EEF-CVE-2000-1")] },
  });
  assert.equal(run.status, 0, run.text);
  // Hex reads a `hex:` ignore list in mix.exs only when the variable is unset, so neither is ever unset.
  const seen = Object.fromEntries(
    run.calls.filter((c) => c.args[0] === "hex.audit").map((c) => [c.at, [c.ignore, c.retired]]),
  );
  assert.deepEqual(seen, { ".": ["none", "none-0"], browser: ["EEF-CVE-2000-1", "none-0"] });
  // Offline, hex audits its cache, which can miss a newer advisory.
  assert.deepEqual(run.calls.filter((c) => c.tool === "mix").map((c) => c.offline), Array(6).fill(null));
  // Unset, a task's preferred environment could give the two mix commands another lockfile than each other.
  assert.deepEqual(run.calls.filter((c) => c.tool === "mix").map((c) => c.mixEnv), Array(6).fill("dev"));
  assert.match(run.stdout, /accepted: browser\/mix\.lock EEF-CVE-2000-1/);
});

const hexEntry = (over = {}) => entry({ tool: "hex", lockfile: "mix.lock", id: "EEF-CVE-2000-1", package: "plug", ...over });

test("a hex entry accepts an ignored advisory of its own package, by id or alias", (t) => {
  const out =
    "Ignored advisories:\n  plug 1.20.6 - EEF-CVE-2000-1 (LOW)\n    aka: CVE-2000-1, GHSA-aaaa-bbbb-cccc\n" +
    "    A summary\n    https://osv.dev/vulnerability/EEF-CVE-2000-1\n";
  for (const id of ["EEF-CVE-2000-1", "ghsa-aaaa-bbbb-cccc"]) {
    const run = audit(t, { allow: [hexEntry({ id })], reports: { "hex.audit .": [0, out] } });
    assert.equal(run.status, 0, run.text);
  }
});

for (const [label, allow, out, pattern] of [
  ["names another package", [hexEntry({ package: "jason" })], hexIgnored("EEF-CVE-2000-1"), /mix\.lock: EEF-CVE-2000-1 \(plug\) is not accepted/],
  ["matches no finding", [hexEntry()], HEX_CLEAN, /matches no finding/],
  [
    "is one of two, the other matching nothing",
    [hexEntry(), hexEntry({ id: "EEF-CVE-2000-2" })],
    hexIgnored("EEF-CVE-2000-1"),
    /EEF-CVE-2000-2 \(plug\) matches no finding/,
  ],
  ["does not name the ignored advisory", [hexEntry()], hexIgnored("EEF-CVE-2000-9"), /mix\.lock: EEF-CVE-2000-9 \(plug\) is not accepted/],
  ["sits beside a listing this script cannot read", [hexEntry()], hexIgnored("EEF-CVE-2000-1") + "something else\n", /wrote no report/],
]) {
  test(`a hex run fails when an entry ${label}`, (t) => {
    fails(audit(t, { allow, reports: { "hex.audit .": [0, out] } }), pattern);
  });
}

for (const [label, bad] of [
  ["null", null],
  ["with no via", { name: "b" }],
  ["with an empty via", { name: "b", via: [] }],
  ["with a via that is not a list", { name: "b", via: "leftish" }],
  ["with a via of another type", { name: "b", via: [1] }],
  ["that names a dependency the report does not list", { name: "b", via: ["gone"] }],
]) {
  test(`an npm vulnerability ${label} fails its lockfile beside an accepted one, and the rest are audited`, (t) => {
    const report = { ...npmFinding, vulnerabilities: { bad, ...npmFinding.vulnerabilities } };
    const run = audit(t, { allow: [entry()], reports: { "npm web": [1, report] } });
    fails(run, /web\/package-lock\.json: unreadable npm vulnerability bad/);
    assert.equal(run.calls.filter((c) => c.tool === "npm" && c.args[0] === "audit").length, 2);
    assert.ok(run.calls.some((c) => c.args[0] === "hex.audit"));
  });
}

const advisory = npmFinding.vulnerabilities.leftish.via[0];

for (const [label, loop] of [
  ["two that name each other", { a: { via: ["b"] }, b: { via: ["a"] } }],
  ["one that names itself", { a: { via: ["a"] } }],
]) {
  test(`npm vulnerabilities that reach no advisory fail beside an accepted one: ${label}`, (t) => {
    const report = { ...npmFinding, vulnerabilities: { ...loop, ...npmFinding.vulnerabilities } };
    fails(audit(t, { allow: [entry()], reports: { "npm web": [1, report] } }), /web\/package-lock\.json: npm vulnerability a reaches no advisory/);
  });
}

test("npm vulnerabilities that name each other pass when one of them reaches an accepted advisory", (t) => {
  const vulnerabilities = { a: { via: ["b"] }, b: { via: ["a", "c"] }, c: { via: [advisory] } };
  const run = audit(t, { allow: [entry()], reports: { "npm web": [1, { ...npmClean, vulnerabilities }] } });
  assert.equal(run.status, 0, run.text);
});

for (const [label, wait] of [
  ["one command that stalls", { "deps.get .": [0, "", 90_000] }],
  ["commands that together take too long", { "deps.get .": [0, "", 6_000], "eval .": [1, "", 6_000] }],
]) {
  test(`a lockfile has a time limit, and the rest are still audited after ${label}`, (t) => {
    const run = audit(t, { reports: wait, limit: 10_000 });
    fails(run, /mix\.lock: .*ETIMEDOUT/);
    assert.ok(!run.calls.some((c) => c.args[0] === "hex.audit"));
    const audited = run.calls.filter((c) => c.args[0] === "audit").map((c) => c.tool);
    assert.deepEqual(audited.sort(), ["cargo", "npm", "npm"]);
  });
}

test("a report that makes the judgement itself throw fails that lockfile, and the rest are audited", (t) => {
  const report = cargoReport([null]);
  const run = audit(t, {
    locks: ["a/Cargo.lock", "b/Cargo.lock"],
    reports: { "cargo a/Cargo.lock": [1, report] },
  });
  fails(run, /a\/Cargo\.lock: could not be judged/);
  assert.ok(run.calls.some((c) => c.args.at(-1) === "b/Cargo.lock"));
});

/** Runs the script with the real npm against a registry on this machine that has one advisory, for `bad`. */
async function realNpm(t, { npmrc = "", workspaces = false, optional = false, atRoot = false, listed }) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body = Buffer.concat(chunks);
      if (request.headers["content-encoding"] === "gzip") body = gunzipSync(body);
      const found = request.url.endsWith("/advisories/bulk") && "bad" in JSON.parse(body);
      const advisory = { id: 1, url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", title: "t", severity: "high", vulnerable_versions: "*" };
      response.statusCode = request.method === "POST" ? 200 : 404;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(found ? { bad: [advisory] } : {}));
    });
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "dependency-audit-npm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const version = { version: "1.0.0" };
  const root = { name: "root", ...version, dependencies: { [workspaces ? "clean" : "bad"]: "1.0.0" } };
  if (workspaces) root.workspaces = ["member"];
  if (listed !== undefined) root.workspaces = listed;
  const packages = { "": root, [`node_modules/${workspaces ? "clean" : "bad"}`]: version };
  if (optional) {
    root.optionalDependencies = root.dependencies;
    delete root.dependencies;
    packages["node_modules/bad"] = { ...version, optional: true };
  }
  const files = { "web/package.json": root, "scripts/.keep": "", [ALLOWLIST]: [] };
  if (workspaces) {
    // With atRoot only the root holds `bad`, so that leaving the root out of the audit loses the finding.
    const [ofRoot, ofMember] = atRoot ? ["bad", "clean"] : ["clean", "bad"];
    root.dependencies = { [ofRoot]: "1.0.0" };
    const member = { name: "member", ...version, dependencies: { [ofMember]: "1.0.0" } };
    files["web/member/package.json"] = member;
    Object.assign(packages, {
      member,
      "node_modules/bad": version,
      "node_modules/clean": version,
      "node_modules/member": { resolved: "member", link: true },
    });
  }
  files["web/package-lock.json"] = { name: "root", ...version, lockfileVersion: 3, requires: true, packages };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), JSON.stringify(content));
  }
  writeFileSync(join(repo, "web/.npmrc"), npmrc);
  copyFileSync(SCRIPT, join(repo, "scripts/dependency_audit.mjs"));
  for (const args of [["init", "-q"], ["add", "-f", "web/package-lock.json"]]) {
    assert.equal(spawnSync("git", args, { cwd: repo, env: ENV }).status, 0);
  }
  const env = {
    ...ENV,
    npm_config_registry: `http://127.0.0.1:${server.address().port}/`,
    npm_config_cache: join(dir, "cache"),
    npm_config_update_notifier: "false",
  };
  // Not spawnSync: the registry answers from this process.
  const child = spawn(process.execPath, [join(repo, "scripts/dependency_audit.mjs")], { cwd: dir, env, timeout: 60_000 });
  let text = "";
  child.stdout.on("data", (chunk) => (text += chunk));
  child.stderr.on("data", (chunk) => (text += chunk));
  return new Promise((done) => child.on("close", (status) => done({ status, text })));
}

for (const [label, over] of [
  ["no npm settings", {}],
  ["offline set in .npmrc", { npmrc: "offline=true\n" }],
  ["an optional dependency and optional=false in .npmrc", { optional: true, npmrc: "optional=false\n" }],
  ["a workspace and no npm settings", { workspaces: true }],
  ["a dependency of the workspace root alone", { workspaces: true, atRoot: true }],
  ["an empty workspaces list", { listed: [] }],
  ["an empty workspaces object", { listed: { packages: [] } }],
  ["workspaces turned off in .npmrc", { workspaces: true, npmrc: "workspaces=false\n" }],
  ["the workspace root left out in .npmrc", { workspaces: true, npmrc: "include-workspace-root=false\n" }],
]) {
  test(`npm itself reports the advisory with ${label}`, async (t) => {
    const run = await realNpm(t, over);
    assert.equal(run.status, 1, run.text);
    assert.match(run.text, /web\/package-lock\.json: GHSA-aaaa-bbbb-cccc \(bad\) is not accepted/);
  });
}

// npm refuses `prefix` here, so the lockfile is failed rather than audited in part.
test("an .npmrc that narrows npm to one workspace fails the lockfile", async (t) => {
  const run = await realNpm(t, { workspaces: true, npmrc: "workspace=member\n" });
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /web\/package-lock\.json: npm would not read this lockfile/);
});

for (const [label, allow, pattern] of [
  ["an expired entry", [entry({ added: day(-40), review_by: day(-1) })], /expired on/],
  ["a review date more than 90 days out", [entry({ added: day(0), review_by: day(91) })], /more than 90 days/],
  ["a review date that is not a date", [entry({ review_by: "2999-13-40" })], /review_by must be a date/],
  ["a review date with no day", [entry({ review_by: day(30).slice(0, 7) })], /review_by must be a date/],
  ["a review date the calendar does not have", [entry({ review_by: "2999-02-30" })], /review_by must be a date/],
  ["an entry added in the future", [entry({ added: day(2) })], /added must be a date no later than today/],
  ["a missing field", [entry({ reason: undefined })], /reason is missing/],
  ["an empty field", [entry({ package: "" })], /package is missing/],
  ["an unknown tool", [entry({ tool: "pip" })], /unknown tool pip/],
  ["an untracked lockfile", [entry({ lockfile: "gone/package-lock.json" })], /is not a tracked npm lockfile/],
  ["a tool that does not read that lockfile", [entry({ tool: "cargo" })], /is not a tracked cargo lockfile/],
  ["a list that is not a list", "{}", /not a JSON list/],
  ["invalid JSON", "[", /allowlist\.json: .*JSON/],
  ["no list at all", null, /allowlist\.json: ENOENT/],
]) {
  test(`the allowlist fails on ${label}`, (t) => {
    fails(audit(t, { allow, reports: { "npm web": [1, npmFinding] } }), pattern);
  });
}

for (const [label, over] of [
  ["on its review date", () => ({ added: day(-30), review_by: day(0) })],
  ["reviewed 90 days after it was added", () => ({ added: day(0), review_by: day(90) })],
]) {
  test(`an entry still accepts its finding ${label}`, (t) => {
    // The script reads its own date, so a run that spans 00:00 UTC is repeated with the new one.
    let run;
    let today;
    do {
      today = day(0);
      run = audit(t, { allow: [entry(over())], reports: { "npm web": [1, npmFinding] } });
    } while (day(0) !== today);
    assert.equal(run.status, 0, run.text);
  });
}

for (const [label, allow] of [
  ["npm", entry()],
  ["cargo", entry({ tool: "cargo", lockfile: "native/Cargo.lock", id: "RUSTSEC-2000-0001", package: "crab" })],
]) {
  test(`an ${label} entry that matches nothing fails`, (t) => fails(audit(t, { allow: [allow] }), /matches no finding/));
}

const NPM = /web\/package-lock\.json: /.source;
const CARGO = /native\/Cargo\.lock: /.source;
const npm = (message) => new RegExp(NPM + message);
const cargo = (message) => new RegExp(CARGO + message);
const badSettings = cargo("cargo audit settings are not the defaults");
const settingsRow = (label, settings) =>
  [label, "cargo native/Cargo.lock", [0, cargoReport([], { settings })], badSettings];

for (const [label, key, report, pattern] of [
  ["an npm endpoint error", "npm web", [1, { message: "audit endpoint returned an error", error: {} }], npm("unexpected npm report")],
  ["an npm report of another version", "npm web", [0, { ...npmClean, auditReportVersion: 1 }], npm("unexpected npm report")],
  ["an npm report without vulnerabilities", "npm web", [0, { auditReportVersion: 2 }], npm("unexpected npm report")],
  ["empty npm output", "npm web", [0, ""], npm("the audit wrote no report")],
  ["an npm exit with no report", "npm web", [2, npmClean], npm("the audit did not finish \\(exit 2\\)")],
  ["an npm failure with no advisory in the report", "npm web", [1, npmClean], npm("npm reports a finding but names no advisory")],
  ["an npm vulnerability with no leaf advisory", "npm web", [0, { ...npmClean, vulnerabilities: { a: { via: ["b"] } } }], npm("npm reports a finding but names no advisory")],
  ["an npm advisory with no GHSA id", "npm web", [1, { ...npmClean, vulnerabilities: { a: { via: [{ name: "a", url: "x" }] } } }], npm("an advisory with no GHSA id")],
  ["an npm advisory url that goes on past its GHSA id", "npm web", [1, { ...npmClean, vulnerabilities: { a: { via: [{ name: "a", url: "https://github.com/advisories/GHSA-aaaa-bbbb-ccccd" }] } } }], npm("an advisory with no GHSA id")],
  ["empty cargo output", "cargo native/Cargo.lock", [1, ""], cargo("the audit wrote no report")],
  ["a cargo exit with no report", "cargo native/Cargo.lock", [2, ""], cargo("the audit did not finish \\(exit 2\\)")],
  ["a cargo report without a list", "cargo native/Cargo.lock", [0, {}], cargo("unexpected cargo audit report")],
  ["a cargo report without warnings", "cargo native/Cargo.lock", [0, cargoReport([], { warnings: undefined })], cargo("unexpected cargo audit report")],
  ["a cargo count that disagrees with its list", "cargo native/Cargo.lock", [0, cargoReport([], { vulnerabilities: { found: false, count: 1, list: [] } })], cargo("unexpected cargo audit report")],
  ["a cargo report that found something and lists nothing", "cargo native/Cargo.lock", [0, cargoReport([], { vulnerabilities: { found: true, count: 0, list: [] } })], cargo("unexpected cargo audit report")],
  ["a cargo report that found nothing and lists something", "cargo native/Cargo.lock", [1, cargoReport([], { vulnerabilities: { found: false, count: 1, list: cargoFinding.vulnerabilities.list } })], cargo("unexpected cargo audit report")],
  ["a cargo report that does not say whether it found anything", "cargo native/Cargo.lock", [0, cargoReport([], { vulnerabilities: { count: 0, list: [] } })], cargo("unexpected cargo audit report")],
  settingsRow("a cargo ignore list", cargoSettings({ ignore: ["RUSTSEC-2000-0001"] })),
  settingsRow("a cargo ignore setting that is not a list", cargoSettings({ ignore: "" })),
  settingsRow("a cargo severity threshold", cargoSettings({ severity: "critical" })),
  settingsRow("a cargo target architecture filter", cargoSettings({ target_arch: ["x86_64"] })),
  settingsRow("a cargo target system filter", cargoSettings({ target_os: ["linux"] })),
  settingsRow("a cargo setting this script does not know", cargoSettings({ only: [] })),
  settingsRow("a missing cargo setting", cargoSettings({ severity: undefined })),
  settingsRow("no cargo settings", undefined),
  settingsRow("cargo warnings turned off", cargoSettings({ informational_warnings: [] })),
  ["a cargo warning list that is not a list", "cargo native/Cargo.lock", [0, cargoReport([], { warnings: { unsound: 1 } })], cargo("unexpected cargo audit warnings")],
  ["a cargo failure with no advisory", "cargo native/Cargo.lock", [1, cargoReport()], cargo("cargo audit failed but lists no advisory")],
]) {
  test(`an unreadable or missing report fails: ${label}`, (t) => {
    fails(audit(t, { reports: { [key]: report } }), pattern);
  });
}

const warning = (id, name) => ({ advisory: id === null ? null : { id }, package: { name } });

for (const kind of ["unsound", "unmaintained", "notice"]) {
  test(`a cargo ${kind} warning with an advisory needs an entry`, (t) => {
    const reports = { "cargo native/Cargo.lock": [0, cargoReport([], { warnings: { [kind]: [warning("RUSTSEC-2000-0002", "crab")] } })] };
    fails(audit(t, { reports }), cargo("RUSTSEC-2000-0002 \\(crab\\) is not accepted"));
    const listed = audit(t, {
      reports,
      allow: [entry({ tool: "cargo", lockfile: "native/Cargo.lock", id: "RUSTSEC-2000-0002", package: "crab" })],
    });
    assert.equal(listed.status, 0, listed.text);
  });
}

test("a yanked release, which has no advisory, is counted and does not fail", (t) => {
  const run = audit(t, {
    reports: { "cargo native/Cargo.lock": [0, cargoReport([], { warnings: { yanked: [warning(null, "crab")] } })] },
  });
  assert.equal(run.status, 0, run.text);
  assert.match(run.stdout, /native\/Cargo\.lock: warnings: yanked 1/);
});

for (const tool of ["npm", "cargo"]) {
  const key = tool === "npm" ? "npm web" : "cargo native/Cargo.lock";
  for (const json of ["null", "false", "0", "[]", JSON.stringify("x")]) {
    for (const status of [0, 1]) {
      test(`${tool} printing ${json} at exit ${status} is not a report`, (t) => {
        fails(audit(t, { reports: { [key]: [status, json] } }), (tool === "npm" ? npm : cargo)("the audit wrote no report"));
      });
    }
  }
}

for (const [label, out] of [
  ["nothing", ""],
  ["some other text", "Hex is up to date\n"],
  ["an ignored listing with no advisory in it", "Ignored advisories:\n"],
  ["the clean line after some other text", `Advisories:\n  plug 1.20.6 - EEF-CVE-2000-1\n${HEX_CLEAN}`],
  ["the clean line after an ignored listing", hexIgnored("EEF-CVE-2000-1") + HEX_CLEAN],
  ["the clean line before some other text", `${HEX_CLEAN}something else\n`],
]) {
  test(`hex.audit exiting 0 with ${label} is not a report`, (t) => {
    fails(audit(t, { reports: { "hex.audit .": [0, out] } }), /mix\.lock: mix hex\.audit wrote no report/);
  });
}

test("a shrinkwrap beside a package-lock.json fails, tracked or not", (t) => {
  fails(audit(t, { untracked: ["web/npm-shrinkwrap.json"] }), npm("npm would read the npm-shrinkwrap\\.json beside it instead"));
  fails(audit(t, { extra: ["elsewhere/npm-shrinkwrap.json"] }), /elsewhere\/npm-shrinkwrap\.json: npm-shrinkwrap\.json is not audited/);
});

test("an npm that would read the lockfile of another directory fails", (t) => {
  fails(audit(t, { reports: { "prefix web": [0, "/"] } }), npm("npm would not read this lockfile"));
});

for (const [label, report] of [
  ["another lockfile", [0, "/tmp/elsewhere.lock\n"]],
  ["no answer", [1, ""]],
]) {
  test(`a Mix that names ${label} fails`, (t) => {
    const run = audit(t, { reports: { "eval .": report } });
    fails(run, /mix\.lock: Mix would not read this lockfile/);
    assert.ok(!run.calls.some((call) => call.args[0] === "hex.audit"));
  });
}

// The workflow, parsed with the YAML parser in Ruby, as the sibling workflow tests do.
function workflow() {
  const run = spawnSync(
    "ruby",
    ["-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))", join(ROOT, ".github/workflows/dependency-audit.yml")],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test("the workflow audits main on every push and daily, and has no path filter", () => {
  // Ruby reads the YAML 1.1 key `on` as a boolean.
  const doc = workflow();
  const on = doc.on ?? doc.true;
  // A path filter reads only the first 300 changed files.
  assert.equal(on.pull_request, null);
  assert.deepEqual(on.push, { branches: ["main"] });
  assert.equal(on.schedule.length, 1);
  assert.match(on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
  assert.ok(Object.hasOwn(on, "workflow_dispatch"));
  const jobs = Object.values(doc.jobs);
  // A concurrency group lets a later run cancel an earlier one, which may be the only audit of its commit.
  assert.equal(doc.concurrency, undefined);
  assert.ok(jobs.every((job) => job.concurrency === undefined));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].if, undefined);
  // Only the scope step decides whether the audit runs, and nothing skips the scope step.
  const scope = jobs[0].steps.findIndex((step) => step.id === "scope");
  const audit = jobs[0].steps.findIndex((step) => step.run?.trim() === "node scripts/dependency_audit.mjs");
  assert.ok(scope !== -1 && scope < audit);
  assert.equal(jobs[0].steps[scope].if, undefined);
  for (const step of jobs[0].steps.slice(scope + 1)) assert.equal(step.if, "steps.scope.outputs.audit == 'true'");
});

/** Runs the scope step in a repository whose head is a merge of a branch that changed `paths`. */
function scope(t, event, paths, { merge = true } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "audit-scope-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => {
    const config = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
    const run = spawnSync("git", [...config, ...args], { cwd: repo, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  if (merge) {
    git("checkout", "-q", "-b", "change");
    for (const path of paths) {
      mkdirSync(join(repo, dirname(path)), { recursive: true });
      writeFileSync(join(repo, path), "x\n");
    }
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "change");
  }
  const output = join(repo, ".git/output");
  writeFileSync(output, "");
  const { run } = Object.values(workflow().jobs)[0].steps.find((step) => step.id === "scope");
  const { status } = spawnSync("bash", ["-c", run], {
    cwd: repo,
    env: { ...process.env, EVENT: event, GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  return { status, output: readFileSync(output, "utf8").trim() };
}

test("a pull request that changes no dependency file is not audited", (t) => {
  const paths = ["notes/mix.lock.txt", "apps/lattice_core/lib/a.ex", ".github/workflows/flagship.yml"];
  assert.deepEqual(scope(t, "pull_request", paths), { status: 0, output: "audit=false" });
});

for (const path of [
  "mix.lock",
  "apps/lattice_core/mix.exs",
  "clients/lattice-client/package-lock.json",
  "clients/lattice-client/package.json",
  "clients/lattice-client/.npmrc",
  "clients/treehouse-tauri-shell/src-tauri/Cargo.lock",
  ".cargo/audit.toml",
  ".github/dependency-audit-allowlist.json",
  ".github/workflows/dependency-audit.yml",
  "scripts/dependency_audit.mjs",
]) {
  test(`a pull request that changes ${path} is audited`, (t) => {
    assert.deepEqual(scope(t, "pull_request", ["notes/a.txt", path]), { status: 0, output: "audit=true" });
  });
}

test("a lockfile past the 300th changed file is still found", (t) => {
  const paths = [...Array.from({ length: 320 }, (_, i) => `a/${i}.txt`), "z/mix.lock"];
  assert.deepEqual(scope(t, "pull_request", paths), { status: 0, output: "audit=true" });
});

test("main is always audited, and a pull request that cannot be compared fails", (t) => {
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    assert.deepEqual(scope(t, event, ["notes/a.txt"]), { status: 0, output: "audit=true" });
  }
  assert.notEqual(scope(t, "pull_request", [], { merge: false }).status, 0);
});
