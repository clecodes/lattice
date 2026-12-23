import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import {
  createIdentityFromSeedHex,
  MemoryDemoStorage,
  strictCarrierVerifier,
  strictOpVerifier,
} from "../src/lib/custody";
import { base64ToBytes, connectCarrierWebSocket, type Verifier } from "@treetopdevs/lattice-client";
import {
  BrowserEcosystemHost,
  type DemoEndpointsManifest,
} from "../src/lib/browser_host";
import {
  authorToolshedBeacon,
  authorToolshedBorrowGrant,
  authorToolshedRequest,
  authorToolshedShedCommand,
  authorToolshedToolCommand,
  authorTownshipCommand,
  authorTreehouseCommand,
  framesToOps,
  frontierIds,
  inspectReplicaLog,
  observeToolshedShed,
  observeToolshedTool,
  observeTownshipMatter,
  observeTreehouse,
  pickCapabilityForCommand,
  signToolshedCustodyConsent,
} from "../src/lib/products";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const TEST_DEMO_DIR = path.join(REPO_ROOT, "output/demo_ecosystem/live_gate_run");
const BASE_PORT = 4240;
const LIVEVIEW_PORT = 4125;

function spawnLines(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { child: ChildProcess; waitFor: (prefix: string, timeoutMs?: number) => Promise<string> } {
  const child = spawn(cmd, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buffer = "";
  const lines: string[] = [];
  const waiters: { prefix: string; resolve: (line: string) => void }[] = [];

  const handleChunk = (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? "";
    for (const line of parts) {
      lines.push(line);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (line.includes(waiters[i]!.prefix)) {
          const w = waiters.splice(i, 1)[0]!;
          w.resolve(line);
        }
      }
    }
  };

  child.stdout?.on("data", handleChunk);
  child.stderr?.on("data", handleChunk);

  const waitFor = (prefix: string, timeoutMs = 30_000): Promise<string> => {
    const existing = lines.find((l) => l.includes(prefix));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for "${prefix}". Last lines:\n${lines.slice(-15).join("\n")}`));
      }, timeoutMs);
      waiters.push({
        prefix,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
      });
    });
  };

  return { child, waitFor };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string | (() => string),
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for condition: ${msg}`);
}


/**
 * A `ws` socket that can hold the relay's first `frontier_result` (the first reply after the
 * authenticated hello) until the test releases it, so a sync can be paused mid-round.
 */
const syncGate = {
  holding: false,
  held: [] as (() => void)[],
  onHeld: null as (() => void) | null,
  release() {
    this.holding = false;
    for (const deliver of this.held.splice(0)) deliver();
  },
};
class GatedWebSocket extends WebSocket {
  override addEventListener(type: string, listener: (...args: unknown[]) => void, options?: unknown): void {
    if (type !== "message") {
      (super.addEventListener as (t: string, l: unknown, o?: unknown) => void)(type, listener, options);
      return;
    }
    const gated = (event: { data: unknown }) => {
      const text = typeof event.data === "string" ? event.data : String(event.data);
      if (syncGate.holding && text.includes('"frontier_result"')) {
        syncGate.held.push(() => listener.call(this, event));
        syncGate.onHeld?.();
        return;
      }
      listener.call(this, event);
    };
    (super.addEventListener as (t: string, l: unknown, o?: unknown) => void)("message", gated, options);
  }
}

/**
 * An operation verifier that, while `holding`, parks the first check it is asked for until the test
 * releases it, so an online feed sync can be paused after its pull, with every frame still unverified.
 */
const verifyGate = {
  holding: false,
  held: [] as (() => void)[],
  onHeld: null as (() => void) | null,
  release() {
    this.holding = false;
    for (const go of this.held.splice(0)) go();
  },
};
const gatedVerifier: Verifier = {
  async verify(author, bytes, sig) {
    if (verifyGate.holding) {
      await new Promise<void>((resolve) => {
        verifyGate.held.push(resolve);
        verifyGate.onHeld?.();
      });
    }
    return strictOpVerifier.verify(author, bytes, sig);
  },
};

const relayProc = spawnLines("scripts/demo_ecosystem_relay.sh", [
  "--reset",
  "--dir",
  TEST_DEMO_DIR,
  "--base-port",
  String(BASE_PORT),
]);

let liveViewProc: ReturnType<typeof spawnLines> | null = null;
const stewardHost = new BrowserEcosystemHost({
  storage: new MemoryDemoStorage(),
  webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
  pollMs: 60_000,
});
const neighborHost = new BrowserEcosystemHost({
  storage: new MemoryDemoStorage(),
  webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
  pollMs: 60_000,
});
const fenceStorage = new MemoryDemoStorage();
const fenceHost = new BrowserEcosystemHost({
  storage: fenceStorage,
  webSocket: GatedWebSocket as unknown as typeof globalThis.WebSocket,
  pollMs: 60_000,
});

const onlineFenceStorage = new MemoryDemoStorage();
const onlineFenceHost = new BrowserEcosystemHost({
  storage: onlineFenceStorage,
  webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
  pollMs: 60_000,
});
// Read once per feed and sync it builds, so set before the first configure.
Object.defineProperty(onlineFenceHost, "verifier", { value: gatedVerifier });

try {
  await relayProc.waitFor("PILOT_READY", 60_000);

  const manifest: DemoEndpointsManifest = JSON.parse(
    fs.readFileSync(path.join(TEST_DEMO_DIR, "demo-endpoints.json"), "utf8"),
  );

  // The endpoint file names no path: the seeds come from this run's own fixture directory. The root
  // seed is read only to sign the beacon, the one op no published persona may author.
  const readSeed = (file: string) =>
    fs.readFileSync(path.join(TEST_DEMO_DIR, "identities", file), "utf8").trim();
  assert.equal(JSON.stringify(manifest).includes(TEST_DEMO_DIR), false, "the endpoint file holds no path");

  const steward = createIdentityFromSeedHex("demo-steward", readSeed("participant_steward.seed"));
  const neighbor = createIdentityFromSeedHex("demo-neighbor", readSeed("participant_neighbor.seed"));
  const root = createIdentityFromSeedHex("demo-root", readSeed("root.seed"));
  assert.equal(manifest.participants.root!.pubkey, root.publicKeyBase64);
  assert.equal(manifest.participants.steward!.pubkey, steward.publicKeyBase64);
  const realmByPubkey = {
    [steward.publicKeyBase64]: steward.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
    [root.publicKeyBase64]: root.realm,
  };

  await stewardHost.configure(manifest.endpoints, steward, "gate-steward");
  await neighborHost.configure(manifest.endpoints, neighbor, "gate-neighbor");
  await stewardHost.goOnline();
  await neighborHost.goOnline();

  const ep = (name: string) => {
    const found = manifest.endpoints.find((e) => e.name === name);
    assert.ok(found, `missing endpoint ${name}`);
    return found;
  };

  // ── 0. Every seeded op in the five fresh logs is honored by lattice-client ────
  for (const host of [stewardHost, neighborHost]) {
    await waitUntil(
      () => manifest.endpoints.every((e) => host.getFrames(e.replica).length >= e.initial_ops),
      "initial pull of all five logs",
    );
    for (const e of manifest.endpoints) {
      const inspected = inspectReplicaLog(e.product, host.getFrames(e.replica), realmByPubkey);
      const refused = inspected.ops.filter((o) => o.quarantined).map((o) => `${o.id}:${o.reason}`);
      assert.deepEqual(refused, [], `${e.name} quarantines no seeded op`);
    }
  }

  // ── 1. Treehouse: online post, offline post + heal, unauthorized quarantine ─
  const threadEp = ep("treehouse_thread");
  await waitUntil(
    () =>
      stewardHost.getFrames(threadEp.replica).length >= 4 &&
      neighborHost.getFrames(threadEp.replica).length >= 4,
    "initial treehouse thread pull",
  );

  const stewardPostCap = pickCapabilityForCommand(
    "Treehouse.Thread",
    stewardHost.getFrames(threadEp.replica),
    steward.publicKeyBase64,
    "post",
    realmByPubkey,
  );
  assert.ok(stewardPostCap, "steward post cap");

  await stewardHost.appendLocalFrame(
    threadEp.replica,
    await authorTreehouseCommand({
      product: "Treehouse.Thread",
      replica: threadEp.replica,
      deps: frontierIds(stewardHost.getFrames(threadEp.replica)),
      signer: steward.signer,
      capId: stewardPostCap,
      command: { command: "post", text: "Live push from steward" },
    }),
  );

  // Neighbor receives steward's post via ops_available push (pollMs is 60s)
  await waitUntil(() => {
    const ops = framesToOps(
      "Treehouse.Thread",
      neighborHost.getFrames(threadEp.replica),
      realmByPubkey,
    );
    return observeTreehouse("Treehouse.Thread", ops).posts.some(
      (p) => p.text === "Live push from steward",
    );
  }, "neighbor receives steward Treehouse post by push");

  // Neighbor goes OFFLINE, authors offline post, then goes ONLINE -> steward converges
  await neighborHost.goOffline();
  const neighborPostCap = pickCapabilityForCommand(
    "Treehouse.Thread",
    neighborHost.getFrames(threadEp.replica),
    neighbor.publicKeyBase64,
    "post",
    realmByPubkey,
  );
  assert.ok(neighborPostCap, "neighbor post cap");

  await neighborHost.appendLocalFrame(
    threadEp.replica,
    await authorTreehouseCommand({
      product: "Treehouse.Thread",
      replica: threadEp.replica,
      deps: frontierIds(neighborHost.getFrames(threadEp.replica)),
      signer: neighbor.signer,
      capId: neighborPostCap,
      command: { command: "post", text: "Written while offline on neighbor tab" },
    }),
  );
  assert.equal(neighborHost.getPendingCount(threadEp.replica), 1);

  await neighborHost.goOnline();
  await waitUntil(() => {
    const ops = framesToOps(
      "Treehouse.Thread",
      stewardHost.getFrames(threadEp.replica),
      realmByPubkey,
    );
    return observeTreehouse("Treehouse.Thread", ops).posts.some(
      (p) => p.text === "Written while offline on neighbor tab",
    );
  }, "steward converges on neighbor offline Treehouse post");
  assert.equal(neighborHost.getPendingCount(threadEp.replica), 0);

  // ── 2. Township + Live Phoenix LiveView server_push convergence ────────────
  liveViewProc = spawnLines("scripts/demo_ecosystem_township_live.sh", [
    String(LIVEVIEW_PORT),
    TEST_DEMO_DIR,
  ]);
  await liveViewProc.waitFor("TOWNSHIP_DEMO_LIVE_READY", 60_000);

  const matterEp = ep("township_matter");
  const neighborMatterCap = pickCapabilityForCommand(
    "Township.Matter",
    neighborHost.getFrames(matterEp.replica),
    neighbor.publicKeyBase64,
    "post",
    realmByPubkey,
  );
  assert.ok(neighborMatterCap, "neighbor matter post cap");

  const livePostText = "Browser starter comment verified in Phoenix LiveView!";
  await neighborHost.appendLocalFrame(
    matterEp.replica,
    await authorTownshipCommand({
      replica: matterEp.replica,
      deps: frontierIds(neighborHost.getFrames(matterEp.replica)),
      signer: neighbor.signer,
      capId: neighborMatterCap,
      command: { command: "post", text: livePostText },
    }),
  );

  // Wait for stewardHost to converge on neighbor's Township post first
  await waitUntil(
    () => {
      const view = observeTownshipMatter(stewardHost.getFrames(matterEp.replica), realmByPubkey);
      return view.posts.some((p) => p.text === livePostText);
    },
    () =>
      `steward Township view converges on neighbor post (neighbor pending=${neighborHost.getPendingCount(matterEp.replica)}, neighbor feed=${JSON.stringify(neighborHost.getFeedState().routes.find((r) => r.replica === matterEp.replica))})`,
  );

  // Verify Phoenix LiveView's CarrierProjection receives the browser-authored post via ops_available push!
  await liveViewProc.waitFor(livePostText, 15_000);
  // Also confirm the LiveView endpoint itself is serving HTTP 200.
  const lvRes = await fetch(`http://127.0.0.1:${LIVEVIEW_PORT}/township`);
  assert.equal(lvRes.status, 200);

  // ── 3. Toolshed Shed + Tool (ADR 0007 dual-signed custody + lease + BEAM oracle) ─
  const shedEp = ep("toolshed_shed");
  const toolEp = ep("toolshed_tool");

  // The fresh fixture seeds one loan (row 763, D-1010): the tool is out to the neighbor, its leased
  // borrow cap is due at epoch 1 and a root beacon at epoch 2 has passed it, so no visitor has to
  // sign a beacon to see an overdue loan.
  const seededTool = observeToolshedTool(stewardHost.getFrames(toolEp.replica), realmByPubkey);
  assert.equal(seededTool.custody.available, false, "the fresh tool is out on loan");
  assert.equal(seededTool.loan?.borrowerPubkey, neighbor.publicKeyBase64);
  assert.equal(seededTool.loan?.dueEpoch, 1);
  assert.equal(seededTool.loan?.overdue, true, "the seeded loan is overdue on the fresh fixture");
  assert.equal(seededTool.currentEpoch, 2n);
  assert.equal(seededTool.requests.length, 1);
  assert.equal(seededTool.requests[0]?.resolved, true);

  const stewardBulletinCap = pickCapabilityForCommand(
    "Toolshed.Shed",
    stewardHost.getFrames(shedEp.replica),
    steward.publicKeyBase64,
    "post_bulletin",
    realmByPubkey,
  );
  assert.ok(stewardBulletinCap, "steward bulletin cap");

  await stewardHost.appendLocalFrame(
    shedEp.replica,
    await authorToolshedShedCommand({
      replica: shedEp.replica,
      deps: frontierIds(stewardHost.getFrames(shedEp.replica)),
      signer: steward.signer,
      capId: stewardBulletinCap,
      command: { command: "post_bulletin", text: "Saturday shed cleanup at 9am" },
    }),
  );

  await waitUntil(
    () =>
      observeToolshedShed(neighborHost.getFrames(shedEp.replica), realmByPubkey).bulletin ===
      "Saturday shed cleanup at 9am",
    "neighbor receives Toolshed bulletin",
  );

  // Neighbor sends durable :inbox borrow request
  const borrowReq = await authorToolshedRequest({
    replica: toolEp.replica,
    deps: frontierIds(neighborHost.getFrames(toolEp.replica)),
    signer: neighbor.signer,
    requestKind: "borrow",
  });
  await neighborHost.appendLocalFrame(toolEp.replica, borrowReq);

  await waitUntil(
    () =>
      observeToolshedTool(stewardHost.getFrames(toolEp.replica), realmByPubkey).requests.some(
        (r) => r.opId === borrowReq.id && !r.resolved,
      ),
    "steward receives neighbor borrow request",
  );

  // Steward tries unconsented transfer -> quarantined as missing_consent on BOTH peers!
  const custodyCap = pickCapabilityForCommand(
    "Toolshed.Tool",
    stewardHost.getFrames(toolEp.replica),
    steward.publicKeyBase64,
    "custody_transfer",
    realmByPubkey,
  );
  assert.ok(custodyCap, "steward custody cap");

  const unconsentedFrame = await authorToolshedToolCommand({
    replica: toolEp.replica,
    deps: frontierIds(stewardHost.getFrames(toolEp.replica)),
    signer: steward.signer,
    capId: custodyCap,
    command: {
      command: "custody_transfer",
      toPubkeyBase64: neighbor.publicKeyBase64,
      requestOpId: borrowReq.id,
      consentSigBase64: null,
    },
  });
  await stewardHost.appendLocalFrame(toolEp.replica, unconsentedFrame);

  await waitUntil(() => {
    const inspected = inspectReplicaLog(
      "Toolshed.Tool",
      neighborHost.getFrames(toolEp.replica),
      realmByPubkey,
    );
    return inspected.ops.some(
      (o) => o.id === unconsentedFrame.id && o.quarantined && o.reason === "missing_consent",
    );
  }, "neighbor observes unconsented custody_transfer quarantined");

  // Neighbor signs ADR 0007 consent; steward executes dual-signed transfer + due epoch 2 lease
  const consentSig = await signToolshedCustodyConsent({
    replica: toolEp.replica,
    requestOpId: borrowReq.id,
    fromPubkeyBase64: steward.publicKeyBase64,
    recipientSigner: neighbor.signer,
  });
  const dualTransfer = await authorToolshedToolCommand({
    replica: toolEp.replica,
    deps: frontierIds(stewardHost.getFrames(toolEp.replica)),
    signer: steward.signer,
    capId: custodyCap,
    command: {
      command: "custody_transfer",
      toPubkeyBase64: neighbor.publicKeyBase64,
      requestOpId: borrowReq.id,
      consentSigBase64: consentSig,
    },
  });
  await stewardHost.appendLocalFrame(toolEp.replica, dualTransfer);

  // The lease hangs from the steward's own delegation: the root's genesis stays with the root.
  const leaseParent = pickCapabilityForCommand(
    "Toolshed.Tool",
    stewardHost.getFrames(toolEp.replica),
    steward.publicKeyBase64,
    "note_condition",
    realmByPubkey,
  );
  assert.ok(leaseParent, "steward note_condition delegation");
  await stewardHost.appendLocalFrame(
    toolEp.replica,
    await authorToolshedBorrowGrant({
      replica: toolEp.replica,
      deps: frontierIds(stewardHost.getFrames(toolEp.replica)),
      parentDelegationId: leaseParent,
      borrowerPubkeyBase64: neighbor.publicKeyBase64,
      expiresEpoch: 2,
      signer: steward.signer,
    }),
  );

  await waitUntil(() => {
    const view = observeToolshedTool(neighborHost.getFrames(toolEp.replica), realmByPubkey);
    return !view.custody.available && view.loan?.dueEpoch === 2 && !view.loan.overdue;
  }, "neighbor observes active leased loan");

  // The root signs the beacon (no published persona may), and the steward relays the signed frame
  // over its own authenticated session: the relay checks structure, never who signed. The host keeps
  // its own-author fence, so the frame does not go through it.
  const beaconFrame = await authorToolshedBeacon({
    replica: toolEp.replica,
    deps: frontierIds(stewardHost.getFrames(toolEp.replica)),
    epoch: 3,
    signer: root.signer,
  });
  const relayClient = await connectCarrierWebSocket({
    url: toolEp.ws_url,
    localRealm: steward.realm,
    replica: toolEp.replica,
    signer: steward.signer,
    expectedPeerRealm: toolEp.peer_realm,
    expectedPeerPubkey: base64ToBytes(toolEp.peer_pubkey),
    verifier: strictCarrierVerifier,
    webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  const beaconReport = await relayClient.relay(beaconFrame);
  await relayClient.close();
  assert.deepEqual(beaconReport.accepted, [beaconFrame.id], "the relay accepts the root-signed beacon");
  assert.deepEqual(beaconReport.quarantined, []);
  assert.deepEqual(beaconReport.rejected, []);

  await waitUntil(
    () =>
      observeToolshedTool(neighborHost.getFrames(toolEp.replica), realmByPubkey).loan?.overdue ===
      true,
    "neighbor computes overdue loan after epoch 3 beacon",
  );

  // Neighbor requests return, steward resolves return
  const returnReq = await authorToolshedRequest({
    replica: toolEp.replica,
    deps: frontierIds(neighborHost.getFrames(toolEp.replica)),
    signer: neighbor.signer,
    requestKind: "return",
  });
  await neighborHost.appendLocalFrame(toolEp.replica, returnReq);

  await waitUntil(
    () =>
      observeToolshedTool(stewardHost.getFrames(toolEp.replica), realmByPubkey).requests.some(
        (r) => r.opId === returnReq.id && r.requestKind === "return",
      ),
    "steward receives return request",
  );

  const returnConsent = await signToolshedCustodyConsent({
    replica: toolEp.replica,
    requestOpId: returnReq.id,
    fromPubkeyBase64: steward.publicKeyBase64,
    recipientSigner: steward.signer,
  });
  await stewardHost.appendLocalFrame(
    toolEp.replica,
    await authorToolshedToolCommand({
      replica: toolEp.replica,
      deps: frontierIds(stewardHost.getFrames(toolEp.replica)),
      signer: steward.signer,
      capId: custodyCap,
      command: {
        command: "custody_transfer",
        toPubkeyBase64: steward.publicKeyBase64,
        requestOpId: returnReq.id,
        consentSigBase64: returnConsent,
      },
    }),
  );

  await waitUntil(() => {
    const view = observeToolshedTool(neighborHost.getFrames(toolEp.replica), realmByPubkey);
    return view.custody.available && view.requests.every((r) => r.resolved);
  }, "neighbor observes tool returned home");

  // ── 3b. An offline sync paused after authentication does not land in the next profile ──
  // syncNow() runs through the production connector over a real socket. The relay's first reply after
  // the authenticated hello is held, the host switches from steward to neighbor, then the reply is
  // released: the stale round must neither pull frames into nor acknowledge anything in the
  // neighbor's profile.
  const fenceSeed = await fenceStorage.load("fence-steward");
  assert.deepEqual(fenceSeed.profiles, {}, "the fence host starts from an empty store");
  await fenceHost.configure(manifest.endpoints, steward, "fence-steward");
  const heldReply = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the paused sync never reached the relay's reply")), 15_000);
    syncGate.onHeld = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  syncGate.holding = true;
  const pausedSync = fenceHost.syncNow();
  await heldReply;
  await fenceHost.configure(manifest.endpoints, neighbor, "fence-neighbor");
  // Released well inside the request timeout, so the round fails on the fence, not on a timeout.
  syncGate.release();
  syncGate.onHeld = null;
  await pausedSync;
  const fenceNeighbor = await fenceStorage.load("fence-neighbor");
  for (const endpoint of manifest.endpoints) {
    assert.deepEqual(fenceHost.getFrames(endpoint.replica), [], `no stale frames in ${endpoint.name}`);
    const stored = fenceNeighbor.profiles[endpoint.replica];
    assert.deepEqual(stored?.frames ?? [], [], `no stale frames stored for ${endpoint.name}`);
    assert.deepEqual(stored?.acked ?? [], [], `no stale acknowledgements for ${endpoint.name}`);
  }
  // A sync started under the neighbor's own profile still pulls normally, so the empty profile above
  // is the fence at work and not a dead route.
  await fenceHost.syncNow();
  assert.ok(
    fenceHost.getFrames(toolEp.replica).length > 0,
    "a sync under the current profile still pulls",
  );

  // ── 3c. An online feed sync paused mid-verification does not land in the next profile ──
  // The feed's mount sync pulls every frame for an empty steward profile, then parks on its first
  // signature check. The host switches to an empty neighbor profile (the feed stop does not wait
  // for that sync), then the check is released: the stale round must store nothing for the neighbor.
  await onlineFenceHost.configure(manifest.endpoints, steward, "online-steward");
  const heldVerify = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the online sync never reached verification")), 30_000);
    verifyGate.onHeld = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  verifyGate.holding = true;
  const pausedOnline = onlineFenceHost.goOnline().catch((error: unknown) => error);
  await heldVerify;
  verifyGate.onHeld = null;
  await onlineFenceHost.configure(manifest.endpoints, neighbor, "online-neighbor");
  verifyGate.release();
  await pausedOnline;
  // The stale round runs on after release with no handle to await: give it time to reach a commit.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const onlineNeighbor = await onlineFenceStorage.load("online-neighbor");
  for (const endpoint of manifest.endpoints) {
    assert.deepEqual(onlineFenceHost.getFrames(endpoint.replica), [], `no stale online frames in ${endpoint.name}`);
    const stored = onlineNeighbor.profiles[endpoint.replica];
    assert.deepEqual(stored?.frames ?? [], [], `no stale online frames stored for ${endpoint.name}`);
    assert.deepEqual(stored?.acked ?? [], [], `no stale online acknowledgements for ${endpoint.name}`);
  }
  // The neighbor's own online feed still pulls, so the empty profile above is the fence at work.
  await onlineFenceHost.goOnline();
  assert.ok(
    onlineFenceHost.getFrames(toolEp.replica).length > 0,
    "an online sync under the current profile still pulls",
  );
  await onlineFenceHost.goOffline();

  // ── 4. Cross-runtime BEAM Oracle Verification on persisted relay logs ──────
  // Same resolution as scripts/demo_ecosystem_env.sh: $MIX, else the asdf shim when this machine
  // has one, else whatever `mix` is on PATH.
  const asdfMix = path.join(process.env.HOME ?? "", ".asdf/shims/mix");
  const mix = process.env.MIX || (fs.existsSync(asdfMix) ? asdfMix : "mix");
  const elixirCheck = `
    Enum.each([Treehouse.Space, Treehouse.Thread, Township.Matter, Toolshed.Shed, Toolshed.Tool], &Code.ensure_loaded!/1)

    {:ok, tool_log} = Lattice.Log.restore(${JSON.stringify(path.join(TEST_DEMO_DIR, "logs/toolshed_tool.log"))})
    model = Toolshed.ReadModel.observe(tool_log)
    true = model.custody.available?
    true = model.loan == nil
    true = length(model.requests) == 3 and Enum.all?(model.requests, & &1.resolved?)
    true = Map.get(model.evidence.reasons, ${JSON.stringify(unconsentedFrame.id)}) == :missing_consent

    {:ok, shed_log} = Lattice.Log.restore(${JSON.stringify(path.join(TEST_DEMO_DIR, "logs/toolshed_shed.log"))})
    true = Lattice.state(Toolshed.Shed, shed_log).bulletin == "Saturday shed cleanup at 9am"

    {:ok, thread_log} = Lattice.Log.restore(${JSON.stringify(path.join(TEST_DEMO_DIR, "logs/treehouse_thread.log"))})
    thread_view = Treehouse.ReadModel.observe(Treehouse.Thread, thread_log)
    true = Enum.any?(thread_view.posts, &(&1.text == "Written while offline on neighbor tab"))

    IO.puts("BEAM_ORACLE_VERIFIED")
  `;
  const beamOut = execFileSync(mix, ["run", "--no-compile", "-e", elixirCheck], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.ok(beamOut.includes("BEAM_ORACLE_VERIFIED"), `BEAM oracle output: ${beamOut}`);

  console.log(
    "PASS: live_ecosystem_gate green across Treehouse, Township (+ Phoenix LiveView push), Toolshed (ADR 0007 + leases + overdue + return), and BEAM oracle verification!",
  );
} finally {
  await stewardHost.dispose();
  await neighborHost.dispose();
  await fenceHost.dispose();
  await onlineFenceHost.dispose();
  liveViewProc?.child.kill("SIGTERM");
  relayProc.child.stdin?.end();
  relayProc.child.kill("SIGTERM");
  fs.rmSync(TEST_DEMO_DIR, { recursive: true, force: true });
}
