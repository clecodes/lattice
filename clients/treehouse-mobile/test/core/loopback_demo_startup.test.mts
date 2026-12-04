import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertPrivateChain } from "@treetopdevs/lattice-shell-kit/testing/beam";

// The loopback demo server starts the BEAM relay before it binds its HTTP port. When that port is taken, startup
// rejects and the caller holds no stop() handle, so the server itself must kill the relay and remove its files.
// References: this process's own child processes (pgrep -P), and the relay's gate root directories.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/** Live child processes of this test process that run the pilot relay script. */
function pilotChildren(): string[] {
  try {
    return execFileSync("pgrep", ["-f", "-P", String(process.pid), "pilot_node"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch {
    return []; // pgrep exits 1 when nothing matches.
  }
}

/**
 * Relay gate roots this process made (makeGateRoot: `<base>/treehouse-mobile-relay-<n>-<pid>`). Only a root that
 * passes the private-chain rule can hold relay files: makeGateRoot leaves a refused base's directory behind and
 * moves on to `$RUNNER_TEMP`.
 */
function relayRoots(): string[] {
  const bases = [join(REPO, "_build/test/tmp"), ...(process.env.RUNNER_TEMP ? [process.env.RUNNER_TEMP] : [])];
  const mine = new RegExp(`^treehouse-mobile-relay-\\d+-${process.pid}$`);
  const usable = (dir: string) => {
    try {
      assertPrivateChain(realpathSync(dir));
      return true;
    } catch {
      return false;
    }
  };
  return bases.flatMap((base) =>
    existsSync(base) ? readdirSync(base).filter((n) => mine.test(n)).map((n) => join(base, n)).filter(usable) : [],
  );
}

test("an occupied port makes startup reject, and the relay it started is stopped", { timeout: 120_000 }, async (t) => {
  const { startLoopbackDemo } = await import("../support/loopback_demo");
  const holder = createServer();
  await new Promise<void>((done) => holder.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => holder.close(() => done())));
  const { port } = holder.address() as AddressInfo;
  assert.deepEqual(pilotChildren(), [], "no relay before startup");

  await assert.rejects(startLoopbackDemo({ port }), (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE");
  assert.deepEqual(pilotChildren(), [], "the relay process is gone");
  assert.deepEqual(relayRoots(), [], "the relay's temporary files are gone");
});
