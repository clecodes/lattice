import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import {
  createIdentityFromSeedHex,
  MemoryDemoStorage,
  strictOpVerifier,
} from "../src/lib/custody";
import type { Verifier } from "@treetopdevs/lattice-client";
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
  pickRootDelegationId,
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
const founderHost = new BrowserEcosystemHost({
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

  const founderSeed = fs
    .readFileSync(manifest.participants.founder!.seed_file, "utf8")
    .trim();
  const neighborSeed = fs
    .readFileSync(manifest.participants.neighbor!.seed_file, "utf8")
    .trim();

  const founder = createIdentityFromSeedHex("demo-founder", founderSeed);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", neighborSeed);
  const realmByPubkey = {
    [founder.publicKeyBase64]: founder.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
  };

  await founderHost.configure(manifest.endpoints, founder, "gate-founder");
  await neighborHost.configure(manifest.endpoints, neighbor, "gate-neighbor");
  await founderHost.goOnline();
  await neighborHost.goOnline();

  const ep = (name: string) => {
    const found = manifest.endpoints.find((e) => e.name === name);
    assert.ok(found, `missing endpoint ${name}`);
    return found;
  };

  // ── 1. Treehouse: online post, offline post + heal, unauthorized quarantine ─
  const threadEp = ep("treehouse_thread");
  await waitUntil(
    () =>
      founderHost.getFrames(threadEp.replica).length >= 4 &&
      neighborHost.getFrames(threadEp.replica).length >= 4,
    "initial treehouse thread pull",
  );

  const founderPostCap = pickCapabilityForCommand(
    "Treehouse.Thread",
    founderHost.getFrames(threadEp.replica),
    founder.publicKeyBase64,
    "post",
    realmByPubkey,
  );
  assert.ok(founderPostCap, "founder post cap");

  await founderHost.appendLocalFrame(
    threadEp.replica,
    await authorTreehouseCommand({
      product: "Treehouse.Thread",
      replica: threadEp.replica,
      deps: frontierIds(founderHost.getFrames(threadEp.replica)),
      signer: founder.signer,
      capId: founderPostCap,
      command: { command: "post", text: "Live push from founder" },
    }),
  );

  // Neighbor receives founder's post via ops_available push (pollMs is 60s)
  await waitUntil(() => {
    const ops = framesToOps(
      "Treehouse.Thread",
      neighborHost.getFrames(threadEp.replica),
      realmByPubkey,
    );
    return observeTreehouse("Treehouse.Thread", ops).posts.some(
      (p) => p.text === "Live push from founder",
    );
  }, "neighbor receives founder Treehouse post by push");

  // Neighbor goes OFFLINE, authors offline post, then goes ONLINE -> founder converges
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
      founderHost.getFrames(threadEp.replica),
      realmByPubkey,
    );
    return observeTreehouse("Treehouse.Thread", ops).posts.some(
      (p) => p.text === "Written while offline on neighbor tab",
    );
  }, "founder converges on neighbor offline Treehouse post");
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

  // Wait for founderHost to converge on neighbor's Township post first
  await waitUntil(
    () => {
      const view = observeTownshipMatter(founderHost.getFrames(matterEp.replica), realmByPubkey);
      return view.posts.some((p) => p.text === livePostText);
    },
    () =>
      `founder Township view converges on neighbor post (neighbor pending=${neighborHost.getPendingCount(matterEp.replica)}, neighbor feed=${JSON.stringify(neighborHost.getFeedState().routes.find((r) => r.replica === matterEp.replica))})`,
  );

  // Verify Phoenix LiveView's CarrierProjection receives the browser-authored post via ops_available push!
  await liveViewProc.waitFor(livePostText, 15_000);
  // Also confirm the LiveView endpoint itself is serving HTTP 200.
  const lvRes = await fetch(`http://127.0.0.1:${LIVEVIEW_PORT}/township`);
  assert.equal(lvRes.status, 200);

  // ── 3. Toolshed Shed + Tool (ADR 0007 dual-signed custody + lease + BEAM oracle) ─
  const shedEp = ep("toolshed_shed");
  const toolEp = ep("toolshed_tool");

  const founderBulletinCap = pickCapabilityForCommand(
    "Toolshed.Shed",
    founderHost.getFrames(shedEp.replica),
    founder.publicKeyBase64,
    "post_bulletin",
    realmByPubkey,
  );
  assert.ok(founderBulletinCap, "founder steward bulletin cap");

  await founderHost.appendLocalFrame(
    shedEp.replica,
    await authorToolshedShedCommand({
      replica: shedEp.replica,
      deps: frontierIds(founderHost.getFrames(shedEp.replica)),
      signer: founder.signer,
      capId: founderBulletinCap,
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
      observeToolshedTool(founderHost.getFrames(toolEp.replica), realmByPubkey).requests.some(
        (r) => r.opId === borrowReq.id && !r.resolved,
      ),
    "founder receives neighbor borrow request",
  );

  // Founder tries unconsented transfer -> quarantined as missing_consent on BOTH peers!
  const custodyCap = pickCapabilityForCommand(
    "Toolshed.Tool",
    founderHost.getFrames(toolEp.replica),
    founder.publicKeyBase64,
    "custody_transfer",
    realmByPubkey,
  );
  assert.ok(custodyCap, "founder custody cap");

  const unconsentedFrame = await authorToolshedToolCommand({
    replica: toolEp.replica,
    deps: frontierIds(founderHost.getFrames(toolEp.replica)),
    signer: founder.signer,
    capId: custodyCap,
    command: {
      command: "custody_transfer",
      toPubkeyBase64: neighbor.publicKeyBase64,
      requestOpId: borrowReq.id,
      consentSigBase64: null,
    },
  });
  await founderHost.appendLocalFrame(toolEp.replica, unconsentedFrame);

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

  // Neighbor signs ADR 0007 consent; founder executes dual-signed transfer + due epoch 2 lease
  const consentSig = await signToolshedCustodyConsent({
    replica: toolEp.replica,
    requestOpId: borrowReq.id,
    fromPubkeyBase64: founder.publicKeyBase64,
    recipientSigner: neighbor.signer,
  });
  const dualTransfer = await authorToolshedToolCommand({
    replica: toolEp.replica,
    deps: frontierIds(founderHost.getFrames(toolEp.replica)),
    signer: founder.signer,
    capId: custodyCap,
    command: {
      command: "custody_transfer",
      toPubkeyBase64: neighbor.publicKeyBase64,
      requestOpId: borrowReq.id,
      consentSigBase64: consentSig,
    },
  });
  await founderHost.appendLocalFrame(toolEp.replica, dualTransfer);

  const rootCap = pickRootDelegationId(
    "Toolshed.Tool",
    founderHost.getFrames(toolEp.replica),
    founder.publicKeyBase64,
    realmByPubkey,
  );
  assert.ok(rootCap, "tool root cap");
  await founderHost.appendLocalFrame(
    toolEp.replica,
    await authorToolshedBorrowGrant({
      replica: toolEp.replica,
      deps: frontierIds(founderHost.getFrames(toolEp.replica)),
      parentDelegationId: rootCap,
      borrowerPubkeyBase64: neighbor.publicKeyBase64,
      expiresEpoch: 2,
      signer: founder.signer,
    }),
  );

  await waitUntil(() => {
    const view = observeToolshedTool(neighborHost.getFrames(toolEp.replica), realmByPubkey);
    return !view.custody.available && view.loan?.dueEpoch === 2 && !view.loan.overdue;
  }, "neighbor observes active leased loan");

  // Founder advances beacon to epoch 3 -> overdue computed!
  await founderHost.appendLocalFrame(
    toolEp.replica,
    await authorToolshedBeacon({
      replica: toolEp.replica,
      deps: frontierIds(founderHost.getFrames(toolEp.replica)),
      epoch: 3,
      signer: founder.signer,
    }),
  );

  await waitUntil(
    () =>
      observeToolshedTool(neighborHost.getFrames(toolEp.replica), realmByPubkey).loan?.overdue ===
      true,
    "neighbor computes overdue loan after epoch 3 beacon",
  );

  // Neighbor requests return, founder resolves return
  const returnReq = await authorToolshedRequest({
    replica: toolEp.replica,
    deps: frontierIds(neighborHost.getFrames(toolEp.replica)),
    signer: neighbor.signer,
    requestKind: "return",
  });
  await neighborHost.appendLocalFrame(toolEp.replica, returnReq);

  await waitUntil(
    () =>
      observeToolshedTool(founderHost.getFrames(toolEp.replica), realmByPubkey).requests.some(
        (r) => r.opId === returnReq.id && r.requestKind === "return",
      ),
    "founder receives return request",
  );

  const returnConsent = await signToolshedCustodyConsent({
    replica: toolEp.replica,
    requestOpId: returnReq.id,
    fromPubkeyBase64: founder.publicKeyBase64,
    recipientSigner: founder.signer,
  });
  await founderHost.appendLocalFrame(
    toolEp.replica,
    await authorToolshedToolCommand({
      replica: toolEp.replica,
      deps: frontierIds(founderHost.getFrames(toolEp.replica)),
      signer: founder.signer,
      capId: custodyCap,
      command: {
        command: "custody_transfer",
        toPubkeyBase64: founder.publicKeyBase64,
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
  // the authenticated hello is held, the host switches from founder to neighbor, then the reply is
  // released: the stale round must neither pull frames into nor acknowledge anything in the
  // neighbor's profile.
  const fenceSeed = await fenceStorage.load("fence-founder");
  assert.deepEqual(fenceSeed.profiles, {}, "the fence host starts from an empty store");
  await fenceHost.configure(manifest.endpoints, founder, "fence-founder");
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
  // The feed's mount sync pulls every frame for an empty founder profile, then parks on its first
  // signature check. The host switches to an empty neighbor profile (the feed stop does not wait
  // for that sync), then the check is released: the stale round must store nothing for the neighbor.
  await onlineFenceHost.configure(manifest.endpoints, founder, "online-founder");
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
    true = length(model.requests) == 2 and Enum.all?(model.requests, & &1.resolved?)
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
  await founderHost.dispose();
  await neighborHost.dispose();
  await fenceHost.dispose();
  await onlineFenceHost.dispose();
  liveViewProc?.child.kill("SIGTERM");
  relayProc.child.stdin?.end();
  relayProc.child.kill("SIGTERM");
  fs.rmSync(TEST_DEMO_DIR, { recursive: true, force: true });
}
