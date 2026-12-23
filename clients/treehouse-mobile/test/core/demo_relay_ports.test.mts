import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, Server } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { makeGateRoot, runBeamSupport } from "@treetopdevs/lattice-shell-kit/testing/beam";
import { writePilotManifest } from "@treetopdevs/lattice-shell-kit/testing/relay";
import { spawnDemoRelayNode } from "../support/demo_relay_node";
import { startDemoSlotsEnv } from "../support/demo_slots_env";
import { buildGroup } from "../support/group_fixture";
import { connectAs, startLocalRelay } from "../support/local_relay";

// Row 742: the harness used to choose a free port, release it, and hand it to the relay, so any process that took
// the port in between made the boot fail with eaddrinuse. The relay now binds port 0 and reports what it bound.

/** Until restored, every listening port this process releases is taken again at once, as by an unlucky neighbour. */
function takeReleasedPorts(): { taken: number[]; restore(): Promise<void> } {
  const close = Server.prototype.close;
  const holders: Server[] = [];
  const taken: number[] = [];
  Server.prototype.close = function (this: Server, done?: (error?: Error) => void) {
    const address = this.address() as AddressInfo | null;
    return close.call(this, (error?: Error) => {
      if (!address) return void done?.(error);
      const holder = createServer();
      holders.push(holder);
      taken.push(address.port);
      holder.once("error", () => done?.(error));
      holder.listen(address.port, "127.0.0.1", () => done?.(error));
    });
  };
  return {
    taken,
    async restore() {
      Server.prototype.close = close;
      await Promise.all(holders.map((holder) => new Promise<void>((done) => holder.close(() => done()))));
    },
  };
}

test("a demo relay boots although every port the harness releases is taken at once", { timeout: 120_000 }, async (t) => {
  const thief = takeReleasedPorts();
  t.after(() => thief.restore());
  // The thief itself works: a released port cannot be bound again.
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  assert.deepEqual(thief.taken, [port]);
  const again = createServer();
  await assert.rejects(
    new Promise<void>((done, fail) => again.once("error", fail).listen(port, "127.0.0.1", done)),
    (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE",
  );

  const e = await startDemoSlotsEnv({ preclaim: 15 });
  t.after(() => e.stop());
  assert.equal(e.slotsReady, "DEMO_SLOTS_READY 15/16");
  assert.ok(Number(new URL(e.admitOrigin).port) > 0);
});

test("a demo relay restart keeps the ports the first boot reported", { timeout: 120_000 }, async (t) => {
  const group = await buildGroup({ members: 0 });
  const relay = await startLocalRelay(group, [group.admin], { demoAdmission: true });
  t.after(() => relay.kill());
  const ports = [relay.admitOrigin!, ...relay.routes.map((r) => r.url)].map((url) => Number(new URL(url).port));
  assert.ok(ports.every((port) => port > 0));
  assert.equal(new Set(ports).size, 3);
  await relay.restart();
  assert.equal((await fetch(`${relay.admitOrigin}/demo/admit`, { method: "POST", body: "{}" })).status, 400);
  for (const [i, frames] of [group.space.frames, group.thread.frames].entries()) {
    const client = await connectAs(group.admin, relay.routes[i]!);
    try {
      assert.deepEqual([...(await client.advertise())].sort(), frames.map((f) => f.id).sort());
    } finally {
      client.close();
    }
  }
});

test("an occupied fixed admit port still fails the start, naming eaddrinuse", { timeout: 120_000 }, async (t) => {
  const group = await buildGroup({ members: 0 });
  const root = makeGateRoot("treehouse-mobile-fixed-port");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await runBeamSupport("clients/treehouse-tauri-shell/test/support/treehouse_enrollment_fixture.exs", [root, `space=${group.space.replica}`], "FIXTURE_READY");
  const manifest = writePilotManifest({
    dir: root,
    manifestName: "relay.json",
    trustedPeers: [{ realm: group.admin.realm, pubkey: group.admin.pubkey }],
    instances: [{ name: "space", port: 0, seedHex: randomBytes(32).toString("hex"), logFile: join(root, "space.log"), relayRealms: [group.admin.realm] }],
  });
  const holder = createServer();
  await new Promise<void>((done) => holder.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => holder.close(() => done())));
  await assert.rejects(spawnDemoRelayNode(manifest, (holder.address() as AddressInfo).port, ["space"]), /demo relay exited[\s\S]*eaddrinuse/);
});
