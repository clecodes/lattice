import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  carrierTranscriptBytes,
  carrierOpsToSemanticOps,
  localOpLogText,
  type CarrierChallenge,
  type CarrierOpFrame,
  type CarrierPushReport,
  type CarrierRelayClient,
  type CarrierStateReport,
  type CarrierSyncClient,
  type ConnectCarrierWebSocketOptions,
  type TauriInvoke,
} from "@treetopdevs/lattice-client";
import {
  TOWNSHIP_CARRIER_OUTBOX_KEY,
  TOWNSHIP_DELEGATION_FRAMES_KEY,
  TOWNSHIP_LOCAL_OP_LOG_KEY,
  TOWNSHIP_NATIVE_KEY_ID,
  TOWNSHIP_STORAGE_NAMESPACE,
} from "../src/native_workflow";
import {
  syncTownshipOutbox,
  TOWNSHIP_REALM_BY_PUBKEY,
  TOWNSHIP_REPLICA,
} from "../src/township_sync";
import { submitTownshipDelegation, submitTownshipPost } from "../src/township_actions";
import { townshipCarrierPeerFromEnv } from "../src/township_carrier_peer";
import { assertTownshipKvStoresNoSecrets } from "../src/storage_contract";

interface TownshipCarrierVector {
  replica: string;
  realmByPubkey: Record<string, string>;
  client: { realm: string; sessionSeed: string; sessionPubkey: string };
  peer: { realm: string; sessionSeed: string; sessionPubkey: string };
  clientDivergedCarrierOps: CarrierOpFrame[];
  oracleCarrierOps: CarrierOpFrame[];
  peerDivergedCarrierOps: CarrierOpFrame[];
  expectAfterSync: { opIds: string[] };
  authorityRevocation: {
    delegationId: string;
    revokedCommandOp: CarrierOpFrame;
    revokeOp: CarrierOpFrame;
  };
  authorityBadRevocation: {
    revokeOp: CarrierOpFrame;
  };
}

interface ForeignReplicaVector {
  capabilityCase: { foreignCarrierOp: CarrierOpFrame };
}

interface NativeIdentity {
  publicKey: Uint8Array;
  publicKeyBase64: string;
  privateSeedBase64: string;
  privateSeedHex: string;
  sign(bytes: Uint8Array): Uint8Array;
}

class RecordingCarrierClient implements CarrierSyncClient {
  readonly pushedFrames: string[] = [];
  pullHave: string[] = [];

  constructor(private readonly peerFrames: CarrierOpFrame[]) {}

  async advertise(): Promise<string[]> {
    return this.peerFrames.map((frame) => frame.id);
  }

  async pull(have: string[]): Promise<unknown[]> {
    this.pullHave = [...have];
    const haveSet = new Set(have);
    return this.peerFrames.filter((frame) => !haveSet.has(frame.id));
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    this.pushedFrames.push(...ops.map((op) => (op as CarrierOpFrame).id));
    return {
      accepted: [...this.pushedFrames],
      quarantined: [],
      rejected: [],
      pending: [],
    };
  }
}

class InterposingCarrierClient implements CarrierSyncClient {
  private interposed = false;

  constructor(private readonly interpose: () => Promise<void>) {}

  async advertise(): Promise<string[]> {
    if (!this.interposed) {
      this.interposed = true;
      await this.interpose();
    }
    return [];
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    return {
      accepted: (ops as CarrierOpFrame[]).map((frame) => frame.id),
      quarantined: [],
      rejected: [],
      pending: [],
    };
  }
}

class PartialAckCarrierClient implements CarrierSyncClient {
  async advertise(): Promise<string[]> {
    return [];
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    const frames = ops as CarrierOpFrame[];
    return {
      accepted: frames.slice(0, 1).map((frame) => frame.id),
      quarantined: frames.slice(1, 2).map((frame) => [frame.id, "authority"] as [string, string]),
      rejected: frames.slice(2, 3).map((frame) => [frame.id, "invalid"] as [string, string]),
      pending: frames.slice(3, 4).map((frame) => frame.id),
    };
  }
}

class RetryingRelayCarrierClient implements CarrierSyncClient, CarrierRelayClient {
  readonly knownIds = new Set<string>();
  readonly relayedIds: string[] = [];
  pushCalls = 0;

  constructor(private failOnceId: string | null) {}

  async advertise(): Promise<string[]> {
    return [...this.knownIds];
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(): Promise<CarrierPushReport> {
    this.pushCalls++;
    throw new Error("generic push fallback called");
  }

  async relay(op: CarrierOpFrame): Promise<CarrierPushReport> {
    this.relayedIds.push(op.id);
    if (this.failOnceId === op.id) {
      this.failOnceId = null;
      throw new Error("relay response lost");
    }

    this.knownIds.add(op.id);
    return {
      accepted: [op.id],
      quarantined: [],
      rejected: [],
      pending: [],
    };
  }
}

class MixedRelayCarrierClient implements CarrierSyncClient, CarrierRelayClient {
  readonly relayedIds: string[] = [];
  pushCalls = 0;

  constructor(private readonly reports: ReadonlyMap<string, CarrierPushReport>) {}

  async advertise(): Promise<string[]> {
    return [];
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(): Promise<CarrierPushReport> {
    this.pushCalls++;
    throw new Error("generic push fallback called");
  }

  async relay(op: CarrierOpFrame): Promise<CarrierPushReport> {
    this.relayedIds.push(op.id);
    return this.reports.get(op.id) ?? {
      accepted: [],
      quarantined: [],
      rejected: [],
      pending: [],
    };
  }
}

class MixedAckCarrierClient implements CarrierSyncClient {
  constructor(private readonly peerKnownIds: string[]) {}

  async advertise(): Promise<string[]> {
    return this.peerKnownIds;
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    const frames = ops as CarrierOpFrame[];
    return {
      accepted: frames.slice(0, 1).map((frame) => frame.id),
      quarantined: frames.slice(1, 2).map((frame) => [frame.id, "authority"] as [string, string]),
      rejected: frames.slice(2, 3).map((frame) => [frame.id, "invalid"] as [string, string]),
      pending: frames.slice(3, 4).map((frame) => frame.id),
    };
  }
}

class IdKeyedAckCarrierClient implements CarrierSyncClient {
  constructor(
    private readonly peerKnownIds: string[],
    private readonly acceptedIds: string[],
  ) {}

  async advertise(): Promise<string[]> {
    return this.peerKnownIds;
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    const submittedIds = new Set((ops as CarrierOpFrame[]).map((frame) => frame.id));
    return {
      accepted: this.acceptedIds.filter((id) => submittedIds.has(id)),
      quarantined: [],
      rejected: [],
      pending: [],
    };
  }
}

class ForgedAcceptedCarrierClient implements CarrierSyncClient {
  constructor(
    private readonly peerKnownIds: string[],
    private readonly forgedAcceptedIds: string[],
  ) {}

  async advertise(): Promise<string[]> {
    return this.peerKnownIds;
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(): Promise<CarrierPushReport> {
    return {
      accepted: this.forgedAcceptedIds,
      quarantined: [],
      rejected: [],
      pending: [],
    };
  }
}

class GrantAuthorityQuarantineClient implements CarrierSyncClient {
  async advertise(): Promise<string[]> {
    return [];
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    const grantFrame = (ops as CarrierOpFrame[]).find((frame) => frameCommandName(frame) === "grant");
    assert.ok(grantFrame, "sync should push a grant frame");
    return {
      accepted: [],
      quarantined: [[grantFrame.id, "authority"]],
      rejected: [],
      pending: [],
    };
  }
}

class RevocationAuthorityQuarantineClient implements CarrierSyncClient {
  async advertise(): Promise<string[]> {
    return [];
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    const revokeFrame = (ops as CarrierOpFrame[]).find((frame) => frameCommandName(frame) === "revoke");
    assert.ok(revokeFrame, "sync should push a revoke frame");
    return {
      accepted: [],
      quarantined: [[revokeFrame.id, "authority"]],
      rejected: [],
      pending: [],
    };
  }
}

class StateReportCarrierClient implements CarrierSyncClient {
  constructor(
    private readonly authorityQuarantine: [string, string][],
    private readonly reportOpIds: string[] = vector.authorityRevocation.opIds,
  ) {}

  async advertise(): Promise<string[]> {
    return [];
  }

  async pull(): Promise<unknown[]> {
    return [];
  }

  async push(ops: unknown[]): Promise<CarrierPushReport> {
    return {
      accepted: (ops as CarrierOpFrame[]).map((frame) => frame.id),
      quarantined: [],
      rejected: [],
      pending: [],
    };
  }

  async stateReport(): Promise<CarrierStateReport> {
    return {
      state_b64: vector.authorityRevocation.stateB64,
      op_ids: this.reportOpIds,
      frontier: [],
      structural_quarantine: [],
      authority_quarantine: this.authorityQuarantine,
      log_size: this.reportOpIds.length,
    };
  }
}

class ThrowingStateReportCarrierClient extends StateReportCarrierClient {
  async stateReport(): Promise<never> {
    throw new Error("state report unavailable");
  }
}

type WebSocketConstructor = NonNullable<ConnectCarrierWebSocketOptions["webSocket"]>;
const syncServerNonce = Buffer.alloc(32, 11).toString("base64url");

class ScriptedCarrierWebSocket {
  static openedUrl = "";
  static closedCount = 0;
  static pushedFrameIds: string[] = [];

  private readonly listeners = new Map<string, ((event?: { data: string }) => void)[]>();

  constructor(url: string) {
    ScriptedCarrierWebSocket.openedUrl = url;
    queueMicrotask(() => {
      this.emit("open");
      this.emit("message", {
        data: JSON.stringify({
          type: "carrier_nonce",
          nonce: syncServerNonce,
          wire_version: 1,
          session_version: 2,
        }),
      });
    });
  }

  static reset(): void {
    ScriptedCarrierWebSocket.openedUrl = "";
    ScriptedCarrierWebSocket.closedCount = 0;
    ScriptedCarrierWebSocket.pushedFrameIds = [];
  }

  send(data: string): void {
    const envelope = JSON.parse(data) as Record<string, unknown>;
    let response: unknown;

    switch (envelope.type) {
      case "carrier_challenge": {
        assert.equal(envelope.local_realm, vector.client.realm);
        assert.equal(envelope.replica, vector.replica);
        assert.equal(envelope.server_nonce, syncServerNonce);
        assert.equal(envelope.wire_version, 1);
        assert.equal(envelope.session_version, 2);
        assert.equal(envelope.pubkey, sessionIdentity.publicKeyBase64);
        response = {
          type: "carrier_hello",
          realm: vector.peer.realm,
          pubkey: peerIdentity.publicKeyBase64,
          signature: bytesBase64(
            peerIdentity.sign(carrierTranscriptBytes(envelope as unknown as CarrierChallenge, vector.peer.realm, peerIdentity.publicKey)),
          ),
        };
        break;
      }
      case "frontier":
        response = { type: "frontier_result", ids: vector.peerDivergedCarrierOps.map((frame) => frame.id) };
        break;
      case "pull": {
        const have = new Set(envelope.have as string[]);
        response = {
          type: "ops",
          ops: vector.peerDivergedCarrierOps.filter((frame) => !have.has(frame.id)),
        };
        break;
      }
      case "push": {
        const ops = envelope.ops as CarrierOpFrame[];
        ScriptedCarrierWebSocket.pushedFrameIds.push(...ops.map((frame) => frame.id));
        response = {
          type: "push_result",
          accepted: ScriptedCarrierWebSocket.pushedFrameIds,
          quarantined: [],
          rejected: [],
          pending: [],
        };
        break;
      }
      case "state":
        response = {
          type: "state_result",
          state_b64: vector.expectAfterSync.stateB64,
          op_ids: vector.expectAfterSync.opIds,
          frontier: [],
          structural_quarantine: [],
          authority_quarantine: [],
          log_size: vector.expectAfterSync.opIds.length,
        };
        break;
      default:
        throw new Error(`unexpected carrier envelope ${String(envelope.type)}`);
    }

    queueMicrotask(() => this.emit("message", { data: JSON.stringify(response) }));
  }

  close(): void {
    ScriptedCarrierWebSocket.closedCount++;
    this.emit("close");
  }

  addEventListener(type: "open" | "message" | "error" | "close", listener: (event?: { data: string }) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  private emit(type: string, event?: { data: string }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

console.log("\n▸ Township Vue carrier sync action");

const here = dirname(fileURLToPath(import.meta.url));
const vector = JSON.parse(
  readFileSync(join(here, "..", "..", "lattice-client", "test", "vectors", "township_carrier_w1.json"), "utf8"),
) as TownshipCarrierVector;
const foreignReplicaVector = JSON.parse(
  readFileSync(
    join(
      here,
      "..",
      "..",
      "lattice-client",
      "test",
      "vectors",
      "township_foreign_replica_injection.json",
    ),
    "utf8",
  ),
) as ForeignReplicaVector;
const grantFixture = vector.clientDivergedCarrierOps.find((frame) => frameCommandName(frame) === "grant");
if (!grantFixture) throw new Error("missing resident grant fixture");

assert.equal(TOWNSHIP_REPLICA, vector.replica);
assert.deepEqual(TOWNSHIP_REALM_BY_PUBKEY, vector.realmByPubkey);

const sessionIdentity = seededEd25519Identity(vector.client.sessionSeed);
const peerIdentity = seededEd25519Identity(vector.peer.sessionSeed);
const residentIdentity = seededEd25519Identity(`${vector.client.sessionSeed}:${vector.client.realm}`);
const clerkIdentity = seededEd25519Identity(`${vector.client.sessionSeed}:clerk`);
assert.equal(sessionIdentity.publicKeyBase64, vector.client.sessionPubkey);
assert.equal(peerIdentity.publicKeyBase64, vector.peer.sessionPubkey);

const localOps = carrierOpsToSemanticOps(vector.clientDivergedCarrierOps, vector.realmByPubkey);
const values = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), localOpLogText(localOps)],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify(vector.clientDivergedCarrierOps)],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const calls: string[] = [];
const carrier = new RecordingCarrierClient(vector.peerDivergedCarrierOps);

const synced = await syncTownshipOutbox({
  invoke: nativeInvoke(values, vector.client.sessionPubkey, calls),
  client: carrier,
  expectedReplica: vector.replica,
});

assert.equal(synced.ok, true);
if (!synced.ok) throw new Error(synced.message);
assert.equal(synced.localOpCount, vector.expectAfterSync.opIds.length);
assert.equal(synced.pulledFrameCount, 5);
assert.equal(synced.pulledOpCount, 5);
assert.equal(synced.pushedFrameCount, 2);
assert.deepEqual(
  synced.pushedFrameIds,
  vector.clientDivergedCarrierOps
    .filter((frame) => ["set_summary", "post"].includes(frameCommandName(frame) ?? ""))
    .map((frame) => frame.id),
);
assert.equal(synced.acceptedCount, 2);
assert.equal(synced.quarantinedCount, 0);
assert.equal(synced.rejectedCount, 0);
assert.equal(synced.pendingCount, 0);
assert.deepEqual(carrier.pullHave.sort(), vector.clientDivergedCarrierOps.map((frame) => frame.id).sort());
assert.deepEqual(carrier.pushedFrames, synced.pushedFrameIds);
assert.deepEqual(
  JSON.parse(values.get(storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY)) ?? "[]").map((op: { id: string }) => op.id).sort(),
  vector.expectAfterSync.opIds,
);

const foreignReplicaValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), "[]"],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), "[]"],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const foreignReplicaBefore = structuredClone(
  Object.fromEntries(foreignReplicaValues),
);
const foreignReplicaSync = await syncTownshipOutbox({
  invoke: nativeInvoke(
    foreignReplicaValues,
    vector.client.sessionPubkey,
    [],
  ),
  client: new RecordingCarrierClient([
    foreignReplicaVector.capabilityCase.foreignCarrierOp,
  ]),
  expectedReplica: vector.replica,
});
assert.equal(foreignReplicaSync.ok, false);
if (foreignReplicaSync.ok) {
  throw new Error("foreign-replica Township sync unexpectedly succeeded");
}
assert.equal(foreignReplicaSync.reason, "sync_failed");
assert.match(foreignReplicaSync.message, /carrier served foreign replica/);
assert.deepEqual(
  Object.fromEntries(foreignReplicaValues),
  foreignReplicaBefore,
);

const missingAnchorValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), "[]"],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), "[]"],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const missingAnchorSync = await syncTownshipOutbox({
  invoke: nativeInvoke(
    missingAnchorValues,
    vector.client.sessionPubkey,
    [],
  ),
  client: new RecordingCarrierClient([]),
});
assert.equal(missingAnchorSync.ok, false);
if (missingAnchorSync.ok) {
  throw new Error("anchor-less direct carrier sync unexpectedly succeeded");
}
assert.equal(missingAnchorSync.reason, "sync_failed");
assert.equal(
  missingAnchorSync.message,
  "Expected replica is required for a direct carrier client.",
);
assert.deepEqual(
  Object.fromEntries(missingAnchorValues),
  {
    [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY)]: "[]",
    [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY)]: "[]",
    [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY)]: "[]",
  },
);
assert.deepEqual(JSON.parse(values.get(storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY)) ?? "[]"), []);
assert.deepEqual(
  frameIds(JSON.parse(values.get(storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY)) ?? "[]")),
  vector.expectAfterSync.opIds,
);
assert.doesNotThrow(() => assertTownshipKvStoresNoSecrets(values, secretNeedles(sessionIdentity, peerIdentity)));
assert.equal(commandCount(calls, "lattice_ensure_carrier_key"), 1);
assert.equal(commandCount(calls, "lattice_kv_get"), 6);
assert.equal(commandCount(calls, "lattice_kv_set"), 3);

const peerValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), localOpLogText(localOps)],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify(vector.clientDivergedCarrierOps)],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const peerCalls: string[] = [];
ScriptedCarrierWebSocket.reset();
const peerSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(peerValues, sessionIdentity, peerCalls, "session"),
  peer: townshipCarrierPeerFromEnv({
    VITE_TOWNSHIP_CARRIER_URL: "ws://127.0.0.1:4111/carrier",
    VITE_TOWNSHIP_LOCAL_REALM: vector.client.realm,
    VITE_TOWNSHIP_PEER_REALM: vector.peer.realm,
    VITE_TOWNSHIP_PEER_PUBKEY: vector.peer.sessionPubkey,
    VITE_TOWNSHIP_CARRIER_KEY_ID: "session",
  }) ?? undefined,
  webSocket: ScriptedCarrierWebSocket as WebSocketConstructor,
});

assert.equal(peerSynced.ok, true);
if (!peerSynced.ok) throw new Error(peerSynced.message);
assert.equal(peerSynced.localOpCount, vector.expectAfterSync.opIds.length);
assert.equal(peerSynced.pulledOpCount, 5);
assert.equal(peerSynced.pushedFrameCount, 2);
assert.equal(ScriptedCarrierWebSocket.openedUrl, "ws://127.0.0.1:4111/carrier");
assert.equal(ScriptedCarrierWebSocket.closedCount, 1);
assert.deepEqual(ScriptedCarrierWebSocket.pushedFrameIds, peerSynced.pushedFrameIds);
assert.deepEqual(
  JSON.parse(peerValues.get(storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY)) ?? "[]").map((op: { id: string }) => op.id).sort(),
  vector.expectAfterSync.opIds,
);
assert.deepEqual(JSON.parse(peerValues.get(storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY)) ?? "[]"), []);
assert.deepEqual(
  frameIds(JSON.parse(peerValues.get(storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY)) ?? "[]")),
  vector.expectAfterSync.opIds,
);
assert.equal(commandCount(peerCalls, "lattice_ensure_carrier_key"), 1);
assert.equal(commandCount(peerCalls, "lattice_sign_carrier"), 1);
assert.equal(commandCount(peerCalls, "lattice_kv_get"), 6);
assert.equal(commandCount(peerCalls, "lattice_kv_set"), 3);

const coldStartValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), "[]"],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), "[]"],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const coldStartCalls: string[] = [];
const coldStartCarrier = new RecordingCarrierClient(vector.peerDivergedCarrierOps);
const coldStartSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(coldStartValues, vector.client.sessionPubkey, coldStartCalls),
  client: coldStartCarrier,
  expectedReplica: vector.replica,
});
assert.equal(coldStartSynced.ok, true);
if (!coldStartSynced.ok) throw new Error(coldStartSynced.message);
assert.equal(coldStartSynced.pulledFrameCount, vector.peerDivergedCarrierOps.length);
assert.equal(coldStartSynced.pushedFrameCount, 0);
assert.equal(coldStartSynced.localOpCount, vector.peerDivergedCarrierOps.length);
assert.equal(coldStartSynced.carrierFrameCount, 0);
assert.equal(coldStartSynced.delegationFrameCount, vector.peerDivergedCarrierOps.length);
assert.deepEqual(coldStartCarrier.pullHave, []);
assert.deepEqual(storedLocalOpIds(coldStartValues), vector.peerDivergedCarrierOps.map((frame) => frame.id).sort());
assert.deepEqual(storedOutboxIds(coldStartValues), []);
assert.deepEqual(storedDelegationFrameIds(coldStartValues), vector.peerDivergedCarrierOps.map((frame) => frame.id).sort());
assert.equal(commandCount(coldStartCalls, "lattice_ensure_carrier_key"), 1);
assert.equal(commandCount(coldStartCalls, "lattice_sign_carrier"), 0);
assert.equal(commandCount(coldStartCalls, "lattice_kv_get"), 6);
assert.equal(commandCount(coldStartCalls, "lattice_kv_set"), 3);
assert.doesNotThrow(() => assertTownshipKvStoresNoSecrets(coldStartValues, secretNeedles(sessionIdentity, peerIdentity)));

const interleavedPostFixture = vector.clientDivergedCarrierOps.find(
  (frame) => frame.author === residentIdentity.publicKeyBase64 && frameCommandName(frame) === "post",
);
if (!interleavedPostFixture) throw new Error("missing interleaved resident post fixture");
const framesBeforeInterleavedPost = vector.clientDivergedCarrierOps.filter(
  (frame) => frame.id !== interleavedPostFixture.id,
);
const interleavedValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps(framesBeforeInterleavedPost, vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), "[]"],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify(framesBeforeInterleavedPost)],
]);
const interleavedInvoke = nativeInvoke(interleavedValues, residentIdentity, []);
let interleavedSubmission: Awaited<ReturnType<typeof submitTownshipPost>> | undefined;
const interleavedSync = await syncTownshipOutbox({
  invoke: interleavedInvoke,
  expectedReplica: vector.replica,
  client: new InterposingCarrierClient(async () => {
    interleavedSubmission = await submitTownshipPost({
      invoke: interleavedInvoke,
      text: "resident: posted while sync was in flight",
    });
  }),
});
assert.equal(interleavedSubmission?.ok, true);
if (!interleavedSubmission?.ok) throw new Error("interleaved post was not persisted");
assert.equal(interleavedSync.ok, true);
if (!interleavedSync.ok) throw new Error(interleavedSync.message);
assert.deepEqual(
  storedLocalOpIds(interleavedValues),
  [...framesBeforeInterleavedPost.map((frame) => frame.id), interleavedSubmission.opId].sort(),
);
assert.deepEqual(storedOutboxIds(interleavedValues), [interleavedSubmission.frameId]);

const interleavedGenesisFixture = vector.clientDivergedCarrierOps.at(0);
if (!interleavedGenesisFixture) throw new Error("missing interleaved delegation genesis fixture");
const interleavedDelegationValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([interleavedGenesisFixture], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), "[]"],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify([interleavedGenesisFixture])],
]);
const interleavedDelegationInvoke = nativeInvoke(interleavedDelegationValues, clerkIdentity, []);
let interleavedDelegation: Awaited<ReturnType<typeof submitTownshipDelegation>> | undefined;
const interleavedDelegationSync = await syncTownshipOutbox({
  invoke: interleavedDelegationInvoke,
  expectedReplica: vector.replica,
  client: new InterposingCarrierClient(async () => {
    interleavedDelegation = await submitTownshipDelegation({
      invoke: interleavedDelegationInvoke,
      audiencePubkey: residentIdentity.publicKeyBase64,
    });
  }),
});
assert.equal(interleavedDelegation?.ok, true);
if (!interleavedDelegation?.ok) throw new Error("interleaved delegation was not persisted");
assert.equal(interleavedDelegationSync.ok, true);
if (!interleavedDelegationSync.ok) throw new Error(interleavedDelegationSync.message);
assert.deepEqual(
  storedLocalOpIds(interleavedDelegationValues),
  [interleavedGenesisFixture.id, interleavedDelegation.opId].sort(),
);
assert.deepEqual(storedOutboxIds(interleavedDelegationValues), [interleavedDelegation.frameId]);
assert.deepEqual(
  storedDelegationFrameIds(interleavedDelegationValues),
  [interleavedGenesisFixture.id, interleavedDelegation.frameId].sort(),
);

const grantQuarantineValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), localOpLogText(carrierOpsToSemanticOps([grantFixture], vector.realmByPubkey))],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([grantFixture])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify([grantFixture])],
]);
const grantQuarantineSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(grantQuarantineValues, clerkIdentity, []),
  client: new GrantAuthorityQuarantineClient(),
  expectedReplica: vector.replica,
});
assert.equal(grantQuarantineSynced.ok, true);
if (!grantQuarantineSynced.ok) throw new Error(grantQuarantineSynced.message);
assert.deepEqual(grantQuarantineSynced.quarantined, [[grantFixture.id, "authority"]]);
assert.equal(grantQuarantineSynced.authorityQuarantinedGrantCount, 1);
assert.deepEqual(grantQuarantineSynced.authorityQuarantinedGrantIds, [grantFixture.id]);
assert.deepEqual(storedOutboxIds(grantQuarantineValues), [grantFixture.id]);
assert.deepEqual(storedDelegationFrameIds(grantQuarantineValues), [grantFixture.id]);
assert.doesNotThrow(() => assertTownshipKvStoresNoSecrets(grantQuarantineValues, secretNeedles(sessionIdentity)));

const foreignGrantQuarantineValues = new Map<string, string>(grantQuarantineValues);
const foreignGrantQuarantineSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(foreignGrantQuarantineValues, residentIdentity, []),
  client: new GrantAuthorityQuarantineClient(),
  expectedReplica: vector.replica,
});
assert.equal(foreignGrantQuarantineSynced.ok, true);
if (!foreignGrantQuarantineSynced.ok) throw new Error(foreignGrantQuarantineSynced.message);
assert.deepEqual(foreignGrantQuarantineSynced.quarantined, [[grantFixture.id, "authority"]]);
assert.equal(foreignGrantQuarantineSynced.authorityQuarantinedGrantCount, 0);
assert.deepEqual(foreignGrantQuarantineSynced.authorityQuarantinedGrantIds, []);

const revokeFixture = vector.authorityRevocation.revokeOp;
const badRevokeFixture = vector.authorityBadRevocation.revokeOp;
const revokedCommandFixture = vector.authorityRevocation.revokedCommandOp;
const authorityRevocationFrames = [...vector.oracleCarrierOps, revokeFixture, revokedCommandFixture];
const authorityRevocationFrameIds = frameIds(authorityRevocationFrames);
const nonRevokedSharedFrameId = authorityRevocationFrameIds.find(
  (id) => id !== revokedCommandFixture.id,
);
if (!nonRevokedSharedFrameId) throw new Error("missing non-revoked shared authority frame");
const acceptedRevocationValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([grantFixture, revokeFixture], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([grantFixture, revokeFixture])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify(vector.oracleCarrierOps)],
]);
const acceptedRevocationSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(acceptedRevocationValues, clerkIdentity, []),
  client: new RecordingCarrierClient([]),
  expectedReplica: vector.replica,
});
assert.equal(acceptedRevocationSynced.ok, true);
if (!acceptedRevocationSynced.ok) throw new Error(acceptedRevocationSynced.message);
assert.deepEqual(
  acceptedRevocationSynced.acceptedIds.sort(),
  [
    ...new Set([
      ...vector.oracleCarrierOps.map((frame) => frame.id),
      grantFixture.id,
      revokeFixture.id,
    ]),
  ].sort(),
);
assert.equal(acceptedRevocationSynced.carrierAcceptedRevocationCount, 1);
assert.deepEqual(acceptedRevocationSynced.carrierAcceptedRevocationIds, [revokeFixture.id]);
assert.equal(acceptedRevocationSynced.authorityQuarantinedRevocationCount, 0);
assert.deepEqual(acceptedRevocationSynced.authorityQuarantinedRevocationIds, []);
assert.equal(acceptedRevocationSynced.authorityRevokedCapabilityCount, 0);
assert.deepEqual(acceptedRevocationSynced.authorityRevokedCapabilityIds, []);
assert.deepEqual(storedOutboxIds(acceptedRevocationValues), []);
assertIncludesAll(
  storedDelegationFrameIds(acceptedRevocationValues),
  vector.oracleCarrierOps.map((frame) => frame.id),
);

const localAuthorityRevocationValues = authorityRevocationValues();
const localAuthorityRevocationSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(localAuthorityRevocationValues, vector.client.sessionPubkey, []),
  client: new RecordingCarrierClient([]),
  expectedReplica: vector.replica,
});
assertLocalRevokedCapabilitySummary(localAuthorityRevocationSynced);

const authorityConfirmedRevocationValues = authorityRevocationValues();
const authorityConfirmedSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(authorityConfirmedRevocationValues, vector.client.sessionPubkey, []),
  expectedReplica: vector.replica,
  client: new StateReportCarrierClient(
    [
      [revokedCommandFixture.id, "revoked_capability"],
      [nonRevokedSharedFrameId, "not_holder"],
    ],
    [...authorityRevocationFrameIds].reverse().concat(authorityRevocationFrameIds[0] ?? []),
  ),
});
assertLocalRevokedCapabilitySummary(authorityConfirmedSynced);

const stateReportFailureValues = authorityRevocationValues();
const stateReportFailureSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(stateReportFailureValues, vector.client.sessionPubkey, []),
  client: new ThrowingStateReportCarrierClient([]),
  expectedReplica: vector.replica,
});
assertLocalRevokedCapabilitySummary(stateReportFailureSynced);

const incomparableAuthorityReportValues = authorityRevocationValues();
const incomparableAuthorityReportSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(incomparableAuthorityReportValues, vector.client.sessionPubkey, []),
  expectedReplica: vector.replica,
  client: new StateReportCarrierClient(
    [[nonRevokedSharedFrameId, "revoked_capability"]],
    authorityRevocationFrameIds.slice(1),
  ),
});
assertLocalRevokedCapabilitySummary(incomparableAuthorityReportSynced);

await assertAuthorityReportDivergence([], "suppressed revoked-capability reason");
await assertAuthorityReportDivergence(
  [[revokedCommandFixture.id, "not_holder"]],
  "substituted revoked-capability reason",
);
await assertAuthorityReportDivergence(
  [
    [revokedCommandFixture.id, "revoked_capability"],
    [nonRevokedSharedFrameId, "revoked_capability"],
  ],
  "injected revoked-capability reason",
  [...authorityRevocationFrameIds].reverse().concat(authorityRevocationFrameIds[0] ?? []),
);

const peerKnownRevocationValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([grantFixture, revokeFixture], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([grantFixture, revokeFixture])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify(vector.oracleCarrierOps)],
]);
const peerKnownRevocationSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(peerKnownRevocationValues, vector.client.sessionPubkey, []),
  client: new IdKeyedAckCarrierClient([revokeFixture.id], [grantFixture.id]),
  expectedReplica: vector.replica,
});
assert.equal(peerKnownRevocationSynced.ok, true);
if (!peerKnownRevocationSynced.ok) throw new Error(peerKnownRevocationSynced.message);
assert.deepEqual(peerKnownRevocationSynced.compactedFrameIds.sort(), [grantFixture.id, revokeFixture.id].sort());
assert.equal(peerKnownRevocationSynced.carrierAcceptedRevocationCount, 0);
assert.deepEqual(peerKnownRevocationSynced.carrierAcceptedRevocationIds, []);
assert.deepEqual(storedOutboxIds(peerKnownRevocationValues), []);
assertIncludesAll(
  storedDelegationFrameIds(peerKnownRevocationValues),
  vector.oracleCarrierOps.map((frame) => frame.id),
);

const forgedAcceptedValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([grantFixture, revokeFixture], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([grantFixture, revokeFixture])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify([grantFixture, revokeFixture])],
]);
const forgedAcceptedSync = await syncTownshipOutbox({
  invoke: nativeInvoke(forgedAcceptedValues, clerkIdentity, []),
  client: new ForgedAcceptedCarrierClient([revokeFixture.id], [revokeFixture.id]),
  expectedReplica: vector.replica,
});
assert.equal(forgedAcceptedSync.ok, true);
if (!forgedAcceptedSync.ok) throw new Error(forgedAcceptedSync.message);
assert.equal(forgedAcceptedSync.pushedFrameIds.includes(revokeFixture.id), false);
assert.equal(forgedAcceptedSync.carrierAcceptedRevocationCount, 0);
assert.deepEqual(forgedAcceptedSync.carrierAcceptedRevocationIds, []);

const badRevocationValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([badRevokeFixture], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([badRevokeFixture])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify(vector.oracleCarrierOps)],
]);
const badRevocationSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(badRevocationValues, residentIdentity, []),
  client: new RevocationAuthorityQuarantineClient(),
  expectedReplica: vector.replica,
});
assert.equal(badRevocationSynced.ok, true);
if (!badRevocationSynced.ok) throw new Error(badRevocationSynced.message);
assert.deepEqual(badRevocationSynced.quarantined, [[badRevokeFixture.id, "authority"]]);
assert.equal(badRevocationSynced.carrierAcceptedRevocationCount, 0);
assert.deepEqual(badRevocationSynced.carrierAcceptedRevocationIds, []);
assert.equal(badRevocationSynced.authorityQuarantinedRevocationCount, 1);
assert.deepEqual(badRevocationSynced.authorityQuarantinedRevocationIds, [badRevokeFixture.id]);
assert.deepEqual(storedOutboxIds(badRevocationValues), [badRevokeFixture.id]);
assertIncludesAll(
  storedDelegationFrameIds(badRevocationValues),
  vector.oracleCarrierOps.map((frame) => frame.id),
);

const partialAckValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), localOpLogText(localOps)],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify(vector.clientDivergedCarrierOps)],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const partialAckClient = new PartialAckCarrierClient();
const partialAckSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(partialAckValues, vector.client.sessionPubkey, []),
  client: partialAckClient,
  expectedReplica: vector.replica,
});
assert.equal(partialAckSynced.ok, true);
if (!partialAckSynced.ok) throw new Error(partialAckSynced.message);
assert.deepEqual(partialAckSynced.acceptedIds, [vector.clientDivergedCarrierOps[0]?.id]);
assert.deepEqual(storedOutboxIds(partialAckValues), vector.clientDivergedCarrierOps.slice(1).map((frame) => frame.id).sort());

const mixedOutboxFrames = [...vector.clientDivergedCarrierOps, ...vector.peerDivergedCarrierOps.slice(0, 3)];
const mixedKnownId = mixedOutboxFrames[0]?.id;
if (!mixedKnownId) throw new Error("missing mixed known carrier frame");
const mixedAckValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), localOpLogText(carrierOpsToSemanticOps(mixedOutboxFrames, vector.realmByPubkey))],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify(mixedOutboxFrames)],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const mixedAckClient = new MixedAckCarrierClient([mixedKnownId]);
const mixedAckSynced = await syncTownshipOutbox({
  invoke: nativeInvoke(mixedAckValues, vector.client.sessionPubkey, []),
  client: mixedAckClient,
  expectedReplica: vector.replica,
});
assert.equal(mixedAckSynced.ok, true);
if (!mixedAckSynced.ok) throw new Error(mixedAckSynced.message);
assert.deepEqual(mixedAckSynced.compactedFrameIds.sort(), [mixedKnownId, mixedAckSynced.acceptedIds[0]].sort());
assert.deepEqual(
  storedOutboxIds(mixedAckValues),
  mixedOutboxFrames
    .filter((frame) => !mixedAckSynced.compactedFrameIds.includes(frame.id))
    .map((frame) => frame.id)
    .sort(),
);
assert.equal(mixedAckSynced.quarantinedCount, 1);
assert.equal(mixedAckSynced.rejectedCount, 1);
assert.equal(mixedAckSynced.pendingCount, 1);

const summaryFixture = vector.clientDivergedCarrierOps.find((frame) => frameCommandName(frame) === "set_summary");
const postFixture = vector.clientDivergedCarrierOps.find((frame) => frameCommandName(frame) === "post");
if (!summaryFixture || !postFixture) throw new Error("missing relay retry fixtures");
const relayRetryOutbox = [postFixture, summaryFixture];
const relayRetryValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), localOpLogText(localOps)],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify(relayRetryOutbox)],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const relayRetryClient = new RetryingRelayCarrierClient(postFixture.id);
const relayPeer = {
  url: "ws://unused.test/carrier",
  localRealm: vector.client.realm,
  expectedPeerRealm: vector.peer.realm,
  expectedPeerPubkey: vector.peer.sessionPubkey,
  replica: vector.replica,
  submission: "relay" as const,
};
const failedRelaySync = await syncTownshipOutbox({
  invoke: nativeInvoke(relayRetryValues, vector.client.sessionPubkey, []),
  client: relayRetryClient,
  peer: relayPeer,
});
assert.equal(failedRelaySync.ok, false);
if (failedRelaySync.ok) throw new Error("partial relay failure unexpectedly succeeded");
assert.equal(failedRelaySync.reason, "sync_failed");
assert.equal(failedRelaySync.message, "relay response lost");
assert.deepEqual(relayRetryClient.relayedIds, [summaryFixture.id, postFixture.id]);
assert.equal(relayRetryClient.pushCalls, 0);
assert.deepEqual(
  JSON.parse(relayRetryValues.get(storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY)) ?? "[]"),
  relayRetryOutbox,
);

const retriedRelaySync = await syncTownshipOutbox({
  invoke: nativeInvoke(relayRetryValues, vector.client.sessionPubkey, []),
  client: relayRetryClient,
  peer: relayPeer,
});
assert.equal(retriedRelaySync.ok, true);
if (!retriedRelaySync.ok) throw new Error(retriedRelaySync.message);
assert.deepEqual(relayRetryClient.relayedIds, [summaryFixture.id, postFixture.id, postFixture.id]);
assert.equal(relayRetryClient.pushCalls, 0);
assert.deepEqual(retriedRelaySync.pushedFrameIds, [postFixture.id]);
assert.deepEqual(retriedRelaySync.acceptedIds, [postFixture.id]);
assert.deepEqual(retriedRelaySync.compactedFrameIds.sort(), [summaryFixture.id, postFixture.id].sort());
assert.deepEqual(storedOutboxIds(relayRetryValues), []);

const [genesisFixture, relayGrantFixture] = vector.clientDivergedCarrierOps;
if (!genesisFixture || !relayGrantFixture) throw new Error("missing mixed relay fixtures");
const mixedRelayOutbox = [postFixture, relayGrantFixture, genesisFixture, summaryFixture];
const mixedRelayValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), localOpLogText(localOps)],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify(mixedRelayOutbox)],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const mixedRelayClient = new MixedRelayCarrierClient(
  new Map([
    [genesisFixture.id, carrierPushReport({ accepted: [genesisFixture.id] })],
    [relayGrantFixture.id, carrierPushReport({ quarantined: [[relayGrantFixture.id, "authority"]] })],
    [summaryFixture.id, carrierPushReport({ rejected: [[summaryFixture.id, "invalid"]] })],
    [postFixture.id, carrierPushReport({ pending: [postFixture.id] })],
  ]),
);
const mixedRelaySync = await syncTownshipOutbox({
  invoke: nativeInvoke(mixedRelayValues, vector.client.sessionPubkey, []),
  client: mixedRelayClient,
  peer: relayPeer,
});
assert.equal(mixedRelaySync.ok, true);
if (!mixedRelaySync.ok) throw new Error(mixedRelaySync.message);
assert.deepEqual(mixedRelayClient.relayedIds, [
  genesisFixture.id,
  relayGrantFixture.id,
  summaryFixture.id,
  postFixture.id,
]);
assert.equal(mixedRelayClient.pushCalls, 0);
assert.deepEqual(mixedRelaySync.acceptedIds, [genesisFixture.id]);
assert.deepEqual(mixedRelaySync.quarantined, [[relayGrantFixture.id, "authority"]]);
assert.deepEqual(mixedRelaySync.rejected, [[summaryFixture.id, "invalid"]]);
assert.deepEqual(mixedRelaySync.pending, [postFixture.id]);
assert.deepEqual(mixedRelaySync.compactedFrameIds, [genesisFixture.id]);
assert.deepEqual(
  JSON.parse(mixedRelayValues.get(storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY)) ?? "[]"),
  [postFixture, relayGrantFixture, summaryFixture],
);

const unconfigured = await syncTownshipOutbox({
  invoke: nativeInvoke(new Map(), vector.client.sessionPubkey, []),
});
assert.equal(unconfigured.ok, false);
if (unconfigured.ok) throw new Error("unconfigured sync unexpectedly succeeded");
assert.equal(unconfigured.reason, "carrier_unconfigured");
assert.equal(unconfigured.message, "Connect a carrier peer before syncing.");

const nativeUnavailable = await syncTownshipOutbox({
  client: carrier,
  expectedReplica: vector.replica,
  async invoke(command: string): Promise<never> {
    throw new Error(`no native runtime for ${command}`);
  },
});
assert.equal(nativeUnavailable.ok, false);
if (nativeUnavailable.ok) throw new Error("native-unavailable sync unexpectedly succeeded");
assert.equal(nativeUnavailable.reason, "native_unavailable");
assert.equal(nativeUnavailable.message, "Open in the Tauri shell to load local logs before syncing.");

const path2RegressionFailures: string[] = [];
const recoveryValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([grantFixture, revokeFixture], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([grantFixture, revokeFixture])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify(vector.oracleCarrierOps)],
]);
const firstRecoverySync = await syncTownshipOutbox({
  invoke: nativeInvoke(recoveryValues, clerkIdentity, []),
  client: new MixedAckCarrierClient([grantFixture.id, revokeFixture.id]),
  expectedReplica: vector.replica,
});
assert.equal(firstRecoverySync.ok, true);
if (!firstRecoverySync.ok) throw new Error(firstRecoverySync.message);
assert.deepEqual(storedOutboxIds(recoveryValues), []);
assertIncludesAll(storedDelegationFrameIds(recoveryValues), [grantFixture.id, revokeFixture.id]);

await capturePath2RegressionFailure(
  path2RegressionFailures,
  "second_peer_recovery",
  async () => {
    const honestPeer = new RecordingCarrierClient([]);
    const recoverySync = await syncTownshipOutbox({
      invoke: nativeInvoke(recoveryValues, clerkIdentity, []),
      client: honestPeer,
      expectedReplica: vector.replica,
    });
    assert.equal(recoverySync.ok, true);
    if (!recoverySync.ok) throw new Error(recoverySync.message);
    assert.equal(honestPeer.pushedFrames.includes(revokeFixture.id), true);
    assert.deepEqual(recoverySync.carrierAcceptedRevocationIds, [revokeFixture.id]);
  },
);

const failureFrame = vector.clientDivergedCarrierOps[0];
if (!failureFrame) throw new Error("missing archive failure frame fixture");
const failureValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([failureFrame], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([failureFrame])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const baseFailureInvoke = nativeInvoke(failureValues, vector.client.sessionPubkey, []);
let queueSaveStarted = false;
const failingArchiveInvoke: TauriInvoke = async <T = unknown>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> => {
  if (command === "lattice_kv_set") {
    const key = String(args.key);
    if (key === storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY)) {
      throw new Error("scripted delegation archive save failure");
    }
    if (key === storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY)) queueSaveStarted = true;
  }
  return baseFailureInvoke<T>(command, args);
};
const failedArchiveSync = await syncTownshipOutbox({
  invoke: failingArchiveInvoke,
  client: new RecordingCarrierClient([]),
  expectedReplica: vector.replica,
});
assert.equal(failedArchiveSync.ok, false);
if (failedArchiveSync.ok) throw new Error("archive-failure sync unexpectedly succeeded");
assert.equal(failedArchiveSync.message, "scripted delegation archive save failure");

await capturePath2RegressionFailure(
  path2RegressionFailures,
  "archive_save_before_queue_compaction",
  async () => {
    assert.equal(queueSaveStarted, false);
    assert.deepEqual(storedOutboxIds(failureValues), [failureFrame.id]);
  },
);

assert.deepEqual(path2RegressionFailures, []);

const expectedReplicaArchiveFrame = vector.clientDivergedCarrierOps[0];
if (!expectedReplicaArchiveFrame) throw new Error("missing expected-replica archive fixture");
const replicaFilteredValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([expectedReplicaArchiveFrame], vector.realmByPubkey)),
  ],
  [
    storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY),
    JSON.stringify([foreignReplicaVector.capabilityCase.foreignCarrierOp]),
  ],
  [
    storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY),
    JSON.stringify([
      expectedReplicaArchiveFrame,
      foreignReplicaVector.capabilityCase.foreignCarrierOp,
    ]),
  ],
]);
const replicaFilteredClient = new RecordingCarrierClient([]);
const replicaFilteredSync = await syncTownshipOutbox({
  invoke: nativeInvoke(replicaFilteredValues, vector.client.sessionPubkey, []),
  client: replicaFilteredClient,
  expectedReplica: vector.replica,
});
assert.equal(replicaFilteredSync.ok, true);
if (!replicaFilteredSync.ok) throw new Error(replicaFilteredSync.message);
assert.deepEqual(replicaFilteredClient.pushedFrames, [expectedReplicaArchiveFrame.id]);
assert.deepEqual(replicaFilteredSync.strandedReplicaFrameIds, [
  foreignReplicaVector.capabilityCase.foreignCarrierOp.id,
]);
assert.deepEqual(storedOutboxIds(replicaFilteredValues), [
  foreignReplicaVector.capabilityCase.foreignCarrierOp.id,
]);
assert.equal(
  replicaFilteredClient.pushedFrames.includes(
    foreignReplicaVector.capabilityCase.foreignCarrierOp.id,
  ),
  false,
);

const { replica: _legacyReplica, ...unboundReplicaFrame } = postFixture;
const unboundReplicaValues = new Map<string, string>([
  [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), "[]"],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([unboundReplicaFrame])],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const unboundReplicaClient = new RecordingCarrierClient([]);
const unboundReplicaSync = await syncTownshipOutbox({
  invoke: nativeInvoke(unboundReplicaValues, vector.client.sessionPubkey, []),
  client: unboundReplicaClient,
  expectedReplica: vector.replica,
});
assert.equal(unboundReplicaSync.ok, true);
if (!unboundReplicaSync.ok) throw new Error(unboundReplicaSync.message);
assert.deepEqual(unboundReplicaSync.unboundReplicaFrameIds, [postFixture.id]);
assert.deepEqual(unboundReplicaSync.strandedReplicaFrameIds, []);
assert.deepEqual(storedOutboxIds(unboundReplicaValues), [postFixture.id]);
assert.deepEqual(unboundReplicaClient.pushedFrames, []);

const corruptArchiveFrame = {
  ...expectedReplicaArchiveFrame,
  sig: Buffer.alloc(64).toString("base64"),
};
const corruptArchiveClient = new RecordingCarrierClient([]);
const corruptArchiveSync = await syncTownshipOutbox({
  invoke: nativeInvoke(
    new Map<string, string>([
      [storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY), "[]"],
      [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), "[]"],
      [
        storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY),
        JSON.stringify([corruptArchiveFrame]),
      ],
    ]),
    vector.client.sessionPubkey,
    [],
  ),
  client: corruptArchiveClient,
  expectedReplica: vector.replica,
});
assert.equal(corruptArchiveSync.ok, true);
if (!corruptArchiveSync.ok) throw new Error(corruptArchiveSync.message);
assert.deepEqual(corruptArchiveSync.unverifiableFrameIds, [corruptArchiveFrame.id]);
assert.deepEqual(corruptArchiveSync.unverifiableArchiveFrameIds, [corruptArchiveFrame.id]);
assert.deepEqual(corruptArchiveClient.pushedFrames, []);

const peerKnownCorruptValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([expectedReplicaArchiveFrame], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), "[]"],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify([corruptArchiveFrame])],
]);
const peerKnownCorruptSync = await syncTownshipOutbox({
  invoke: nativeInvoke(peerKnownCorruptValues, vector.client.sessionPubkey, []),
  client: new RecordingCarrierClient([corruptArchiveFrame]),
  expectedReplica: vector.replica,
});
assert.equal(peerKnownCorruptSync.ok, true);
if (!peerKnownCorruptSync.ok) throw new Error(peerKnownCorruptSync.message);
assert.deepEqual(peerKnownCorruptSync.unverifiableFrameIds, []);
assert.deepEqual(peerKnownCorruptSync.unverifiableArchiveFrameIds, [corruptArchiveFrame.id]);

// A malicious carrier forging accepted ids for frames filtered from egress
// (foreign-replica, unbound, locally unverifiable) must not compact them:
// each class stays queued with its persistent warning intact.
class ForgedAcceptCarrierClient extends RecordingCarrierClient {
  constructor(private readonly forgedAcceptedIds: string[]) {
    super([]);
  }

  override async push(ops: unknown[]): Promise<CarrierPushReport> {
    const report = await super.push(ops);
    return { ...report, accepted: [...report.accepted, ...this.forgedAcceptedIds] };
  }
}

const corruptEgressFrame = {
  ...grantFixture,
  sig: Buffer.alloc(64).toString("base64"),
};
const forgedFilteredValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([expectedReplicaArchiveFrame], vector.realmByPubkey)),
  ],
  [
    storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY),
    JSON.stringify([
      expectedReplicaArchiveFrame,
      foreignReplicaVector.capabilityCase.foreignCarrierOp,
      unboundReplicaFrame,
      corruptEgressFrame,
    ]),
  ],
  [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), "[]"],
]);
const forgedFilteredClient = new ForgedAcceptCarrierClient([
  foreignReplicaVector.capabilityCase.foreignCarrierOp.id,
  postFixture.id,
  corruptEgressFrame.id,
]);
const forgedFilteredSync = await syncTownshipOutbox({
  invoke: nativeInvoke(forgedFilteredValues, vector.client.sessionPubkey, []),
  client: forgedFilteredClient,
  expectedReplica: vector.replica,
});
assert.equal(forgedFilteredSync.ok, true);
if (!forgedFilteredSync.ok) throw new Error(forgedFilteredSync.message);
assert.deepEqual(forgedFilteredClient.pushedFrames, [expectedReplicaArchiveFrame.id]);
assert.deepEqual(forgedFilteredSync.compactedFrameIds, [expectedReplicaArchiveFrame.id]);
assert.deepEqual(forgedFilteredSync.strandedReplicaFrameIds, [
  foreignReplicaVector.capabilityCase.foreignCarrierOp.id,
]);
assert.deepEqual(forgedFilteredSync.unboundReplicaFrameIds, [postFixture.id]);
assert.deepEqual(forgedFilteredSync.unverifiableFrameIds, [corruptEgressFrame.id]);
assert.deepEqual(
  storedOutboxIds(forgedFilteredValues),
  frameIds([
    foreignReplicaVector.capabilityCase.foreignCarrierOp,
    unboundReplicaFrame as CarrierOpFrame,
    corruptEgressFrame,
  ]),
);

// Valid-archive / corrupt-outbox / peer-known / second-honest-peer: a corrupt
// outbox frame sharing an id with the archived valid frame must not replace
// the recovery copy. After the first peer advertises the id and the queue
// compacts, a later honest peer still receives the valid bytes.
class FrameCapturingCarrierClient extends RecordingCarrierClient {
  readonly pushedRawFrames: CarrierOpFrame[] = [];

  override async push(ops: unknown[]): Promise<CarrierPushReport> {
    this.pushedRawFrames.push(...(ops as CarrierOpFrame[]));
    return super.push(ops);
  }
}

const corruptOutboxTwin = {
  ...expectedReplicaArchiveFrame,
  sig: Buffer.alloc(64).toString("base64"),
};
const twinValues = new Map<string, string>([
  [
    storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
    localOpLogText(carrierOpsToSemanticOps([expectedReplicaArchiveFrame], vector.realmByPubkey)),
  ],
  [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([corruptOutboxTwin])],
  [
    storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY),
    JSON.stringify([expectedReplicaArchiveFrame]),
  ],
]);
const twinFirstSync = await syncTownshipOutbox({
  invoke: nativeInvoke(twinValues, vector.client.sessionPubkey, []),
  client: new RecordingCarrierClient([expectedReplicaArchiveFrame]),
  expectedReplica: vector.replica,
});
assert.equal(twinFirstSync.ok, true);
if (!twinFirstSync.ok) throw new Error(twinFirstSync.message);
assert.deepEqual(twinFirstSync.conflictingFrameIds, [expectedReplicaArchiveFrame.id]);
assert.equal(twinFirstSync.conflictingFrameCount, 1);
assert.deepEqual(twinFirstSync.compactedFrameIds, [expectedReplicaArchiveFrame.id]);
assert.deepEqual(twinFirstSync.unverifiableFrameIds, []);
assert.deepEqual(storedOutboxIds(twinValues), []);
const archivedTwin = (
  JSON.parse(
    twinValues.get(storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY)) ?? "[]",
  ) as CarrierOpFrame[]
).filter((frame) => frame.id === expectedReplicaArchiveFrame.id);
assert.equal(archivedTwin.length, 1);
assert.equal(archivedTwin[0]?.sig, expectedReplicaArchiveFrame.sig);

const honestSecondPeer = new FrameCapturingCarrierClient([]);
const twinSecondSync = await syncTownshipOutbox({
  invoke: nativeInvoke(twinValues, vector.client.sessionPubkey, []),
  client: honestSecondPeer,
  expectedReplica: vector.replica,
});
assert.equal(twinSecondSync.ok, true);
if (!twinSecondSync.ok) throw new Error(twinSecondSync.message);
assert.deepEqual(twinSecondSync.conflictingFrameIds, []);
assert.deepEqual(
  honestSecondPeer.pushedRawFrames.map((frame) => frame.id),
  [expectedReplicaArchiveFrame.id],
);
assert.equal(honestSecondPeer.pushedRawFrames[0]?.sig, expectedReplicaArchiveFrame.sig);

console.log("\x1b[32m✓ Township sync action checks passed\x1b[0m");

function storageKey(key: string): string {
  return `${TOWNSHIP_STORAGE_NAMESPACE}:${key}`;
}

function frameIds(frames: CarrierOpFrame[]): string[] {
  return frames.map((frame) => frame.id).sort();
}

function storedOutboxIds(values: Map<string, string>): string[] {
  return frameIds(JSON.parse(values.get(storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY)) ?? "[]"));
}

function storedDelegationFrameIds(values: Map<string, string>): string[] {
  return frameIds(JSON.parse(values.get(storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY)) ?? "[]"));
}

function storedLocalOpIds(values: Map<string, string>): string[] {
  return (JSON.parse(values.get(storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY)) ?? "[]") as { id: string }[])
    .map((op) => op.id)
    .sort();
}

async function capturePath2RegressionFailure(
  failures: string[],
  label: string,
  test: () => Promise<void>,
): Promise<void> {
  try {
    await test();
  } catch (error) {
    failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function authorityRevocationValues(): Map<string, string> {
  return new Map<string, string>([
    [
      storageKey(TOWNSHIP_LOCAL_OP_LOG_KEY),
      localOpLogText(carrierOpsToSemanticOps([grantFixture, revokeFixture], vector.realmByPubkey)),
    ],
    [storageKey(TOWNSHIP_CARRIER_OUTBOX_KEY), JSON.stringify([grantFixture, revokeFixture])],
    [storageKey(TOWNSHIP_DELEGATION_FRAMES_KEY), JSON.stringify(authorityRevocationFrames)],
  ]);
}

function assertLocalRevokedCapabilitySummary(result: Awaited<ReturnType<typeof syncTownshipOutbox>>): void {
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.message);
  assert.equal(result.authorityRevokedCapabilityCount, 1);
  assert.deepEqual(result.authorityRevokedCapabilityIds, [revokedCommandFixture.id]);
  assert.equal(result.authorityRevokedCapabilityAttributionCount, 1);
  assert.deepEqual(result.authorityRevokedCapabilityAttributions, [
    {
      commandId: revokedCommandFixture.id,
      delegationId: vector.authorityRevocation.delegationId,
    },
  ]);
  assert.equal(result.authorityRevokedCapabilityUnattributedCount, 0);
  assert.deepEqual(result.authorityRevokedCapabilityUnattributedIds, []);
}

async function assertAuthorityReportDivergence(
  authorityQuarantine: [string, string][],
  label: string,
  reportOpIds: string[] = authorityRevocationFrameIds,
): Promise<void> {
  const values = authorityRevocationValues();
  const diverged = await syncTownshipOutbox({
    invoke: nativeInvoke(values, vector.client.sessionPubkey, []),
    client: new StateReportCarrierClient(authorityQuarantine, reportOpIds),
    expectedReplica: vector.replica,
  });
  assert.equal(diverged.ok, false, label);
  if (diverged.ok) throw new Error(`${label} unexpectedly succeeded`);
  assert.equal(diverged.reason, "sync_failed");
  assert.match(diverged.message, /authority_report_divergence/);
  assert.deepEqual(storedDelegationFrameIds(values), authorityRevocationFrameIds);

  const localRerun = await syncTownshipOutbox({
    invoke: nativeInvoke(values, vector.client.sessionPubkey, []),
    client: new RecordingCarrierClient([]),
    expectedReplica: vector.replica,
  });
  assertLocalRevokedCapabilitySummary(localRerun);
}

function assertIncludesAll(actual: string[], expected: string[]): void {
  const actualSet = new Set(actual);
  for (const id of expected) assert.equal(actualSet.has(id), true, `missing retained delegation evidence ${id}`);
}

function frameCommandName(frame: CarrierOpFrame | undefined): string | undefined {
  const body = frame?.body;
  return body?.[0] === "tuple" && body[1][0]?.[0] === "atom" ? body[1][0][1] : undefined;
}

function secretNeedles(...identities: NativeIdentity[]): string[] {
  return identities.flatMap((identity) => [identity.privateSeedBase64, identity.privateSeedHex]);
}

function commandCount(calls: string[], command: string): number {
  return calls.filter((call) => call === command).length;
}

function carrierPushReport(report: Partial<CarrierPushReport>): CarrierPushReport {
  return {
    accepted: report.accepted ?? [],
    quarantined: report.quarantined ?? [],
    rejected: report.rejected ?? [],
    pending: report.pending ?? [],
  };
}

function nativeInvoke(
  values: Map<string, string>,
  identity: NativeIdentity | string,
  calls: string[],
  expectedKeyId = TOWNSHIP_NATIVE_KEY_ID,
): TauriInvoke {
  return async <T = unknown>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<T> => {
    calls.push(command);

    let result: unknown;
    switch (command) {
      case "lattice_ensure_carrier_key":
        assert.equal(args.keyId, expectedKeyId);
        result = typeof identity === "string" ? identity : identity.publicKeyBase64;
        break;
      case "lattice_sign_carrier":
        assert.equal(args.keyId, expectedKeyId);
        if (typeof identity === "string") throw new Error("native test identity cannot sign");
        result = bytesBase64(identity.sign(base64Bytes(String(args.bytes))));
        break;
      case "lattice_kv_get":
        result = values.get(String(args.key)) ?? null;
        break;
      case "lattice_kv_set":
        values.set(String(args.key), String(args.value));
        result = null;
        break;
      default:
        throw new Error(`unexpected command ${command}`);
    }

    return result as T;
  };
}

function seededEd25519Identity(seed: string): NativeIdentity {
  const privateSeed = createHash("sha256").update(seed).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), privateSeed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKeyDer = (createPublicKey as (key: unknown) => ReturnType<typeof createPublicKey>)(privateKey).export({
    format: "der",
    type: "spki",
  });
  const publicKey = new Uint8Array(Buffer.from(publicKeyDer).subarray(12));

  return {
    publicKey,
    publicKeyBase64: bytesBase64(publicKey),
    privateSeedBase64: bytesBase64(privateSeed),
    privateSeedHex: privateSeed.toString("hex"),
    sign(bytes: Uint8Array): Uint8Array {
      return new Uint8Array(edSign(null, Buffer.from(bytes), privateKey));
    },
  };
}

function base64Bytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function bytesBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
