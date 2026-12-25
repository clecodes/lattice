import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Row 692: scans an `expo export` directory for demo and self-check literals. `npm run export:fence` builds
// the iOS release bundle and runs this over it.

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

/** Every reason the export in `dir` fails the fence; empty when it passes. */
export function fenceViolations(dir: string): string[] {
  const files = filesUnder(join(dir, "_expo/static/js"));
  if (files.length === 0) return ["no bundle under _expo/static/js"];
  const found: string[] = [];
  let known = false;
  for (const file of files) {
    const bytes = readFileSync(file);
    known ||= holds(bytes, KNOWN_APP_STRING);
    for (const literal of FENCED_LITERALS) if (holds(bytes, literal)) found.push(`${relative(dir, file)}: holds "${literal}"`);
  }
  if (!known) found.push(`no bundle holds the known app string "${KNOWN_APP_STRING}"`);
  return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  const found = dir ? fenceViolations(dir) : ["usage: export_fence.mts <export directory>"];
  for (const line of found) console.error(`export fence: ${line}`);
  if (found.length > 0) process.exit(1);
  console.log("export fence: ok");
}
