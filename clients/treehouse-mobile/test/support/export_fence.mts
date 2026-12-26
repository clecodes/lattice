import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Row 692: scans an `expo export` directory for demo and self-check literals. `npm run export:fence` builds
// the iOS release bundle into a directory of its own, so that no other run can replace it, and scans that.

export const FENCED_LITERALS = [
  "lattice-demo-wss",
  "EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN",
  "DEMO_KEYS_PUBLIC",
  "Their keys are public",
  "Run Self-check",
  "demo-endpoints.json",
  "treehouse_selfcheck_throwaway_v1",
  "treehouse_selfcheck_v1.db",
  "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
] as const;

// A screen title every build ships. Its absence means the scan is not reading the app's strings.
export const KNOWN_APP_STRING = "Verify & audit";

// Hermes stores a string that holds any non-ASCII character as UTF-16.
const holds = (bytes: Buffer, text: string) => bytes.includes(text, 0, "utf8") || bytes.includes(Buffer.from(text, "utf16le"));

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/** The iOS bundle the export says it wrote, or why there is none. */
function iosBundle(dir: string): { path: string } | { missing: string } {
  let name: unknown;
  try {
    name = JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8"))?.fileMetadata?.ios?.bundle;
  } catch {
    return { missing: "no readable metadata.json" };
  }
  // Compared after resolving, so that a name with `..` in it cannot leave the iOS output directory.
  const output = resolve(dir, "_expo/static/js/ios") + sep;
  if (typeof name !== "string" || !resolve(dir, name).startsWith(output) || !name.endsWith(".hbc")) {
    return { missing: "metadata.json names no iOS Hermes bundle" };
  }
  const path = resolve(dir, name);
  if (!existsSync(path) || !statSync(path).isFile()) return { missing: `the iOS bundle ${name} is missing` };
  // A link could stand in a bundle this export did not write. `dir` itself may sit under one, as on macOS.
  if (realpathSync(path) !== resolve(realpathSync(dir), name)) return { missing: "the iOS bundle is reached through a link" };
  return { path };
}

/** Every reason the export in `dir` fails the fence; empty when it passes. */
export function fenceViolations(dir: string): string[] {
  const bundle = iosBundle(dir);
  const found: string[] = [];
  if ("missing" in bundle) found.push(bundle.missing);
  // Only the bundle itself shows that the strings read here are the app's; a source map would hold them too.
  else if (!holds(readFileSync(bundle.path), KNOWN_APP_STRING)) {
    found.push(`the iOS bundle does not hold the known app string "${KNOWN_APP_STRING}"`);
  }
  for (const file of filesUnder(join(dir, "_expo/static/js"))) {
    const bytes = readFileSync(file);
    for (const literal of FENCED_LITERALS) if (holds(bytes, literal)) found.push(`${relative(dir, file)}: holds "${literal}"`);
  }
  return found;
}

/** Exports the iOS release bundle into a new directory, scans it and removes it. */
function exportViolations(): string[] {
  const app = fileURLToPath(new URL("../../", import.meta.url));
  const dir = mkdtempSync(join(app, ".export-ci-"));
  try {
    // --clear: a cached transform can carry the values of another environment.
    const run = spawnSync("expo", ["export", "--platform", "ios", "--clear", "--output-dir", relative(app, dir)], {
      cwd: app,
      stdio: "inherit",
    });
    if (run.status !== 0) return [`expo export failed (${run.error?.message ?? `exit ${run.status ?? run.signal}`})`];
    return fenceViolations(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2];
  const found =
    arg === "--export" ? exportViolations() : arg ? fenceViolations(arg) : ["usage: export_fence.mts --export | <export directory>"];
  for (const line of found) console.error(`export fence: ${line}`);
  if (found.length > 0) process.exit(1);
  console.log("export fence: ok");
}
