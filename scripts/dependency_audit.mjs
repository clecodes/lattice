// Audits every tracked lockfile (backlog row 765): npm audit, cargo audit and mix hex.audit.
//
// npm is audited for production dependencies only (--omit=dev).
//
// A finding fails the run unless .github/dependency-audit-allowlist.json accepts it for that lockfile and the
// entry is not past its review date. A report that is missing or cannot be read fails too, and so does a
// tool that would read some other file than the lockfile named here. No audit command is retried; rerun the job.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ALLOWLIST = ".github/dependency-audit-allowlist.json";
const TOOLS = { "package-lock.json": "npm", "Cargo.lock": "cargo", "mix.lock": "hex" };
const FIELDS = ["tool", "lockfile", "id", "package", "added", "review_by", "reason"];
const MAX_DAYS = 90;
// The time all the commands of one lockfile have together, so that a stalled one leaves time for the rest.
const LOCKFILE_LIMIT_MS = 180_000;

const failures = [];
const fail = (where, message) => failures.push(`${where}: ${message}`);

// Set for each lockfile in turn.
let deadline;

function run(command, args, { cwd = ROOT, env = process.env } = {}) {
  // A timeout of 0 would mean none.
  const limit = deadline === undefined ? {} : { timeout: Math.max(1, deadline - Date.now()), killSignal: "SIGKILL" };
  return spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...limit });
}

/** Why a command did not succeed, naming the error when it never exited, as when it ran out of time. */
const exit = (result) => result.error?.message ?? `exit ${result.status}`;

/** The tracked lockfiles, so a new one is audited without an edit here and node_modules is never read. */
function lockfiles() {
  const listed = run("git", ["ls-files", "-z"]);
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const paths = listed.stdout.split("\0");
  // npm reads a shrinkwrap instead of a package-lock.json, and none is audited by name here.
  for (const path of paths) if (basename(path) === "npm-shrinkwrap.json") fail(path, "npm-shrinkwrap.json is not audited");
  return paths.filter((path) => Object.hasOwn(TOOLS, basename(path)));
}

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether two paths name one file or directory; false when either cannot be read. */
function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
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

/** Each finding must be accepted for this lockfile and package. */
function judge(lockfile, findings, entries) {
  for (const { id, name, aliases = [] } of findings) {
    const ids = [id, ...aliases].map((known) => known.toLowerCase());
    const entry = entries.find((e) => e.lockfile === lockfile && ids.includes(e.id.toLowerCase()) && e.package === name);
    if (!entry) fail(lockfile, `${id} (${name}) is not accepted`);
    else if (!used.has(entry)) accepted(entry);
  }
}

/** The JSON report of an audit that exits 0 for no findings and 1 for some. */
function report(lockfile, result) {
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    fail(lockfile, `the audit did not finish (${exit(result)}) ${result.stderr ?? ""}`);
    return null;
  }
  let body = null;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    // Reported below, with every other output that is not a report.
  }
  if (isMap(body)) return body;
  fail(lockfile, `the audit wrote no report: ${(result.stderr || result.stdout).slice(0, 2000)}`);
  return null;
}

function hasWorkspaces(cwd) {
  try {
    const { workspaces } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    // npm takes a list, or an object that holds the list as `packages`. It refuses the flags for an empty one.
    const listed = workspaces?.packages ?? workspaces;
    return listed !== undefined && !(Array.isArray(listed) && listed.length === 0);
  } catch {
    return false;
  }
}

function npmAudit(lockfile, entries) {
  const cwd = join(ROOT, dirname(lockfile));
  if (existsSync(join(cwd, "npm-shrinkwrap.json"))) {
    return fail(lockfile, "npm would read the npm-shrinkwrap.json beside it instead");
  }
  // In a workspace npm reads the lockfile of the root, which it reports as its prefix.
  const prefix = run("npm", ["prefix"], { cwd });
  if (prefix.status !== 0 || !samePath((prefix.stdout ?? "").trim(), cwd)) {
    const read = (prefix.stdout ?? "").trim();
    return fail(lockfile, `npm would not read this lockfile (${exit(prefix)}): its prefix is ${read} ${prefix.stderr ?? ""}`);
  }
  // A flag wins over an .npmrc: offline, npm reports no finding without asking, and `optional=false` or a
  // workspace setting can leave part of the lockfile out. npm refuses the workspace flags where there is no
  // workspace.
  const args = ["audit", "--omit=dev", "--package-lock-only", "--offline=false", "--include=optional", "--json"];
  if (hasWorkspaces(cwd)) args.push("--workspaces", "--include-workspace-root");
  const result = run("npm", args, { cwd });
  const body = report(lockfile, result);
  if (!body) return;
  if (body.auditReportVersion !== 2 || !isMap(body.vulnerabilities)) {
    return fail(lockfile, `unexpected npm report: ${result.stdout.slice(0, 2000)}`);
  }
  // A `via` object is an advisory; a string names the dependency that carries it.
  const known = (via) => isMap(via) || (typeof via === "string" && Object.hasOwn(body.vulnerabilities, via));
  for (const [name, v] of Object.entries(body.vulnerabilities)) {
    if (!Array.isArray(v?.via) || v.via.length === 0 || !v.via.every(known)) {
      fail(lockfile, `unreadable npm vulnerability ${name}: ${JSON.stringify(v)}`);
    }
  }
  const leaves = Object.values(body.vulnerabilities).flatMap((v) => (Array.isArray(v?.via) ? v.via.filter(isMap) : []));
  if (leaves.length === 0 && (result.status !== 0 || Object.keys(body.vulnerabilities).length > 0)) {
    return fail(lockfile, "npm reports a finding but names no advisory");
  }
  const findings = leaves.map((leaf) => ({
    id: /\/(GHSA(?:-[0-9a-z]{4}){3})$/.exec(leaf.url ?? "")?.[1],
    name: leaf.name,
    url: leaf.url,
  }));
  for (const bad of findings.filter((f) => !f.id)) fail(lockfile, `an advisory with no GHSA id: ${bad.name} ${bad.url}`);
  // Each vulnerability has to lead to an advisory, its own or through the dependencies it names. Names that
  // only lead to each other would otherwise pass beside an accepted finding.
  const reaches = new Set();
  const leads = (via) => isMap(via) || reaches.has(via);
  for (let before = -1; before < reaches.size; ) {
    before = reaches.size;
    for (const [name, v] of Object.entries(body.vulnerabilities)) if (v?.via?.some?.(leads)) reaches.add(name);
  }
  for (const name of Object.keys(body.vulnerabilities)) {
    if (!reaches.has(name)) fail(lockfile, `npm vulnerability ${name} reaches no advisory`);
  }
  judge(lockfile, findings.filter((f) => f.id), entries);
}

// cargo audit reports these kinds only when the setting names them.
const WARNING_KINDS = ["notice", "unmaintained", "unsound"];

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
    settings.severity === null &&
    Array.isArray(settings.informational_warnings) &&
    WARNING_KINDS.every((kind) => settings.informational_warnings.includes(kind))
  );
}

function cargoAudit(lockfile, entries) {
  const result = run("cargo", ["audit", "--json", "--file", lockfile]);
  const body = report(lockfile, result);
  if (!body) return;
  const { list, count, found } = body.vulnerabilities ?? {};
  if (!Array.isArray(list) || count !== list.length || found !== list.length > 0 || !isMap(body.warnings)) {
    return fail(lockfile, `unexpected cargo audit report: ${result.stdout.slice(0, 2000)}`);
  }
  if (!defaultSettings(body.settings)) {
    return fail(lockfile, `cargo audit settings are not the defaults: ${JSON.stringify(body.settings)}`);
  }
  if (result.status !== 0 && list.length === 0) return fail(lockfile, "cargo audit failed but lists no advisory");
  const findings = list.map((v) => ({ id: v.advisory?.id, name: v.package?.name }));
  // A warning that carries an advisory (unsound, unmaintained, notice) is judged like a vulnerability. A
  // yanked release has no advisory and is only printed.
  for (const [kind, found] of Object.entries(body.warnings)) {
    if (!Array.isArray(found)) return fail(lockfile, `unexpected cargo audit warnings: ${kind}`);
    console.log(`${lockfile}: warnings: ${kind} ${found.length}`);
    if (kind !== "yanked") findings.push(...found.map((w) => ({ id: w?.advisory?.id, name: w?.package?.name })));
  }
  for (const bad of findings.filter((f) => !f.id)) fail(lockfile, `a finding with no advisory id: ${bad.name}`);
  judge(lockfile, findings.filter((f) => f.id), entries);
}

/**
 * The advisories in the "Ignored advisories:" listing of Hex 2.8, or null when the output is anything else.
 * Each is a line `  package version - ID (SEVERITY)`, then indented lines, one of which may name other ids.
 */
function ignoredAdvisories(out) {
  const [header, ...lines] = out.split("\n");
  if (header !== "Ignored advisories:") return null;
  const findings = [];
  for (const line of lines) {
    const found = /^  (\S+) \S+ - (\S+)(?: \([A-Z]+\))?$/.exec(line);
    const aliases = /^    aka: (.+)$/.exec(line)?.[1].split(", ");
    if (found) findings.push({ name: found[1], id: found[2], aliases: [] });
    else if (aliases && findings.length > 0) findings.at(-1).aliases.push(...aliases);
    else if (line !== "" && !line.startsWith("    ")) return null;
  }
  return findings.length > 0 ? findings : null;
}

function hexAudit(lockfile, entries) {
  const mine = entries.filter((e) => e.lockfile === lockfile);
  const env = { ...process.env };
  delete env.HEX_OFFLINE;
  // Unset, a task's preferred environment could give the commands below different lockfiles.
  env.MIX_ENV = "dev";
  const cwd = join(ROOT, dirname(lockfile));
  // --check-locked: the audit is of the committed lockfile, not of one resolved here.
  const fetched = run("mix", ["deps.get", "--check-locked"], { cwd, env });
  if (fetched.status !== 0) {
    return fail(lockfile, `mix deps.get failed (${exit(fetched)}) ${fetched.stdout ?? ""}${fetched.stderr ?? ""}`);
  }
  // Hex reads `hex: [ignore_advisories: ..]` and `ignore_retirements` in mix.exs only when the matching
  // variable is unset. Both are always set, to the allowlist or to a name that matches nothing.
  // mix.exs can point Mix at another lockfile, which is then what both commands read.
  const asked = run(
    "mix",
    ["eval", "--no-deps-check", "--no-compile", "--no-archives-check", "IO.puts(Path.expand(Mix.Project.config()[:lockfile]))"],
    { cwd, env },
  );
  const used = (asked.stdout ?? "").trim().split("\n").at(-1);
  if (asked.status !== 0 || !samePath(used, join(ROOT, lockfile))) {
    return fail(lockfile, `Mix would not read this lockfile (${exit(asked)}, ${used}) ${asked.stderr ?? ""}`);
  }
  env.HEX_IGNORE_ADVISORIES = mine.map((e) => e.id).join(",") || "none";
  env.HEX_IGNORE_RETIREMENTS = "none-0";
  const result = run("mix", ["hex.audit"], { cwd, env });
  const out = (result.stdout ?? "").replace(/\x1b\[[0-9;]*m/g, "").trim();
  console.log(`${lockfile}: ${out}`);
  if (result.status !== 0) return fail(lockfile, `mix hex.audit failed (${exit(result)}) ${result.stderr ?? ""}`);
  // Exit 0 alone is not a report. Hex 2.8 prints this line and nothing else when it found nothing, and the
  // listing of what it ignored when that was all it found.
  const clean = out === "No retired or security advisory packages found";
  const findings = clean ? [] : ignoredAdvisories(out);
  if (!findings) return fail(lockfile, "mix hex.audit wrote no report");
  // Hex ignores by id alone, so the package is checked here.
  judge(lockfile, findings, entries);
}

const AUDITS = { npm: npmAudit, cargo: cargoAudit, hex: hexAudit };

const locks = lockfiles();
if (locks.length === 0) fail("git ls-files", "no lockfile found");
const entries = allowlist(locks);
for (const lockfile of locks) {
  try {
    deadline = Date.now() + LOCKFILE_LIMIT_MS;
    AUDITS[TOOLS[basename(lockfile)]](lockfile, entries);
  } catch (error) {
    // A report of a shape not foreseen above fails this lockfile and leaves the others audited.
    fail(lockfile, `could not be judged: ${error.stack}`);
  }
}
for (const entry of entries) {
  if (!used.has(entry)) {
    fail(entry.lockfile, `the allowlist entry ${entry.id} (${entry.package}) matches no finding; remove it`);
  }
}

for (const failure of failures) console.error(`dependency audit: ${failure}`);
if (failures.length > 0) process.exit(1);
console.log(`dependency audit: ok, ${locks.length} lockfiles`);
