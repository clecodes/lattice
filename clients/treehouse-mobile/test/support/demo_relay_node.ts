import { spawn } from "node:child_process";
import { awaitExit, codePathArgs, elixirBin, pinnedBeamPath, repoRoot } from "@treetopdevs/lattice-shell-kit/testing/beam";
import type { PilotRelay } from "@treetopdevs/lattice-shell-kit/testing/relay";

// Row 632 (demo scaffolding): `scripts/demo_relay_node.exs` started as a separate OS process, as
// apps/lattice_carrier_server/test/demo_relay_node_test.exs spawns it: the unchanged pilot node on a manifest,
// plus the loopback admit endpoint for the named instances. shell-kit's spawnPilotManifestServer cannot pass
// these arguments, so the spawner lives here and shell-kit is not touched. Readiness is every manifest INSTANCE
// line, PILOT_READY and `DEMO_ADMIT_READY <port>`, in any order. Nothing here prints a seed.

const DEMO_SCRIPT = "scripts/demo_relay_node.exs";

export interface DemoRelayNode extends PilotRelay {
  /** The bound admit port. */
  admitPort: number;
  /** Row 641: the `DEMO_SLOTS_READY <claimed>/<total>` line, when slots are on. */
  slotsReady: string | null;
}

/** Row 641 (demo scaffolding): `--slots-dir` turns on the demo slot pool; readiness then also waits for DEMO_SLOTS_READY. */
export interface DemoSlotsOptions {
  slotsDir: string;
  /** 0 (the default): each slot on an ephemeral port. */
  slotBasePort?: number;
}

/** `admitPort` 0 lets the relay bind a free port and report it (`admitPort` on the result); any other port is required. */
export async function spawnDemoRelayNode(
  manifestPath: string,
  admitPort: number,
  instances: string[] = ["space", "thread"],
  slots: DemoSlotsOptions | null = null,
): Promise<DemoRelayNode> {
  const slotArgs = slots === null ? [] : ["--slots-dir", slots.slotsDir, "--slot-base-port", String(slots.slotBasePort ?? 0)];
  const child = spawn(
    elixirBin(),
    [...codePathArgs(), DEMO_SCRIPT, manifestPath, "--admit-instances", instances.join(","), "--admit-port", String(admitPort), ...slotArgs],
    { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: pinnedBeamPath() } },
  );
  const output: string[] = [];
  child.stderr.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  const found: Record<string, { port: number; pubkey: string }> = {};
  let pilotReady = false;
  let admitReady: number | null = null;
  let slotsReady: string | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`demo relay never became ready:\n${output.join("")}`)), 90_000);
      const settle = () => {
        if (pilotReady && admitReady !== null && (slots === null || slotsReady !== null) && instances.every((name) => found[name])) {
          clearTimeout(timeout);
          if (admitPort !== 0 && admitReady !== admitPort) reject(new Error(`admit endpoint bound ${admitReady}, not ${admitPort}`));
          else resolve();
        }
      };
      let buffered = "";
      child.stdout.on("data", (chunk: Buffer) => {
        buffered += chunk.toString();
        const lines = buffered.split(/\r?\n/);
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          output.push(`${line}\n`);
          if (line.startsWith("INSTANCE ")) {
            const [name, port, pubkey] = line.slice("INSTANCE ".length).trim().split(" ");
            found[name!] = { port: Number.parseInt(port!, 10), pubkey: pubkey! };
          }
          if (line.startsWith("PILOT_READY ")) pilotReady = true;
          const admit = /^DEMO_ADMIT_READY (\d+)$/.exec(line.trim());
          if (admit) admitReady = Number.parseInt(admit[1]!, 10);
          if (/^DEMO_SLOTS_READY \d+\/\d+$/.test(line.trim())) slotsReady = line.trim();
          settle();
        }
      });
      // Not "exit": that can come before the last of the output, which says why the relay stopped.
      child.once("close", (code) => {
        clearTimeout(timeout);
        reject(new Error(`demo relay exited (${code}) before ready:\n${output.join("")}`));
      });
    });
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await awaitExit(child, 15_000).catch(() => undefined);
    }
    throw error;
  }
  return {
    pid: child.pid!,
    instances: found,
    output,
    admitPort: admitReady!,
    slotsReady,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin.write("stop\n");
      const code = await awaitExit(child, 15_000);
      if (code !== 0) throw new Error(`demo relay exited with ${code}:\n${output.join("")}`);
    },
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      await awaitExit(child, 15_000);
    },
  };
}
