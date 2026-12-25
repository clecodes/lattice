// Audits every tracked lockfile (backlog row 765): npm audit, cargo audit and mix hex.audit.
//
// npm is audited for production dependencies only (--omit=dev).
//
// A finding fails the run unless .github/dependency-audit-allowlist.json accepts it for that lockfile and the
// entry has not reached its review date. A report that is missing or cannot be read fails too. No audit
// command is retried; rerun the job.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ALLOWLIST = ".github/dependency-audit-allowlist.json";
const TOOLS = { "package-lock.json": "npm", "Cargo.lock": "cargo", "mix.lock": "hex" };
const FIELDS = ["tool", "lockfile", "id", "package", "added", "review_by", "reason"];
const MAX_DAYS = 90;

const failures = [];
const fail = (where, message) => failures.push(`${where}: ${message}`);

function run(command, args, { cwd = ROOT, env = process.env } = {}) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** The tracked lockfiles, so a new one is audited without an edit here and node_modules is never read. */
function lockfiles() {
  const listed = run("git", ["ls-files", "-z"]);
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((path) => Object.hasOwn(TOOLS, basename(path)));
}

const date = (text) => {
  const time = /^\d{4}-\d\d-\d\d$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(text) ? time : NaN;
};

/** The entries that may accept a finding today; every other entry is a failure. */
function allowlist(locks) {
  let listed;
  try {
    listed = JSON.parse(readFileSync(join(ROOT, ALLOWLIST), "utf8"));
  } catch (error) {
    fail(ALLOWLIST, error.message);
    return [];
  }
  if (!Array.isArray(listed)) {
    fail(ALLOWLIST, "not a JSON list");
    return [];
  }
  const today = date(new Date().toISOString().slice(0, 10));
  return listed.filter((entry, index) => {
    const where = `${ALLOWLIST} entry ${index} (${entry?.id})`;
    const before = failures.length;
    for (const field of FIELDS) {
      if (typeof entry?.[field] !== "string" || entry[field].trim() === "") fail(where, `${field} is missing`);
    }
    if (failures.length > before) return false;
    if (!Object.values(TOOLS).includes(entry.tool)) fail(where, `unknown tool ${entry.tool}`);
    else if (!locks.includes(entry.lockfile) || TOOLS[basename(entry.lockfile)] !== entry.tool) {
      fail(where, `lockfile ${entry.lockfile} is not a tracked ${entry.tool} lockfile`);
    }
    const added = date(entry.added);
    const reviewBy = date(entry.review_by);
    if (!(added <= today)) fail(where, "added must be a date no later than today");
    if (Number.isNaN(reviewBy)) fail(where, "review_by must be a date");
    else if (reviewBy < today) fail(where, `expired on ${entry.review_by}`);
    else if (reviewBy - added > MAX_DAYS * 86_400_000) fail(where, `review_by is more than ${MAX_DAYS} days after added`);
    return failures.length === before;
  });
}

const used = new Set();
const accepted = (entry) => {
  used.add(entry);
  console.log(
    `accepted: ${entry.lockfile} ${entry.id} (${entry.package}) until ${entry.review_by}: ${entry.reason}`,
  );
};

/** Each npm or cargo finding must be accepted for this lockfile and package. */
function judge(lockfile, findings, entries) {
  for (const { id, name } of findings) {
    const entry = entries.find((e) => e.lockfile === lockfile && e.id === id && e.package === name);
    if (!entry) fail(lockfile, `${id} (${name}) is not accepted`);
    else if (!used.has(entry)) accepted(entry);
  }
}

/** The JSON report of an audit that exits 0 for no findings and 1 for some. */
function report(lockfile, result) {
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    fail(lockfile, `the audit did not finish (${result.error?.message ?? `exit ${result.status}`}) ${result.stderr ?? ""}`);
    return null;
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    fail(lockfile, `the audit wrote no report: ${(result.stderr || result.stdout).slice(0, 2000)}`);
    return null;
  }
}

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function npmAudit(lockfile, entries) {
  const result = run("npm", ["audit", "--omit=dev", "--package-lock-only", "--json"], { cwd: join(ROOT, dirname(lockfile)) });
  const body = report(lockfile, result);
  if (!body) return;
  if (body.auditReportVersion !== 2 || !isMap(body.vulnerabilities)) {
    return fail(lockfile, `unexpected npm report: ${result.stdout.slice(0, 2000)}`);
  }
  // A `via` object is an advisory; a string names the dependency that carries it.
  const leaves = Object.values(body.vulnerabilities).flatMap((v) => (v.via ?? []).filter(isMap));
  if (leaves.length === 0 && (result.status !== 0 || Object.keys(body.vulnerabilities).length > 0)) {
    return fail(lockfile, "npm reports a finding but names no advisory");
  }
  const findings = leaves.map((leaf) => ({
    id: /\/(GHSA(?:-[0-9a-z]{4}){3})$/.exec(leaf.url ?? "")?.[1],
    name: leaf.name,
    url: leaf.url,
  }));
  for (const bad of findings.filter((f) => !f.id)) fail(lockfile, `an advisory with no GHSA id: ${bad.name} ${bad.url}`);
  judge(lockfile, findings.filter((f) => f.id), entries);
}

/**
 * An audit.toml can drop advisories before they reach this script, so the settings cargo audit reports must be
 * the ones it has without one. An unknown or missing setting fails too.
 */
function defaultSettings(settings) {
  const empty = ["ignore", "target_arch", "target_os"];
  const known = [...empty, "severity", "informational_warnings"];
  return (
    isMap(settings) &&
    Object.keys(settings).every((key) => known.includes(key)) &&
    empty.every((key) => Array.isArray(settings[key]) && settings[key].length === 0) &&
    settings.severity === null
  );
}

function cargoAudit(lockfile, entries) {
  const result = run("cargo", ["audit", "--json", "--file", lockfile]);
  const body = report(lockfile, result);
  if (!body) return;
  const list = body.vulnerabilities?.list;
  if (!Array.isArray(list) || body.vulnerabilities.count !== list.length || !isMap(body.warnings)) {
    return fail(lockfile, `unexpected cargo audit report: ${result.stdout.slice(0, 2000)}`);
  }
  if (!defaultSettings(body.settings)) {
    return fail(lockfile, `cargo audit settings are not the defaults: ${JSON.stringify(body.settings)}`);
  }
  if (result.status !== 0 && list.length === 0) return fail(lockfile, "cargo audit failed but lists no advisory");
  const warnings = Object.entries(body.warnings).map(([kind, found]) => `${kind} ${found.length}`);
  if (warnings.length > 0) console.log(`${lockfile}: warnings: ${warnings.join(", ")}`);
  judge(lockfile, list.map((v) => ({ id: v.advisory?.id, name: v.package?.name })), entries);
}

function hexAudit(lockfile, entries) {
  const mine = entries.filter((e) => e.lockfile === lockfile);
  const env = { ...process.env };
  for (const name of ["HEX_IGNORE_ADVISORIES", "HEX_IGNORE_RETIREMENTS", "HEX_OFFLINE"]) delete env[name];
  const cwd = join(ROOT, dirname(lockfile));
  // --check-locked: the audit is of the committed lockfile, not of one resolved here.
  const fetched = run("mix", ["deps.get", "--check-locked"], { cwd, env });
  if (fetched.status !== 0) {
    return fail(lockfile, `mix deps.get exited ${fetched.status} ${fetched.stdout ?? ""}${fetched.stderr ?? ""}`);
  }
  // Hex reads `hex: [ignore_advisories: ..]` and `ignore_retirements` in mix.exs only when the matching
  // variable is unset. Both are always set, to the allowlist or to a name that matches nothing.
  env.HEX_IGNORE_ADVISORIES = mine.map((e) => e.id).join(",") || "none";
  env.HEX_IGNORE_RETIREMENTS = "none-0";
  const result = run("mix", ["hex.audit"], { cwd, env });
  console.log(`${lockfile}: ${(result.stdout ?? "").trim()}`);
  if (result.status !== 0) return fail(lockfile, `mix hex.audit exited ${result.status} ${result.stderr ?? ""}`);
  // hex.audit only warns about an ignored id that matches nothing, so these are not checked for use.
  for (const entry of mine) accepted(entry);
}

const AUDITS = { npm: npmAudit, cargo: cargoAudit, hex: hexAudit };

const locks = lockfiles();
if (locks.length === 0) fail("git ls-files", "no lockfile found");
const entries = allowlist(locks);
for (const lockfile of locks) AUDITS[TOOLS[basename(lockfile)]](lockfile, entries);
for (const entry of entries) {
  if (entry.tool !== "hex" && !used.has(entry)) {
    fail(entry.lockfile, `the allowlist entry ${entry.id} (${entry.package}) matches no finding; remove it`);
  }
}

for (const failure of failures) console.error(`dependency audit: ${failure}`);
if (failures.length > 0) process.exit(1);
console.log(`dependency audit: ok, ${locks.length} lockfiles`);
