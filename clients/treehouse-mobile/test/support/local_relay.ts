import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { connectCarrierWebSocket, verifyEd25519 } from "@treetopdevs/lattice-client";
import type { CarrierWebSocketClient } from "@treetopdevs/lattice-client";
import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import { makeGateRoot, runBeamSupport } from "@treetopdevs/lattice-shell-kit/testing/beam";
import { spawnPilotManifestServer, writePilotManifest } from "@treetopdevs/lattice-shell-kit/testing/relay";
import type { PilotRelay } from "@treetopdevs/lattice-shell-kit/testing/relay";
import { spawnDemoRelayNode } from "./demo_relay_node";
import type { DemoRelayNode } from "./demo_relay_node";
import type { Group, TestIdentity } from "./group_fixture";

// The local BEAM relay: `pilot_node.exs` on loopback with a hand-written manifest, one route per
// group replica, started as a separate OS process. Only the identities passed in `admit` are trusted
// peers and relay realms; any other key is refused at the hello. The admin then relays the group's
// frames over the real socket, so the relay logs start from exactly what the fixture authored.
//
// Needs the BEAM test build once: `MIX_ENV=test ~/.asdf/shims/mix compile` from the repo root.
// The empty path logs are written by the Tauri shell's fixture script (reused, not copied): an empty
// replica-named `Log.new/1` dump per route. The relay's transport seeds are random per run and are
// written 0600 by the kit; they are never printed.

const PILOT_SCRIPT = "apps/lattice_carrier_server/priv/pilot_node.exs";
const EMPTY_LOG_FIXTURE = "clients/treehouse-tauri-shell/test/support/treehouse_enrollment_fixture.exs";
const MANIFEST_NAME = "treehouse-mobile-manifest.json";

export interface LocalRelay {
  routes: CarrierRoute[];
  /**
   * Row 632 (demo scaffolding): with `demoAdmission`, the loopback admit endpoint's origin
   * (`http://127.0.0.1:<port>`, POST /demo/admit), else null. The port is picked before the first boot, so the
   * origin survives `restart()`.
   */
  admitOrigin: string | null;
  /** Row 641: the relay's `DEMO_SLOTS_READY <claimed>/<total>` line at boot, with `demoSlots`; else null. */
  slotsReady: string | null;
  /** kill -9, then the same manifest, logs and ports again (no cleanup between). Admission rows are forgotten. */
  restart(): Promise<void>;
  /**
   * Row 625 (relay loss): kill -9, rewrite both path logs empty with the same fixture script over the same root
   * and labels, then boot the same manifest (same seeds, ports and relay keys). Rejects if a port or relay key
   * changed, so the routes a phone saved still name this relay.
   */
  wipeAndRestart(): Promise<void>;
  /** Stdin EOF path; test-only, no controlled-stop claim. */
  stop(): Promise<void>;
  /** SIGKILL, as a crashed host. */
  kill(): Promise<void>;
}

let started = 0;

export interface LocalRelayOptions {
  /** Row 632: run `scripts/demo_relay_node.exs` with demo admission on both routes. */
  demoAdmission?: boolean;
  /**
   * Row 625: trusted peers that are not relay realms. Their hello is accepted and they can pull, but every
   * `relay` they send is refused `read_only`.
   */
  readOnly?: TestIdentity[];
  /**
   * Row 641: with `demoAdmission`, also the demo slot pool under `dir` (`--slots-dir`, ephemeral slot ports). The
   * caller owns `dir`. No restart is offered with slots: base port 0 moves the slot ports on every boot.
   */
  demoSlots?: { dir: string };
}

export async function startLocalRelay(group: Group, admit: TestIdentity[], opts: LocalRelayOptions = {}): Promise<LocalRelay> {
  if (!admit.some((identity) => identity.pubkey === group.admin.pubkey))
    throw new Error("the admin must be admitted to seed the relay");
  const root = makeGateRoot(`treehouse-mobile-relay-${++started}`);
  const logs = [
    { label: "space", replica: group.space.replica, frames: group.space.frames },
    { label: "thread", replica: group.thread.replica, frames: group.thread.frames },
  ];
  let relay: PilotRelay | null = null;
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    await runBeamSupport(EMPTY_LOG_FIXTURE, [root, ...logs.map((l) => `${l.label}=${l.replica}`)], "FIXTURE_READY");
    if (opts.demoSlots && !opts.demoAdmission) throw new Error("demo slots need demo admission");
    // Port 0 on the first boot: the relay binds a free port itself and reports it, so no port is chosen and then
    // released for another process to take (row 742). A restart must keep the routes, so it names the bound ports.
    const ports: Record<string, number> = Object.fromEntries(logs.map((log) => [log.label, 0]));
    let admitPort = 0;
    const seeds = Object.fromEntries(logs.map((log) => [log.label, randomBytes(32).toString("hex")]));
    const slots = opts.demoSlots ? { slotsDir: opts.demoSlots.dir } : null;
    const boot = () => {
      const manifest = writePilotManifest({
        dir: root,
        manifestName: MANIFEST_NAME,
        trustedPeers: [...admit, ...(opts.readOnly ?? [])].map((identity) => ({ realm: identity.realm, pubkey: identity.pubkey })),
        instances: logs.map((log) => ({
          name: log.label,
          port: ports[log.label]!,
          seedHex: seeds[log.label]!,
          logFile: join(root, `${log.label}.log`),
          relayRealms: admit.map((identity) => identity.realm),
        })),
      });
      return opts.demoAdmission ? spawnDemoRelayNode(manifest, admitPort, undefined, slots) : spawnPilotManifestServer(manifest, PILOT_SCRIPT);
    };
    relay = await boot();
    if (opts.demoAdmission) admitPort = (relay as DemoRelayNode).admitPort;
    const routes: CarrierRoute[] = logs.map((log) => {
      const instance = relay!.instances[log.label];
      if (!instance || !(instance.port > 0)) throw new Error(`relay did not start ${log.label}`);
      ports[log.label] = instance.port;
      return {
        replica: log.replica,
        url: `ws://127.0.0.1:${instance.port}/carrier`,
        expectedPeerRealm: `relay-${log.label}`,
        expectedPeerPubkey: instance.pubkey,
      };
    });
    for (const [i, log] of logs.entries()) {
      const client = await connectAs(group.admin, routes[i]!);
      try {
        for (const frame of log.frames) {
          const report = await client.relay(frame);
          if (report.accepted.length !== 1 || report.accepted[0] !== frame.id)
            throw new Error(`seeding ${log.label}: frame ${frame.id} not accepted (${JSON.stringify(report)})`);
        }
      } finally {
        client.close();
      }
    }
    let running: PilotRelay = relay;
    const reboot = async () => {
      // The ports were just released by a kill -9; a bind that still races the close is retried.
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const next = await boot();
          for (const [i, log] of logs.entries()) {
            const instance = next.instances[log.label];
            if (!instance || instance.port !== ports[log.label] || instance.pubkey !== routes[i]!.expectedPeerPubkey) {
              await next.kill();
              throw new Error(`relay restarted ${log.label} on another port or key`);
            }
          }
          running = next;
          return;
        } catch (error) {
          lastError = error;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    };
    return {
      routes,
      admitOrigin: !opts.demoAdmission ? null : `http://127.0.0.1:${admitPort}`,
      slotsReady: (relay as { slotsReady?: string | null }).slotsReady ?? null,
      async restart() {
        await running.kill();
        await reboot();
      },
      async wipeAndRestart() {
        await running.kill();
        await runBeamSupport(EMPTY_LOG_FIXTURE, [root, ...logs.map((l) => `${l.label}=${l.replica}`)], "FIXTURE_READY");
        await reboot();
      },
      async stop() {
        try {
          await running.stop();
        } finally {
          cleanup();
        }
      },
      async kill() {
        try {
          await running.kill();
        } finally {
          cleanup();
        }
      },
    };
  } catch (error) {
    await relay?.kill().catch(() => undefined);
    cleanup();
    throw error;
  }
}

const fromBase64 = (value: string) => Uint8Array.from(Buffer.from(value, "base64"));

/** Open an authenticated carrier session to `route` as `identity`, pinning the relay's realm and key. */
export function connectAs(identity: TestIdentity, route: CarrierRoute): Promise<CarrierWebSocketClient> {
  return connectCarrierWebSocket({
    url: route.url,
    localRealm: identity.realm,
    replica: route.replica,
    signer: identity.signer,
    expectedPeerRealm: route.expectedPeerRealm,
    expectedPeerPubkey: fromBase64(route.expectedPeerPubkey),
    verifier: { verify: (pubkey, bytes, sig) => verifyEd25519(sig, bytes, pubkey) },
  });
}
