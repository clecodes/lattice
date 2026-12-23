import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  authorCarrierDelegation,
  authorCarrierOp,
  authorTownshipCommand,
  authorTownshipGenesis,
  authorTreehouseCommand,
  materialize,
  type CarrierOpFrame,
  type CarrierTerm,
} from "@treetopdevs/lattice-client";
import type { FeedState, ShellHost } from "@treetopdevs/lattice-shell-kit/sync";
import { BrowserEcosystemHost, demoRoleFromQuery, type DemoEndpoint } from "../src/lib/browser_host";
import {
  createIdentityFromSeedHex,
  MemoryDemoStorage,
  strictCarrierVerifier,
  strictOpVerifier,
  type DemoIdentity,
  type DemoStorage,
  type PersistedDemoSnapshot,
} from "../src/lib/custody";
import {
  authorToolshedBeacon,
  authorToolshedBorrowGrant,
  authorToolshedBorrowHandoff,
  authorToolshedRequest,
  authorToolshedShedCommand,
  authorToolshedToolCommand,
  decodersForProduct,
  framesToOps,
  frontierIds,
  inspectReplicaLog,
  isReplicaRoot,
  logEnded,
  nextBeaconEpoch,
  observeToolshedShed,
  observeToolshedTool,
  observeTownshipMatter,
  observeTreehouse,
  pickCapabilityForCommand,
  pickRootDelegationId,
  quarantineReasonFor,
  signToolshedCustodyConsent,
  toolshedToolSchema,
  validLeaseDueEpoch,
} from "../src/lib/products";

const FOUNDER_SEED = "11".repeat(32);
const NEIGHBOR_SEED = "22".repeat(32);
const STEWARD_SEED = "33".repeat(32);

async function testCustodyAndStorage() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const msg = new TextEncoder().encode("lattice-browser-starter-custody-check");
  const sig = await founder.signer.sign(msg);

  assert.equal(strictCarrierVerifier.verify(founder.publicKey, msg, sig), true);
  assert.equal(await strictOpVerifier.verify(founder.publicKeyBase64, msg, sig), true);

  const tampered = new Uint8Array(msg);
  tampered[0] = tampered[0]! ^ 0xff;
  assert.equal(strictCarrierVerifier.verify(founder.publicKey, tampered, sig), false);
  assert.equal(await strictOpVerifier.verify(founder.publicKeyBase64, tampered, sig), false);

  const storage = new MemoryDemoStorage();
  const initial = await storage.load("ns-1");
  assert.deepEqual(initial.profiles, {});
  await storage.save({
    version: 1,
    namespace: "ns-1",
    profiles: { "replica:test": { frames: [], outbox: ["a"], acked: [] } },
  });
  const loaded = await storage.load("ns-1");
  assert.deepEqual(loaded.profiles["replica:test"]?.outbox, ["a"]);
  await storage.clear("ns-1");
  assert.deepEqual((await storage.load("ns-1")).profiles, {});
}

async function testToolshedDualSignedCustodyAndOverdue() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const realmByPubkey = {
    [founder.publicKeyBase64]: founder.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
  };

  const replica = "replica:tool:unit-saw";
  const frames: CarrierOpFrame[] = [];

  const genesisDel = await authorCarrierDelegation({
    replica,
    audiencePubkey: founder.publicKeyBase64,
    parentId: null,
    ops: ["describe", "note_condition", "custody_transfer"],
    roles: ["custody"],
    live: true,
    signer: founder.signer,
  });
  frames.push(
    await authorCarrierOp({
      replica,
      deps: [],
      signer: founder.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "genesis"], ["delegation", genesisDel], ["map", []]]],
    }),
  );

  frames.push(
    await authorToolshedToolCommand({
      replica,
      deps: frontierIds(frames),
      signer: founder.signer,
      capId: genesisDel.id,
      command: { command: "describe", text: "Wet tile saw" },
    }),
  );

  // Neighbor requests borrow via durable :inbox op
  const borrowReq = await authorToolshedRequest({
    replica,
    deps: frontierIds(frames),
    signer: neighbor.signer,
    requestKind: "borrow",
  });
  frames.push(borrowReq);

  // Unconsented transfer MUST quarantine as missing_consent (ADR 0007)
  const unconsented = await authorToolshedToolCommand({
    replica,
    deps: frontierIds(frames),
    signer: founder.signer,
    capId: genesisDel.id,
    command: {
      command: "custody_transfer",
      toPubkeyBase64: neighbor.publicKeyBase64,
      requestOpId: borrowReq.id,
      consentSigBase64: null,
    },
  });
  frames.push(unconsented);

  let view = observeToolshedTool(frames, realmByPubkey);
  assert.equal(view.custody.available, true);
  assert.equal(view.quarantinedCount, 1);
  const inspectedBefore = inspectReplicaLog("Toolshed.Tool", frames, realmByPubkey);
  const badRow = inspectedBefore.ops.find((o) => o.id === unconsented.id);
  assert.equal(badRow?.quarantined, true);
  assert.equal(badRow?.reason, "missing_consent");

  // Neighbor signs ADR 0007 consent; founder transfers custody + issues leased borrow Cap
  const consentSig = await signToolshedCustodyConsent({
    replica,
    requestOpId: borrowReq.id,
    fromPubkeyBase64: founder.publicKeyBase64,
    recipientSigner: neighbor.signer,
  });
  const transfer = await authorToolshedToolCommand({
    replica,
    deps: frontierIds(frames),
    signer: founder.signer,
    capId: genesisDel.id,
    command: {
      command: "custody_transfer",
      toPubkeyBase64: neighbor.publicKeyBase64,
      requestOpId: borrowReq.id,
      consentSigBase64: consentSig,
    },
  });
  frames.push(transfer);

  const borrowGrant = await authorToolshedBorrowGrant({
    replica,
    deps: frontierIds(frames),
    parentDelegationId: genesisDel.id,
    borrowerPubkeyBase64: neighbor.publicKeyBase64,
    expiresEpoch: 4,
    signer: founder.signer,
  });
  frames.push(borrowGrant);

  view = observeToolshedTool(frames, realmByPubkey);
  assert.equal(view.custody.available, false);
  assert.equal(view.custody.holder, "demo-neighbor");
  assert.equal(view.loan?.dueEpoch, 4);
  assert.equal(view.loan?.overdue, false);
  assert.equal(view.requests[0]?.resolved, true);

  // Advance beacon past due epoch 4 -> overdue becomes true
  frames.push(
    await authorToolshedBeacon({
      replica,
      deps: frontierIds(frames),
      epoch: 5,
      signer: founder.signer,
    }),
  );
  view = observeToolshedTool(frames, realmByPubkey);
  assert.equal(view.loan?.overdue, true);
  assert.equal(view.currentEpoch, 5n);

  // Neighbor requests return, founder resolves return
  const returnReq = await authorToolshedRequest({
    replica,
    deps: frontierIds(frames),
    signer: neighbor.signer,
    requestKind: "return",
  });
  frames.push(returnReq);

  const returnConsent = await signToolshedCustodyConsent({
    replica,
    requestOpId: returnReq.id,
    fromPubkeyBase64: founder.publicKeyBase64,
    recipientSigner: founder.signer,
  });
  frames.push(
    await authorToolshedToolCommand({
      replica,
      deps: frontierIds(frames),
      signer: founder.signer,
      capId: genesisDel.id,
      command: {
        command: "custody_transfer",
        toPubkeyBase64: founder.publicKeyBase64,
        requestOpId: returnReq.id,
        consentSigBase64: returnConsent,
      },
    }),
  );

  view = observeToolshedTool(frames, realmByPubkey);
  assert.equal(view.custody.available, true);
  assert.equal(view.loan, null);
  assert.equal(view.requests.every((r) => r.resolved), true);
}

async function testShedAndTownshipQuarantine() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const realmByPubkey = {
    [founder.publicKeyBase64]: founder.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
  };

  // Shed unauthorized steward bulletin quarantines
  const shedReplica = "replica:shed:unit-shed";
  const shedGenesis = await authorCarrierDelegation({
    replica: shedReplica,
    audiencePubkey: founder.publicKeyBase64,
    parentId: null,
    ops: ["set_name", "vouch_in", "list_tool", "post_bulletin"],
    roles: ["steward"],
    live: true,
    signer: founder.signer,
  });
  const shedFrames: CarrierOpFrame[] = [
    await authorCarrierOp({
      replica: shedReplica,
      deps: [],
      signer: founder.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "genesis"], ["delegation", shedGenesis], ["map", []]]],
    }),
  ];
  shedFrames.push(
    await authorToolshedShedCommand({
      replica: shedReplica,
      deps: frontierIds(shedFrames),
      signer: founder.signer,
      capId: shedGenesis.id,
      command: { command: "set_name", text: "Oak Block Shed" },
    }),
  );
  shedFrames.push(
    await authorToolshedShedCommand({
      replica: shedReplica,
      deps: frontierIds(shedFrames),
      signer: neighbor.signer,
      capId: null,
      command: { command: "post_bulletin", text: "Forged notice" },
    }),
  );
  const shedView = observeToolshedShed(shedFrames, realmByPubkey);
  assert.equal(shedView.name, "Oak Block Shed");
  assert.equal(shedView.bulletin, "");
  assert.equal(shedView.quarantinedCount, 1);

  // An integer above 2^53-1, at any depth of any argument, refuses its op as the built-in tables do.
  const high: CarrierTerm = ["int", "9007199254740992"];
  for (const product of ["Township.Matter", "Toolshed.Shed", "Toolshed.Tool"] as const) {
    for (const [command, { arity }] of decodersForProduct(product)) {
      for (let position = 0; position < arity; position++) {
        for (const term of [high, ["list", [high]], ["tuple", [["nil"], high]], ["map", [[high, ["nil"]]]], ["map", [[["nil"], ["mapset", [high]]]]]] as CarrierTerm[]) {
          const args = Array.from({ length: arity }, (_, i): CarrierTerm => i === position ? term : ["bin", "eA=="]);
          const [op] = framesToOps(product, [{ ...shedFrames[1]!, body: ["tuple", [["atom", command], ["list", args]]] }], realmByPubkey);
          assert.equal(op!.structuralError, "malformed_term", `${product} ${command} ${position} ${JSON.stringify(term)}`);
          assert.equal(op!.value, null);
        }
      }
    }
  }
  const highName = await observeToolshedShed([...shedFrames.slice(0, 1),
    { ...shedFrames[1]!, body: ["tuple", [["atom", "set_name"], ["list", [high]]]] }], realmByPubkey);
  assert.equal(highName.name, "");
  assert.equal(highName.quarantinedCount, 1);

  // Township Matter unauthorized close quarantines
  const matterReplica = "replica:township:unit-matter";
  const genesisFrame = await authorTownshipGenesis({
    replica: matterReplica,
    ops: ["set_title", "post", "close_matter", "reopen_matter"],
    roles: ["clerk"],
    signer: founder.signer,
  });
  const boundReplica = genesisFrame.replica;
  const matterFrames: CarrierOpFrame[] = [genesisFrame];
  const rootCap = pickCapabilityForCommand(
    "Township.Matter",
    matterFrames,
    founder.publicKeyBase64,
    "set_title",
    realmByPubkey,
  );
  assert.ok(rootCap);
  matterFrames.push(
    await authorTownshipCommand({
      replica: boundReplica,
      deps: frontierIds(matterFrames),
      signer: founder.signer,
      capId: rootCap,
      command: { command: "set_title", text: "Unit Bridge Matter" },
    }),
  );
  matterFrames.push(
    await authorTownshipCommand({
      replica: boundReplica,
      deps: frontierIds(matterFrames),
      signer: neighbor.signer,
      capId: null,
      command: { command: "close_matter" },
    }),
  );
  const matterView = observeTownshipMatter(matterFrames, realmByPubkey);
  assert.equal(matterView.title, "Unit Bridge Matter");
  assert.equal(matterView.clerkLocked, false);
  assert.equal(matterView.quarantinedCount, 1);
}

const TOOL_REPLICA = "replica:tool:unit-host-saw";
const SPACE_REPLICA = "replica:treehouse:space:unit-host";

function endpoint(product: DemoEndpoint["product"], replica: string, port: number): DemoEndpoint {
  return {
    name: product,
    product,
    replica,
    ws_url: `ws://127.0.0.1:${port}/carrier`,
    peer_realm: "demo-relay",
    peer_pubkey: createIdentityFromSeedHex("demo-relay", "33".repeat(32)).publicKeyBase64,
    relay_realms: [],
    initial_ops: 0,
  };
}

const HOST_ENDPOINTS = [
  endpoint("Treehouse.Space", SPACE_REPLICA, 4990),
  endpoint("Toolshed.Tool", TOOL_REPLICA, 4991),
];

/** A genesis frame and one command on it: two verifiable frames, the second depending on the first. */
async function toolFrames(owner: DemoIdentity, replica = TOOL_REPLICA): Promise<CarrierOpFrame[]> {
  const genesisDel = await authorCarrierDelegation({
    replica,
    audiencePubkey: owner.publicKeyBase64,
    parentId: null,
    ops: ["describe", "note_condition", "custody_transfer"],
    roles: ["custody"],
    live: true,
    signer: owner.signer,
  });
  const genesis = await authorCarrierOp({
    replica,
    deps: [],
    signer: owner.signer,
    kind: "authority",
    cap: ["nil"],
    body: ["tuple", [["atom", "genesis"], ["delegation", genesisDel], ["map", []]]],
  });
  const describe = await authorToolshedToolCommand({
    replica,
    deps: [genesis.id],
    signer: owner.signer,
    capId: genesisDel.id,
    command: { command: "describe", text: "Wet tile saw" },
  });
  return [genesis, describe];
}

/** Memory storage whose saves can be held open or failed, and whose loads and claims can be refused. */
class ControlledStorage implements DemoStorage {
  readonly inner = new MemoryDemoStorage();
  saves = 0;
  failNextSaves = 0;
  failLoadOf: string | null = null;
  heldBy = new Set<string>();
  claimedElsewhere = new Set<string>();
  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;
  private enteredGate: (() => void) | null = null;
  /** Resolves once a save has reached the gate `holdSaves` set and is waiting on it. */
  saveBlocked: Promise<void> = Promise.resolve();

  holdSaves(): void {
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
    this.saveBlocked = new Promise((resolve) => {
      this.enteredGate = resolve;
    });
  }

  releaseSaves(): void {
    this.openGate?.();
    this.gate = null;
  }

  async load(namespace: string): Promise<PersistedDemoSnapshot> {
    if (this.failLoadOf === namespace) throw new Error("load_failed");
    return this.inner.load(namespace);
  }

  async save(snapshot: PersistedDemoSnapshot): Promise<void> {
    if (this.gate !== null) this.enteredGate?.();
    await this.gate;
    if (this.failNextSaves > 0) {
      this.failNextSaves--;
      throw new Error("save_failed");
    }
    this.saves++;
    return this.inner.save(snapshot);
  }

  clear(namespace: string): Promise<void> {
    return this.inner.clear(namespace);
  }

  async claim(namespace: string): Promise<() => void> {
    if (this.claimedElsewhere.has(namespace)) throw new Error("namespace_in_use");
    this.heldBy.add(namespace);
    return () => this.heldBy.delete(namespace);
  }
}

async function storedIds(storage: ControlledStorage, namespace: string, replica: string) {
  return (await storage.inner.load(namespace)).profiles[replica]?.frames.map((f) => f.id) ?? [];
}

async function testHostProfileSwitch() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const [genesis, describe] = await toolFrames(founder);

  // An append still waiting on a blocked save lands in the profile it was made for, not in the one
  // a later `configure` switches to.
  const storage = new ControlledStorage();
  const host = new BrowserEcosystemHost({ storage });
  await host.configure(HOST_ENDPOINTS, founder, "ns-founder");
  assert.deepEqual([...storage.heldBy], ["ns-founder"]);
  storage.holdSaves();
  const first = host.appendLocalFrame(TOOL_REPLICA, genesis!);
  const second = host.appendLocalFrame(TOOL_REPLICA, describe!);
  await storage.saveBlocked;
  const switched = host.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor");
  storage.releaseSaves();
  await Promise.all([first, second, switched]);
  assert.deepEqual(await storedIds(storage, "ns-founder", TOOL_REPLICA), [genesis!.id, describe!.id]);
  assert.deepEqual(await storedIds(storage, "ns-neighbor", TOOL_REPLICA), []);
  assert.equal(host.getIdentity(), neighbor);
  assert.deepEqual(host.getFrames(TOOL_REPLICA), []);
  assert.deepEqual([...storage.heldBy], ["ns-neighbor"], "the previous namespace is released");

  // A switch whose load fails keeps the previous identity, namespace and snapshot together.
  await host.configure(HOST_ENDPOINTS, founder, "ns-founder");

  // A frame handed over once the switch is already under way was signed for the profile being
  // left: it is refused, not stored under the next identity.
  storage.holdSaves();
  const blocking = host.mergeSync(TOOL_REPLICA, [], ["held-open"]);
  await storage.saveBlocked;
  const leaving = host.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const late = host.appendLocalFrame(TOOL_REPLICA, genesis!);
  const lateOutcome = assert.rejects(late, /host_reconfigured/);
  storage.releaseSaves();
  await Promise.all([blocking, leaving, lateOutcome]);
  assert.deepEqual(await storedIds(storage, "ns-neighbor", TOOL_REPLICA), []);
  await host.configure(HOST_ENDPOINTS, founder, "ns-founder");
  storage.failLoadOf = "ns-neighbor";
  await assert.rejects(host.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor"), /load_failed/);
  assert.equal(host.getIdentity(), founder);
  assert.equal(host.isOnline(), false);
  assert.deepEqual(host.getFrames(TOOL_REPLICA).map((f) => f.id), [genesis!.id, describe!.id]);
  assert.deepEqual([...storage.heldBy], ["ns-founder"], "the refused namespace is not kept");
  const note = await authorToolshedToolCommand({
    replica: TOOL_REPLICA,
    deps: [describe!.id],
    signer: founder.signer,
    capId: null,
    command: { command: "note_condition", text: "after the failed switch" },
  });
  await host.appendLocalFrame(TOOL_REPLICA, note);
  assert.equal((await storedIds(storage, "ns-founder", TOOL_REPLICA)).includes(note.id), true);
  assert.deepEqual(await storedIds(storage, "ns-neighbor", TOOL_REPLICA), []);

  // A namespace another tab owns is refused, and the previous profile stays in place.
  storage.failLoadOf = null;
  storage.claimedElsewhere.add("ns-neighbor");
  await assert.rejects(host.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor"), /namespace_in_use/);
  assert.equal(host.getIdentity(), founder);
  await host.dispose();
  assert.deepEqual([...storage.heldBy], []);
}

async function testHostSwitchFences() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const [genesis, describe] = await toolFrames(founder);

  // A frame the founder authored, handed over only after the switch to the neighbor has finished,
  // is refused: it never reaches the neighbor's outbox.
  const storage = new ControlledStorage();
  const states: FeedState[] = [];
  const host = new BrowserEcosystemHost({ storage, onFeedState: (state) => states.push(state) });
  await host.configure(HOST_ENDPOINTS, founder, "ns-founder");
  await host.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor");
  await assert.rejects(host.appendLocalFrames(TOOL_REPLICA, [genesis!, describe!]), /host_reconfigured/);
  assert.deepEqual(await storedIds(storage, "ns-neighbor", TOOL_REPLICA), []);
  assert.equal(host.getPendingCount(TOOL_REPLICA), 0);

  // A switch refused after the feed stopped still publishes that no route is live any more.
  states.length = 0;
  storage.claimedElsewhere.add("ns-founder");
  await assert.rejects(host.configure(HOST_ENDPOINTS, founder, "ns-founder"), /namespace_in_use/);
  assert.deepEqual(states.at(-1), { configured: false, routes: [] });
  assert.deepEqual(host.getFeedState().routes, []);
  storage.claimedElsewhere.clear();

  // A direct sync reads and commits only the profile it started under: once the profile changes,
  // its view refuses, and an acknowledgement it carries does not land in the new profile.
  await host.configure(HOST_ENDPOINTS, founder, "ns-founder");
  await host.appendLocalFrames(TOOL_REPLICA, [genesis!]);
  const fenced = (host as unknown as { fencedHost(): ShellHost }).fencedHost();
  await fenced.mergeSync(TOOL_REPLICA, [], [genesis!.id]);
  assert.equal(host.getPendingCount(TOOL_REPLICA), 0, "an unchanged profile still takes acknowledgements");
  await host.appendLocalFrames(TOOL_REPLICA, [describe!]);
  const stale = (host as unknown as { fencedHost(): ShellHost }).fencedHost();
  await host.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor");
  assert.throws(() => stale.profile(TOOL_REPLICA), /host_reconfigured/);
  assert.throws(() => stale.relay(), /host_reconfigured/);
  await assert.rejects(async () => stale.mergeSync(TOOL_REPLICA, [genesis!], [describe!.id]), /host_reconfigured/);
  assert.deepEqual(host.getFrames(TOOL_REPLICA), []);
  assert.deepEqual(await storedIds(storage, "ns-neighbor", TOOL_REPLICA), []);
  await host.dispose();

  // Disposed while a switch waits behind a blocked save: the switch releases the namespace it
  // claimed instead of adopting it, and nothing is left claimed.
  const pending = new ControlledStorage();
  const disposing = new BrowserEcosystemHost({ storage: pending });
  await disposing.configure(HOST_ENDPOINTS, founder, "ns-founder");
  pending.holdSaves();
  const blocking = disposing.mergeSync(TOOL_REPLICA, [genesis!], []);
  await pending.saveBlocked;
  const switching = disposing.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor");
  const outcome = assert.rejects(switching, /host_disposed/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([...pending.heldBy].sort(), ["ns-founder", "ns-neighbor"]);
  const disposed = disposing.dispose();
  pending.releaseSaves();
  await Promise.all([blocking, outcome, disposed]);
  assert.deepEqual([...pending.heldBy], [], "no namespace stays claimed after dispose");
  assert.equal(disposing.getIdentity(), founder);
  await assert.rejects(disposing.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor"), /host_disposed/);
  assert.deepEqual([...pending.heldBy], []);

  // Disposed while a switch is stopping the feed: the switch publishes no feed state and claims
  // nothing, so a namespace another tab holds answers host_disposed, not namespace_in_use.
  const racing = new ControlledStorage();
  const raceStates: FeedState[] = [];
  const raced = new BrowserEcosystemHost({ storage: racing, onFeedState: (state) => raceStates.push(state) });
  await raced.configure(HOST_ENDPOINTS, founder, "ns-founder");
  racing.claimedElsewhere.add("ns-neighbor");
  raceStates.length = 0;
  const raceSwitch = raced.configure(HOST_ENDPOINTS, neighbor, "ns-neighbor");
  const raceDispose = raced.dispose();
  await assert.rejects(raceSwitch, /host_disposed/);
  await raceDispose;
  assert.deepEqual(raceStates, [], "no feed state is published after dispose");
  assert.deepEqual([...racing.heldBy], []);
}

async function testHostDisposeFences() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const [genesis, describe] = await toolFrames(founder);

  // A sync view taken before dispose refuses afterwards: once the namespace lock is released another
  // tab may own the record, so a paused round must not save into it.
  const storage = new ControlledStorage();
  const host = new BrowserEcosystemHost({ storage });
  await host.configure(HOST_ENDPOINTS, founder, "ns-founder");
  await host.appendLocalFrames(TOOL_REPLICA, [genesis!]);
  const paused = (host as unknown as { fencedHost(): ShellHost }).fencedHost();
  await host.dispose();
  assert.deepEqual([...storage.heldBy], []);
  const savesAtDispose = storage.saves;
  assert.throws(() => paused.profile(TOOL_REPLICA), /host_disposed|host_reconfigured/);
  await assert.rejects(async () => paused.mergeSync(TOOL_REPLICA, [describe!], [genesis!.id]), /host_disposed|host_reconfigured/);
  await assert.rejects(host.mergeSync(TOOL_REPLICA, [describe!], [genesis!.id]), /host_disposed/);
  await assert.rejects(host.appendLocalFrames(TOOL_REPLICA, [describe!]), /host_disposed/);
  await assert.rejects(host.clearLocalStorage(), /host_disposed/);
  await assert.rejects(host.syncNow(), /host_disposed/);
  await assert.rejects(host.goOnline(), /host_disposed/);
  assert.equal(storage.saves, savesAtDispose, "nothing is saved after dispose");
  assert.deepEqual(await storedIds(storage, "ns-founder", TOOL_REPLICA), [genesis!.id]);

  // A save already under way when dispose is called finishes before the namespace is released.
  const held = new ControlledStorage();
  const busy = new BrowserEcosystemHost({ storage: held });
  await busy.configure(HOST_ENDPOINTS, founder, "ns-founder");
  held.holdSaves();
  const append = busy.appendLocalFrames(TOOL_REPLICA, [genesis!]);
  await held.saveBlocked;
  const disposing = busy.dispose();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([...held.heldBy], ["ns-founder"], "the lock is kept while a save is in flight");
  held.releaseSaves();
  await Promise.all([append, disposing]);
  assert.deepEqual([...held.heldBy], []);
  assert.deepEqual(await storedIds(held, "ns-founder", TOOL_REPLICA), [genesis!.id]);
}

async function testHostDurability() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const [genesis, describe] = await toolFrames(founder);
  const storage = new ControlledStorage();
  const host = new BrowserEcosystemHost({ storage });
  await host.configure(HOST_ENDPOINTS, founder, "ns");

  // A merge whose save failed is not remembered as done: the retry stores it.
  storage.failNextSaves = 1;
  await assert.rejects(host.mergeSync(TOOL_REPLICA, [genesis!], []), /save_failed/);
  assert.deepEqual(host.getFrames(TOOL_REPLICA), []);
  await host.mergeSync(TOOL_REPLICA, [genesis!], []);
  assert.deepEqual(await storedIds(storage, "ns", TOOL_REPLICA), [genesis!.id]);
  const savesAfterMerge = storage.saves;
  await host.mergeSync(TOOL_REPLICA, [genesis!], []);
  assert.equal(storage.saves, savesAfterMerge, "a duplicate merge after a successful save does not write");

  // Frames appended together are stored together: a failed save keeps neither.
  const note = await authorToolshedToolCommand({
    replica: TOOL_REPLICA,
    deps: [describe!.id],
    signer: founder.signer,
    capId: null,
    command: { command: "note_condition", text: "pair" },
  });
  storage.failNextSaves = 1;
  await assert.rejects(host.appendLocalFrames(TOOL_REPLICA, [describe!, note]), /save_failed/);
  assert.deepEqual(host.getFrames(TOOL_REPLICA).map((f) => f.id), [genesis!.id]);
  assert.equal(host.getPendingCount(TOOL_REPLICA), 0);
  await host.appendLocalFrames(TOOL_REPLICA, [describe!, note]);
  assert.deepEqual(await storedIds(storage, "ns", TOOL_REPLICA), [genesis!.id, describe!.id, note.id]);
  assert.equal(host.getPendingCount(TOOL_REPLICA), 2);

  // The anchor guard reflects what is held: no Space frames, no anchor profile.
  assert.equal(host.holdsAnchorProfile(), false);
  const [spaceGenesis] = await toolFrames(founder, SPACE_REPLICA);
  await host.mergeSync(SPACE_REPLICA, [spaceGenesis!], []);
  assert.equal(host.holdsAnchorProfile(), true);
  await host.clearLocalStorage();
  assert.equal(host.holdsAnchorProfile(), false);
  await host.dispose();
}

async function testStoredFramesAreVerified() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const [genesis, describe] = await toolFrames(founder);
  const [spaceGenesis] = await toolFrames(founder, SPACE_REPLICA);
  const forged = await authorToolshedToolCommand({
    replica: TOOL_REPLICA,
    deps: [genesis!.id],
    signer: founder.signer,
    capId: null,
    command: { command: "describe", text: "Altered after it was stored" },
  });
  const held = (frames: CarrierOpFrame[]) => ({ frames, outbox: [], acked: [] });
  // Each case drops the bad frame (and what depends on it) and keeps the verified rest.
  const cases: [string, CarrierOpFrame[], string[]][] = [
    // The body changed and the original id kept: the relay would never send the real frame again.
    ["altered body under the original id", [genesis!, { ...describe!, body: forged.body }], [genesis!.id]],
    ["signature from another frame", [genesis!, { ...describe!, sig: forged.sig }], [genesis!.id]],
    ["dependency not held", [describe!], []],
    ["frame of another replica", [genesis!, spaceGenesis!], [genesis!.id]],
    // `v` is outside the signed bytes: the hash and signature still check, but no projection can read it.
    ["unsupported frame version", [genesis!, { ...describe!, v: 2 } as unknown as CarrierOpFrame], [genesis!.id]],
    ["descendant of a dropped frame", [{ ...genesis!, sig: forged.sig }, describe!], []],
  ];
  for (const [label, frames, kept] of cases) {
    const storage = new ControlledStorage();
    await storage.inner.save({
      version: 1,
      namespace: "ns",
      profiles: { [TOOL_REPLICA]: held(frames), [SPACE_REPLICA]: held([spaceGenesis!]) },
    });
    const host = new BrowserEcosystemHost({ storage });
    await host.configure(HOST_ENDPOINTS, founder, "ns");
    assert.deepEqual(host.getFrames(TOOL_REPLICA).map((f) => f.id), kept, label);
    assert.deepEqual(await storedIds(storage, "ns", TOOL_REPLICA), kept, `${label}: stored record replaced`);
    assert.deepEqual(host.getFrames(SPACE_REPLICA).map((f) => f.id), [spaceGenesis!.id], label);
    await host.dispose();
  }

  // An unsubmitted frame on another branch survives the repair of a corrupted one, still queued.
  const offline = await authorToolshedToolCommand({
    replica: TOOL_REPLICA,
    deps: [genesis!.id],
    signer: founder.signer,
    capId: null,
    command: { command: "note_condition", text: "written offline" },
  });
  const branched = new ControlledStorage();
  await branched.inner.save({
    version: 1,
    namespace: "ns",
    profiles: {
      [TOOL_REPLICA]: {
        frames: [genesis!, { ...describe!, body: forged.body }, offline],
        outbox: [describe!.id, offline.id],
        acked: [describe!.id],
      },
    },
  });
  const repaired = new BrowserEcosystemHost({ storage: branched });
  await repaired.configure(HOST_ENDPOINTS, founder, "ns");
  assert.deepEqual(repaired.getFrames(TOOL_REPLICA).map((f) => f.id), [genesis!.id, offline.id]);
  assert.equal(repaired.getPendingCount(TOOL_REPLICA), 1, "the offline frame is still queued");
  const stored = (await branched.inner.load("ns")).profiles[TOOL_REPLICA]!;
  assert.deepEqual(stored.outbox, [offline.id]);
  assert.deepEqual(stored.acked, []);
  await repaired.dispose();

  const storage = new ControlledStorage();
  await storage.inner.save({
    version: 1,
    namespace: "ns",
    profiles: { [TOOL_REPLICA]: { frames: [genesis!, describe!], outbox: [describe!.id], acked: [] } },
  });
  const host = new BrowserEcosystemHost({ storage });
  await host.configure(HOST_ENDPOINTS, founder, "ns");
  assert.deepEqual(host.getFrames(TOOL_REPLICA).map((f) => f.id), [genesis!.id, describe!.id]);
  assert.equal(host.getPendingCount(TOOL_REPLICA), 1);
  assert.equal(storage.saves, 0, "a profile that verifies is not rewritten");
  await host.dispose();
}

async function testCapabilityAndLeaseSelection() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const realmByPubkey = {
    [founder.publicKeyBase64]: founder.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
  };
  const replica = TOOL_REPLICA;
  const frames = await toolFrames(founder);
  const rootId = pickRootDelegationId("Toolshed.Tool", frames, founder.publicKeyBase64, realmByPubkey);
  assert.ok(rootId, "the genesis delegation is the root capability");
  const cap = (who: DemoIdentity, command: string, held: CarrierOpFrame[] = frames) =>
    pickCapabilityForCommand("Toolshed.Tool", held, who.publicKeyBase64, command, realmByPubkey);
  assert.equal(cap(founder, "custody_transfer"), rootId);
  assert.equal(cap(neighbor, "note_condition"), null);

  // An attenuated grant is picked for its audience.
  const grantDel = await authorCarrierDelegation({
    replica,
    audiencePubkey: neighbor.publicKeyBase64,
    parentId: rootId,
    ops: ["describe"],
    roles: [],
    live: false,
    signer: founder.signer,
  });
  frames.push(
    await authorCarrierOp({
      replica,
      deps: frontierIds(frames),
      signer: founder.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "grant"], ["delegation", grantDel]]],
    }),
  );
  assert.equal(cap(neighbor, "describe"), grantDel.id);

  // A delegation-shaped term inside a command body is not authority evidence: the neighbor signs a
  // "custody_transfer" delegation to the founder and buries it in a command. Picking it would have
  // the founder cite a capability that does not exist and quarantine every later transfer.
  const planted = await authorCarrierDelegation({
    replica,
    audiencePubkey: founder.publicKeyBase64,
    parentId: null,
    ops: ["describe", "note_condition", "custody_transfer"],
    roles: ["custody"],
    live: true,
    signer: neighbor.signer,
  });
  frames.push(
    await authorCarrierOp({
      replica,
      deps: frontierIds(frames),
      signer: neighbor.signer,
      kind: "command",
      cap: ["nil"],
      body: ["tuple", [["atom", "describe"], ["list", [["delegation", planted]]]]],
    }),
  );
  assert.equal(cap(founder, "custody_transfer"), rootId);
  assert.equal(
    pickRootDelegationId("Toolshed.Tool", frames, founder.publicKeyBase64, realmByPubkey),
    rootId,
  );

  // Hand the tool to the neighbor, then lease twice: due epoch 4, renewed to 8.
  const borrowReq = await authorToolshedRequest({
    replica,
    deps: frontierIds(frames),
    signer: neighbor.signer,
    requestKind: "borrow",
  });
  frames.push(borrowReq);
  frames.push(
    await authorToolshedToolCommand({
      replica,
      deps: frontierIds(frames),
      signer: founder.signer,
      capId: rootId,
      command: {
        command: "custody_transfer",
        toPubkeyBase64: neighbor.publicKeyBase64,
        requestOpId: borrowReq.id,
        consentSigBase64: await signToolshedCustodyConsent({
          replica,
          requestOpId: borrowReq.id,
          fromPubkeyBase64: founder.publicKeyBase64,
          recipientSigner: neighbor.signer,
        }),
      },
    }),
  );
  const lease = async (expiresEpoch: number) => {
    const frame = await authorToolshedBorrowGrant({
      replica,
      deps: frontierIds(frames),
      parentDelegationId: rootId,
      borrowerPubkeyBase64: neighbor.publicKeyBase64,
      expiresEpoch,
      signer: founder.signer,
    });
    frames.push(frame);
    return frame;
  };
  const firstLease = await lease(4);
  const renewal = await lease(8);
  frames.push(
    await authorToolshedBeacon({ replica, deps: frontierIds(frames), epoch: 5, signer: founder.signer }),
  );

  // The same frames in the order another replica might have received them.
  const reordered = [
    ...frames.filter((f) => f.id === renewal.id),
    ...frames.filter((f) => f.id !== renewal.id && f.id !== firstLease.id),
    ...frames.filter((f) => f.id === firstLease.id),
  ];
  for (const held of [frames, reordered, [...frames].reverse()]) {
    const view = observeToolshedTool(held, realmByPubkey);
    assert.equal(view.custody.available, false);
    assert.equal(view.loan?.dueEpoch, 8, "the renewal is the active lease in every frame order");
    assert.equal(view.loan?.overdue, false);
    assert.equal(cap(neighbor, "note_condition", held), cap(neighbor, "note_condition"));
  }
  assert.ok(cap(neighbor, "note_condition"), "an unexpired lease is still picked");

  // A lease whose every grant has lapsed is not picked.
  const lapsed = [
    ...frames,
    await authorToolshedBeacon({ replica, deps: frontierIds(frames), epoch: 9, signer: founder.signer }),
  ];
  assert.equal(cap(neighbor, "note_condition", lapsed), null);

  // A legacy beacon epoch above 2^53 is kept exactly and still makes the loan overdue.
  const high = [
    ...frames,
    await authorCarrierOp({
      replica,
      deps: frontierIds(frames),
      signer: founder.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "beacon"], ["int", "9007199254740992"]]],
    }),
  ];
  const highView = observeToolshedTool(high, realmByPubkey);
  assert.equal(highView.loan?.dueEpoch, 8);
  assert.equal(highView.loan?.overdue, true, "an exact high epoch is past the due epoch");

  // The due-date check uses that same exact epoch: beacons 5 and 2^53 make due epoch 8 already past,
  // and the next beacon is one past 2^53, not 6.
  assert.equal(highView.currentEpoch, 9007199254740992n);
  assert.throws(() => validLeaseDueEpoch(8, highView.currentEpoch), /already passed/);
  assert.equal(nextBeaconEpoch(highView.currentEpoch), 9007199254740993n);
  assert.equal(inspectReplicaLog("Toolshed.Tool", high, realmByPubkey).currentEpoch, 9007199254740992n);
  const next = await authorToolshedBeacon({
    replica,
    deps: frontierIds(high),
    epoch: nextBeaconEpoch(highView.currentEpoch),
    signer: founder.signer,
  });
  assert.equal(observeToolshedTool([...high, next], realmByPubkey).currentEpoch, 9007199254740993n);
  assert.throws(() => nextBeaconEpoch(2n ** 64n - 1n), /cannot advance/);
}

async function testRevokedParentAndHandoffChecks() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const third = createIdentityFromSeedHex("demo-observer", "44".repeat(32));
  const realmByPubkey = {
    [founder.publicKeyBase64]: founder.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
    [third.publicKeyBase64]: third.realm,
  };
  const replica = TOOL_REPLICA;
  const frames = await toolFrames(founder);
  const rootId = pickRootDelegationId("Toolshed.Tool", frames, founder.publicKeyBase64, realmByPubkey)!;
  const grant = async (issuer: DemoIdentity, audience: DemoIdentity, parentId: string) => {
    const delegation = await authorCarrierDelegation({
      replica,
      audiencePubkey: audience.publicKeyBase64,
      parentId,
      ops: ["note_condition"],
      roles: [],
      live: false,
      signer: issuer.signer,
    });
    frames.push(
      await authorCarrierOp({
        replica,
        deps: frontierIds(frames),
        signer: issuer.signer,
        kind: "authority",
        cap: ["nil"],
        body: ["tuple", [["atom", "grant"], ["delegation", delegation]]],
      }),
    );
    return delegation.id;
  };
  const a = await grant(founder, neighbor, rootId);
  const b = await grant(neighbor, third, a);
  const cap = (held: CarrierOpFrame[]) =>
    pickCapabilityForCommand("Toolshed.Tool", held, third.publicKeyBase64, "note_condition", realmByPubkey);
  assert.equal(cap(frames), b, "the child grant is picked while its parent stands");
  const revoked = [
    ...frames,
    await authorCarrierOp({
      replica,
      deps: frontierIds(frames),
      signer: founder.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "revoke"], ["bin", Buffer.from(a).toString("base64")]]],
    }),
  ];
  assert.equal(cap(revoked), null, "a child of a revoked delegation is not picked");

  // A handoff whose consent is malformed or was signed for another request is judged before it is
  // stored, so its lease is never issued without the transfer.
  const borrowReq = await authorToolshedRequest({
    replica,
    deps: frontierIds(frames),
    signer: neighbor.signer,
    requestKind: "borrow",
  });
  const otherReq = await authorToolshedRequest({
    replica,
    deps: frontierIds(frames),
    signer: third.signer,
    requestKind: "borrow",
  });
  const held = [...frames, borrowReq, otherReq];
  const consentFor = (requestOpId: string) =>
    signToolshedCustodyConsent({
      replica,
      requestOpId,
      fromPubkeyBase64: founder.publicKeyBase64,
      recipientSigner: neighbor.signer,
    });
  const transfer = async (consentSigBase64: string) =>
    authorToolshedToolCommand({
      replica,
      deps: frontierIds(held),
      signer: founder.signer,
      capId: rootId,
      command: {
        command: "custody_transfer",
        toPubkeyBase64: neighbor.publicKeyBase64,
        requestOpId: borrowReq.id,
        consentSigBase64,
      },
    });
  const judged = async (consent: string) => {
    const frame = await transfer(consent);
    return quarantineReasonFor("Toolshed.Tool", [...held, frame], frame.id, realmByPubkey);
  };
  assert.equal(await judged(await consentFor(borrowReq.id)), null);
  assert.notEqual(await judged(await consentFor(otherReq.id)), null, "consent for another request");
  assert.notEqual(await judged(Buffer.alloc(64, 7).toString("base64")), null, "malformed consent");

  // The due epoch is checked before anything is authored; the current epoch itself is still valid.
  assert.equal(validLeaseDueEpoch(5, 5n), 5);
  assert.equal(validLeaseDueEpoch(4, null), 4);
  assert.throws(() => validLeaseDueEpoch(4, 5n), /already passed/);
  assert.throws(() => validLeaseDueEpoch("", 0n), /whole number/);
  assert.throws(() => validLeaseDueEpoch(2.5, 0n), /whole number/);
}

async function testBorrowHandoff() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const realmByPubkey = {
    [founder.publicKeyBase64]: founder.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
  };
  const replica = TOOL_REPLICA;
  const logWithRequest = async (ops: string[]) => {
    const root = await authorCarrierDelegation({
      replica,
      audiencePubkey: founder.publicKeyBase64,
      parentId: null,
      ops,
      roles: ["custody"],
      live: true,
      signer: founder.signer,
    });
    const frames = [
      await authorCarrierOp({
        replica,
        deps: [],
        signer: founder.signer,
        kind: "authority",
        cap: ["nil"],
        body: ["tuple", [["atom", "genesis"], ["delegation", root], ["map", []]]],
      }),
    ];
    const request = await authorToolshedRequest({
      replica,
      deps: frontierIds(frames),
      signer: neighbor.signer,
      requestKind: "borrow",
    });
    frames.push(request);
    const consent = await signToolshedCustodyConsent({
      replica,
      requestOpId: request.id,
      fromPubkeyBase64: founder.publicKeyBase64,
      recipientSigner: neighbor.signer,
    });
    return { frames, request, consent };
  };
  const handoff = (
    held: { frames: CarrierOpFrame[]; request: CarrierOpFrame; consent: string },
    dueEpoch: unknown,
  ) =>
    authorToolshedBorrowHandoff({
      replica,
      frames: held.frames,
      signer: founder.signer,
      publicKeyBase64: founder.publicKeyBase64,
      realmByPubkey,
      requestOpId: held.request.id,
      borrowerPubkeyBase64: neighbor.publicKeyBase64,
      consentSigBase64: held.consent,
      dueEpoch,
    });

  // A full root: both frames are honored and the borrower holds the lease.
  const full = await logWithRequest(["describe", "note_condition", "custody_transfer"]);
  const [transfer, lease] = await handoff(full, 4);
  const after = [...full.frames, transfer, lease];
  assert.equal(quarantineReasonFor("Toolshed.Tool", after, transfer.id, realmByPubkey), null);
  assert.equal(quarantineReasonFor("Toolshed.Tool", after, lease.id, realmByPubkey), null);
  assert.equal(observeToolshedTool(after, realmByPubkey).loan?.dueEpoch, 4);

  // A bounded grant of the same command that lapses before the due epoch is not a usable parent:
  // the handoff keeps the unbounded root delegation instead of aborting.
  const rootId = pickRootDelegationId("Toolshed.Tool", full.frames, founder.publicKeyBase64, realmByPubkey);
  assert.ok(rootId);
  const shortGrant = await authorCarrierDelegation({
    replica,
    audiencePubkey: founder.publicKeyBase64,
    parentId: rootId,
    ops: ["note_condition"],
    roles: [],
    live: false,
    expiresEpoch: 2,
    signer: founder.signer,
  });
  const withShort = {
    ...full,
    frames: [
      ...full.frames,
      await authorCarrierOp({
        replica,
        deps: frontierIds(full.frames),
        signer: founder.signer,
        kind: "authority",
        cap: ["nil"],
        body: ["tuple", [["atom", "grant"], ["delegation", shortGrant]]],
      }),
    ],
  };
  const [, shortLease] = await handoff(withShort, 4);
  assert.equal(
    quarantineReasonFor("Toolshed.Tool", [...withShort.frames, shortLease], shortLease.id, realmByPubkey),
    null,
  );

  // A root without note_condition can transfer custody but holds nothing to hang the lease from, so
  // the handoff is refused before anything is stored.
  const narrow = await logWithRequest(["describe", "custody_transfer"]);
  await assert.rejects(handoff(narrow, 4), /No capability carrying note_condition/);

  // A consent for another request refuses the handoff itself.
  await assert.rejects(handoff({ ...full, consent: narrow.consent }, 4), /handoff would be quarantined/);

  // A log whose only beacon is above 2^53 makes due epoch 4 already past.
  const high = [
    ...full.frames,
    await authorCarrierOp({
      replica,
      deps: frontierIds(full.frames),
      signer: founder.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "beacon"], ["int", "9007199254740992"]]],
    }),
  ];
  assert.equal(observeToolshedTool(high, realmByPubkey).currentEpoch, 9007199254740992n);
  await assert.rejects(handoff({ ...full, frames: high }, 4), /already passed/);
}

/** A tool log whose custody role the root handed to the steward, and a neighbor's borrow request. */
async function transferredCustodyLog() {
  const root = createIdentityFromSeedHex("demo-root", FOUNDER_SEED);
  const steward = createIdentityFromSeedHex("demo-steward", STEWARD_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const realmByPubkey = {
    [root.publicKeyBase64]: root.realm,
    [steward.publicKeyBase64]: steward.realm,
    [neighbor.publicKeyBase64]: neighbor.realm,
  };
  const replica = TOOL_REPLICA;
  const ops = ["describe", "note_condition", "custody_transfer"];
  const genesisDel = await authorCarrierDelegation({
    replica,
    audiencePubkey: root.publicKeyBase64,
    parentId: null,
    ops,
    roles: ["custody"],
    live: true,
    signer: root.signer,
  });
  const frames: CarrierOpFrame[] = [
    await authorCarrierOp({
      replica,
      deps: [],
      signer: root.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "genesis"], ["delegation", genesisDel], ["map", []]]],
    }),
  ];
  const handed = await authorCarrierDelegation({
    replica,
    audiencePubkey: steward.publicKeyBase64,
    parentId: genesisDel.id,
    ops,
    roles: ["custody"],
    live: false,
    signer: root.signer,
  });
  frames.push(
    await authorCarrierOp({
      replica,
      deps: frontierIds(frames),
      signer: root.signer,
      kind: "authority",
      cap: ["nil"],
      body: ["tuple", [["atom", "transfer"], ["atom", "custody"], ["delegation", handed], ["int", 0]]],
    }),
  );
  const request = await authorToolshedRequest({
    replica,
    deps: frontierIds(frames),
    signer: neighbor.signer,
    requestKind: "borrow",
  });
  frames.push(request);
  return { root, steward, neighbor, realmByPubkey, frames, request, handed, replica };
}

async function testTransferredCustodyHandoff() {
  const { steward, neighbor, realmByPubkey, frames, request, handed, replica } =
    await transferredCustodyLog();
  assert.equal(
    pickCapabilityForCommand("Toolshed.Tool", frames, steward.publicKeyBase64, "note_condition", realmByPubkey),
    handed.id,
    "the steward's own delegation carries note_condition",
  );
  assert.equal(
    pickRootDelegationId("Toolshed.Tool", frames, steward.publicKeyBase64, realmByPubkey),
    null,
    "the steward holds no parent-less root delegation",
  );
  const [transfer, lease] = await authorToolshedBorrowHandoff({
    replica,
    frames,
    signer: steward.signer,
    publicKeyBase64: steward.publicKeyBase64,
    realmByPubkey,
    requestOpId: request.id,
    borrowerPubkeyBase64: neighbor.publicKeyBase64,
    consentSigBase64: await signToolshedCustodyConsent({
      replica,
      requestOpId: request.id,
      fromPubkeyBase64: steward.publicKeyBase64,
      recipientSigner: neighbor.signer,
    }),
    dueEpoch: 4,
  });
  const after = [...frames, transfer, lease];
  assert.equal(quarantineReasonFor("Toolshed.Tool", after, transfer.id, realmByPubkey), null);
  assert.equal(quarantineReasonFor("Toolshed.Tool", after, lease.id, realmByPubkey), null);
  const view = observeToolshedTool(after, realmByPubkey);
  assert.equal(view.loan?.dueEpoch, 4);
  assert.equal(view.loan?.borrowerPubkey, neighbor.publicKeyBase64);
}

async function testBeaconOfferedOnlyToRoot() {
  const { root, steward, neighbor, realmByPubkey, frames } = await transferredCustodyLog();
  assert.equal(isReplicaRoot("Toolshed.Tool", frames, root.publicKeyBase64, realmByPubkey), true);
  assert.equal(isReplicaRoot("Toolshed.Tool", frames, steward.publicKeyBase64, realmByPubkey), false);
  assert.equal(isReplicaRoot("Toolshed.Tool", frames, neighbor.publicKeyBase64, realmByPubkey), false);
}

// As in Toolshed.ReadModel, the home holder is the holder of the custody role and nothing else.
async function testHomeHolderNeedsTheCustodyRole() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const replica = "replica:tool:unit-home-holder";
  const frames: CarrierOpFrame[] = [];
  const append = async (by: DemoIdentity, ...body: CarrierTerm[]) => {
    frames.push(await authorCarrierOp({ replica, deps: frontierIds(frames), signer: by.signer, kind: "authority",
      cap: ["nil"], body: ["tuple", body] }));
  };
  const delegate = (by: DemoIdentity, parentId: string | null, roles: string[]) => authorCarrierDelegation({
    replica, signer: by.signer, audiencePubkey: neighbor.publicKeyBase64, parentId, ops: [], roles });

  const root = await authorCarrierDelegation({ replica, signer: founder.signer, audiencePubkey: founder.publicKeyBase64,
    parentId: null, ops: ["describe"], roles: [] });
  await append(founder, ["atom", "genesis"], ["delegation", root], ["map", []]);
  const claim = await delegate(neighbor, null, ["custody"]);
  await append(neighbor, ["atom", "succeed"], ["atom", "ghost"], ["delegation", claim], ["int", 0]);
  await append(neighbor, ["atom", "transfer"], ["atom", "ghost"],
    ["delegation", await delegate(neighbor, claim.id, ["custody"])], ["int", 0]);

  const view = observeToolshedTool(frames, {});
  assert.equal(view.quarantinedCount, 0);
  assert.equal(view.custody.homeHolder, null);
  assert.equal(view.custody.homeHolderPubkey, null);
}

/** Request ids are compared as bytes, as BEAM does: a byte-order mark or invalid UTF-8 is not dropped or replaced. */
function testConsentRequestIdBytes() {
  const vector = JSON.parse(readFileSync(new URL(
    "../../lattice-client/test/vectors/toolshed_consent_request_id_bytes.json", import.meta.url), "utf8"));
  const ops = framesToOps("Toolshed.Tool", vector.oracleCarrierOps, vector.realmByPubkey);
  const actual = materialize(toolshedToolSchema, ops);
  const expected = vector.expectAtFullFrontier;
  assert.deepEqual([...actual.quarantineReasons].sort(), [...expected.authorityQuarantine].sort());
  assert.equal(actual.state.holder, expected.state.holder);
}

/** Only a missing `?role=` means the default; a name that is not served is refused, never opened as the steward. */
function testDemoRoleFromQuery() {
  assert.equal(demoRoleFromQuery(""), "steward");
  for (const role of ["steward", "neighbor", "observer"]) assert.equal(demoRoleFromQuery(`?role=${role}`), role);
  for (const role of ["founder", "root", ""]) {
    assert.throws(() => demoRoleFromQuery(`?role=${role}`), new RegExp(`^Error: No demo identity is named "${role}"`));
  }
}

/** A log its root has ended takes no new frames; what it holds and what it pulls are unchanged. */
async function testEndedLogIsReadOnly() {
  const founder = createIdentityFromSeedHex("demo-founder", FOUNDER_SEED);
  const neighbor = createIdentityFromSeedHex("demo-neighbor", NEIGHBOR_SEED);
  const space = "replica:treehouse:ended-space";
  const thread = "replica:treehouse:ended-thread";
  const endpoints: DemoEndpoint[] = [[space, "Treehouse.Space"] as const, [thread, "Treehouse.Thread"] as const].map(
    ([replica, product]) => ({ ...HOST_ENDPOINTS[0]!, name: replica, replica, product }),
  );
  let threadCap = "";
  const genesisOf = async (replica: string) => {
    const delegation = await authorCarrierDelegation({ replica, audiencePubkey: founder.publicKeyBase64,
      parentId: null, ops: ["post"], roles: [], live: true, signer: founder.signer });
    if (replica === thread) threadCap = delegation.id;
    return authorCarrierOp({ replica, deps: [], signer: founder.signer, kind: "authority", cap: ["nil"],
      body: ["tuple", [["atom", "genesis"], ["delegation", delegation], ["map", []]]] });
  };
  const post = (replica: string, deps: string[], text: string) =>
    authorTreehouseCommand({ product: "Treehouse.Thread", replica, deps, signer: founder.signer, capId: replica === thread ? threadCap : null,
      command: { command: "post", text } });
  const tombstone = (replica: string, deps: string[], by: DemoIdentity) =>
    authorCarrierOp({ replica, deps, signer: by.signer, kind: "tombstone", cap: ["nil"],
      body: ["tuple", [["atom", "tombstone"], ["bin", Buffer.from(replica).toString("base64")]]] });
  const spaceGenesis = await genesisOf(space);
  const threadGenesis = await genesisOf(thread);
  const first = await post(thread, [threadGenesis.id], "before");
  const open = async () => {
    const storage = new ControlledStorage();
    const host = new BrowserEcosystemHost({ storage });
    await host.configure(endpoints, founder, "ns");
    await host.mergeSync(space, [spaceGenesis], []);
    await host.mergeSync(thread, [threadGenesis, first], []);
    return { storage, host };
  };
  const texts = (host: BrowserEcosystemHost) =>
    observeTreehouse("Treehouse.Thread", framesToOps("Treehouse.Thread", host.getFrames(thread), {})).posts.map((p) => p.text);

  // An ended Thread: nothing new is held or queued in it, and the Space stays writable.
  {
    const { storage, host } = await open();
    const end = await tombstone(thread, [first.id], founder);
    await host.mergeSync(thread, [end], []);
    assert.equal(logEnded("Treehouse.Thread", thread, host.getFrames(thread)), true);
    const held = await storedIds(storage, "ns", thread);
    const after = await post(thread, [end.id], "after");
    await assert.rejects(host.appendLocalFrames(thread, [after]), /log_ended/);
    assert.deepEqual(await storedIds(storage, "ns", thread), held);
    assert.deepEqual(host.getFrames(thread).map((f) => f.id), held);
    assert.equal(host.getPendingCount(thread), 0);
    await host.appendLocalFrames(space, [await post(space, [spaceGenesis.id], "space")]);
    assert.equal(host.getPendingCount(space), 1);
    // Pulled frames still merge and the held history stays readable.
    assert.deepEqual(texts(host), ["before"]);
    await host.mergeSync(thread, [await post(thread, [end.id], "pulled later")], []);
    assert.deepEqual(texts(host), ["before", "pulled later"]);
    await host.dispose();
  }

  // An ended Space leaves the Thread writable.
  {
    const { host } = await open();
    const end = await tombstone(space, [spaceGenesis.id], founder);
    await host.mergeSync(space, [end], []);
    await assert.rejects(host.appendLocalFrames(space, [await post(space, [end.id], "no")]), /log_ended/);
    assert.equal(host.getPendingCount(space), 0);
    await host.appendLocalFrames(thread, [await post(thread, [first.id], "still")]);
    assert.equal(host.getPendingCount(thread), 1);
    await host.dispose();
  }

  // A tombstone by someone other than the root ends nothing.
  {
    const { host } = await open();
    const forged = await tombstone(thread, [first.id], neighbor);
    await host.mergeSync(thread, [forged], []);
    assert.equal(logEnded("Treehouse.Thread", thread, host.getFrames(thread)), false);
    await host.appendLocalFrames(thread, [await post(thread, [forged.id], "still")]);
    assert.equal(host.getPendingCount(thread), 1);
    await host.dispose();
  }
}

testDemoRoleFromQuery();
await testCustodyAndStorage();
await testToolshedDualSignedCustodyAndOverdue();
await testShedAndTownshipQuarantine();
await testHostProfileSwitch();
await testHostSwitchFences();
await testHostDisposeFences();
await testHostDurability();
await testStoredFramesAreVerified();
await testEndedLogIsReadOnly();
await testCapabilityAndLeaseSelection();
await testRevokedParentAndHandoffChecks();
await testBorrowHandoff();
await testTransferredCustodyHandoff();
await testBeaconOfferedOnlyToRoot();
await testHomeHolderNeedsTheCustodyRole();
testConsentRequestIdBytes();
console.log("PASS: custody_and_products unit checks green.");
