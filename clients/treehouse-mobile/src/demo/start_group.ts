import { base64ToBytes, carrierPeerErrorReason, connectCarrierWebSocket, decodeCarrierOpFrame, verifyCarrierOp, verifyEd25519 } from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, CarrierWebSocketClient, ConnectCarrierWebSocketOptions } from "@treetopdevs/lattice-client";
import type { LocalStore, ProvisionRecord, SavedGroup, SavedRoute } from "../local/local_store";
import { epochFor, replicaStoreName } from "../native/app_session";
import type { AppSessionDeps } from "../native/app_session";
import { bytesToBase64 } from "../native/custody";
import { SqliteReplicaStore } from "../native/sqlite_replica_store";
import { carryOverLegacyProfiles } from "../session/carry_over";
import { JOINER_CEREMONY_ID } from "../session/ceremony/types";
import { causalOrder } from "../session/commands/send_held_copy";
import type { KeyCustody, TreehouseProduct } from "../session/ports";
import type { StartGroupPort, StartGroupView, StartRefusal, StartStep } from "../ui/start_group_view";
import { startName } from "../ui/start_group_view";
import { demoTransportRealm, requestDemoAdmission } from "./admission";
import type { DemoAdmission, DemoAdmitResult, FetchLike } from "./admission";
import { START_GROUP_COPY } from "./copy";
import { requestDemoSlotClaim } from "./slots";
import type { DemoClaimResult } from "./slots";
import { authorDemoGroupFrames } from "./start_group_frames";

// Demo only (row 641, G-2 demo shortcut, phone side): "Start a group" on a demo relay with slots. One durable
// ProvisionRecord in the LocalStore drives a saga whose every step is saved before anything later relies on it:
//
//   intent_saved   this key, the origin, the name and two nonces (a key in custody; no Group, no join under way)
//   frames_saved   every signed frame of the Space and its one Thread, and T's public key; T's seed is gone
//   space_claimed  the Space's slot route (a re-claim of the same replica by the same key is free and idempotent)
//   thread_claimed T admitted by public key, then the Thread's slot route
//   on_relay       both logs relayed by this key under its demo realm and pulled back whole
//   group_saved    both logs kept in this key's replica store, the joiner's key_ready record dropped, the Group
//                  saved; the next connect opens it whole, with sync on or paused
//
// A crash before a step's save repeats that step: no claim is lost (claims are idempotent per replica and root) and
// none is doubled. Cancel exists only before space_claimed; afterwards the slots are spent for good (they are never
// given back), so the only action is Continue. Nothing here holds key material in the record: frames, routes,
// public keys and nonces only. The relay's operator can read both slots and can withhold any of it, and every key
// let onto the relay can read them.

const ORDER: readonly StartStep[] = ["intent_saved", "frames_saved", "space_claimed", "thread_claimed", "on_relay", "group_saved"];

const at = (step: string | null | undefined): number => (step ? ORDER.indexOf(step as StartStep) : -1);

/**
 * A saved start past frames_saved names slots claimed for its key, and so does one whose Space claim was sent with
 * no clear answer (the relay may have committed it): losing that key is a problem, not a new key.
 */
export function startBinds(record: ProvisionRecord | null): boolean {
  return record !== null && (at(record.step) > at("frames_saved") || record.spaceClaimSent === true);
}

export type SlotClient = Pick<CarrierWebSocketClient, "relay" | "pull" | "close">;

/** One started log for the replica store: its replica, its product and every signed frame of it. */
export interface StartedLog {
  replica: string;
  product: TreehouseProduct;
  frames: CarrierOpFrame[];
}

/**
 * Keeps the started Group's frames in `key`'s replica store, verified and read back, or throws. Idempotent: a frame
 * already held is not written again.
 */
export type HoldStarted = (key: string, logs: StartedLog[]) => Promise<void>;

/**
 * The replica store `openAppSession` opens for this key (same file name and epoch), written the way a carry-over is:
 * the store's current history plus these frames is verified first and nothing is written if it fails, the Space
 * first, then every frame id must read back (review round 4: a Group saved with sync paused opened empty).
 * The frames land as a first pull would leave them: held, nothing in the outbox. The file is closed again either way.
 */
export function holdInReplicaStore(deps: Pick<AppSessionDeps, "local" | "clock" | "openReplicaDb">): HoldStarted {
  return async (key, logs) => {
    const name = replicaStoreName(key, epochFor(deps.local, key));
    let db: ReturnType<AppSessionDeps["openReplicaDb"]> | null = null;
    const store = new SqliteReplicaStore(() => (db ??= deps.openReplicaDb(name)), deps.clock);
    try {
      await store.open();
      const profiles = Object.fromEntries(logs.map((log) => [log.replica, { frames: causalOrder(log.frames), outbox: [], acked: [] }]));
      const carried = await carryOverLegacyProfiles(store, profiles);
      if (!carried.ok) throw new Error(`history_invalid: ${carried.reason}`);
      if (carried.skipped.length > 0) throw new Error("not_treehouse_history");
      for (const log of logs) {
        const held = store.profile(log.replica);
        if (store.replicas().find((r) => r.replica === log.replica)?.product !== log.product) throw new Error("wrong_product");
        const ids = new Set(held?.frames.map((f) => f.id) ?? []);
        if (log.frames.some((f) => !ids.has(f.id))) throw new Error("not_held");
      }
    } finally {
      // The Group opens this same file next. The frames are durable by now, so a close that fails changes no outcome;
      // it is tried once more, since the file may only have been busy.
      await store.close().catch(() => store.close()).catch((error: unknown) => console.error("closing the started group's store failed", error));
    }
  };
}

export interface CreateDemoStartGroupOptions {
  origin: string;
  local: LocalStore;
  custody: KeyCustody;
  ownKey: { admission: Pick<DemoAdmission, "ensure"> };
  /** Keeps the started logs in this key's replica store before the Group is saved (holdInReplicaStore in the app). */
  hold: HoldStarted;
  fetch?: FetchLike;
  connect?(opts: ConnectCarrierWebSocketOptions): Promise<SlotClient>;
  /** Random bytes for nonces and T's seed. */
  random?(n: number): Uint8Array;
}

function defaultRandom(n: number): Uint8Array {
  if (typeof globalThis.crypto?.getRandomValues !== "function") throw new Error("crypto_getRandomValues_unavailable");
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

const base64Url = (bytes: Uint8Array) => bytesToBase64(bytes).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

const verifier = { verify: (pubkey: Uint8Array, bytes: Uint8Array, sig: Uint8Array) => verifyEd25519(sig, bytes, pubkey) };
const opVerifier = { verify: async (pubkey: string, bytes: Uint8Array, sig: Uint8Array) => verifyEd25519(sig, bytes, base64ToBytes(pubkey)) };

/** An admit answer as a start refusal, or null when admitted. */
function admitRefusal(result: DemoAdmitResult, full: StartRefusal): { refusal: StartRefusal; retryAfterS?: number } | null {
  if (result.ok) return null;
  switch (result.reason) {
    case "no_demo_access":
      return { refusal: "no_slots" };
    case "full":
      return { refusal: full };
    case "rate_limited":
      return { refusal: "rate_limited", retryAfterS: result.retryAfterS ?? 60 };
    case "unreachable":
      return { refusal: "unreachable" };
    case "no_key":
      return { refusal: "no_key" };
    default:
      return { refusal: "refused" };
  }
}

function claimRefusal(result: DemoClaimResult & { ok: false }, afterSpace: boolean): { refusal: StartRefusal; retryAfterS?: number } {
  switch (result.reason) {
    case "full":
      return { refusal: afterSpace ? "full_after_space" : "full" };
    case "rate_limited":
      return { refusal: "rate_limited", retryAfterS: result.retryAfterS ?? 60 };
    case "not_admitted":
      return { refusal: "refused" };
    default:
      return { refusal: result.reason };
  }
}

const unauthenticated = (error: unknown) =>
  carrierPeerErrorReason(error) === "unauthenticated" || (error instanceof Error && /unauthenticated/.test(error.message));

class Stop extends Error {
  constructor(
    readonly refusal: StartRefusal,
    readonly retryAfterS?: number,
    /** With read_only: frames the relay accepted in this run before it stopped. */
    readonly accepted?: number,
    /** A claim the relay may have committed although its answer was not a usable route (review round 3). */
    readonly maybeClaimed = false,
  ) {
    super(refusal);
  }
}

export function createDemoStartGroup(opts: CreateDemoStartGroupOptions): StartGroupPort {
  const { local, custody, origin } = opts;
  const random = opts.random ?? defaultRandom;
  const connect = opts.connect ?? ((o: ConnectCarrierWebSocketOptions) => connectCarrierWebSocket(o));
  const listeners = new Set<(view: StartGroupView) => void>();
  const abort = new AbortController();
  let busy = false;
  let refusal: StartRefusal | null = null;
  let retryInS: number | null = null;
  let acceptedBeforeStop: number | null = null;
  let inflight: Promise<StartGroupView> | null = null;
  let closed = false;

  // One object per distinct view, so useSyncExternalStore sees a stable snapshot between changes (review round 1).
  let cached: StartGroupView | null = null;
  const view = (): StartGroupView => {
    const record = local.provision();
    const step = record && at(record.step) >= 0 ? (record.step as StartStep) : null;
    const next: StartGroupView = {
      step,
      name: record?.name ?? "",
      busy,
      refusal,
      retryInS,
      acceptedBeforeStop,
      canCancel: step !== null && at(step) < at("space_claimed") && record?.spaceClaimSent !== true && !busy,
      done: step === "group_saved",
    };
    if (cached === null || JSON.stringify(cached) !== JSON.stringify(next)) cached = next;
    return cached;
  };
  const notify = () => {
    const current = view();
    for (const listener of [...listeners]) listener(current);
  };
  const offLocal = local.onChange((kind) => {
    if (kind === "provision") notify();
  });

  const save = async (record: ProvisionRecord) => {
    await local.saveProvision(record);
  };

  async function myKey(): Promise<string> {
    if ((await custody.status()) !== "available") throw new Stop("no_key");
    const key = await custody.publicKey();
    if (key === null) throw new Stop("no_key");
    return key;
  }

  const signerFor = (key: string) => ({ publicKey: base64ToBytes(key), sign: (bytes: Uint8Array) => custody.sign(bytes) });

  /** Another Group saved here, or a join under way past key_ready, is never replaced. */
  function groupExists(ours: SavedGroup | null): boolean {
    const saved = local.group();
    if (saved !== null && JSON.stringify(saved) !== JSON.stringify(ours)) return true;
    const joining = local.ceremony(JOINER_CEREMONY_ID);
    return joining !== null && joining.step !== "key_ready";
  }

  const framesOf = (list: unknown[] | undefined): CarrierOpFrame[] => (list ?? []).map((frame) => decodeCarrierOpFrame(frame));

  const groupOf = (record: ProvisionRecord): SavedGroup => ({
    localRealm: "mobile-device",
    space: record.spaceReplica!,
    routes: [record.spaceRoute!, record.threadRoute!],
  });

  async function ensureAdmitted(): Promise<void> {
    const stop = admitRefusal(await opts.ownKey.admission.ensure(), "full");
    if (stop) throw new Stop(stop.refusal, stop.retryAfterS);
  }

  /** One claim; a 403 not_admitted asks the relay to admit `root` again once, then claims once more. */
  async function claim(genesis: CarrierOpFrame, root: string, afterSpace: boolean): Promise<DemoClaimResult & { ok: true }> {
    let result = await requestDemoSlotClaim(origin, genesis, opts.fetch, abort.signal);
    if (!result.ok && result.reason === "not_admitted") {
      const again = admitRefusal(await requestDemoAdmission(origin, root, opts.fetch, abort.signal), afterSpace ? "full_after_space" : "full");
      if (again) throw new Stop(again.refusal, again.retryAfterS);
      result = await requestDemoSlotClaim(origin, genesis, opts.fetch, abort.signal);
    }
    if (!result.ok) {
      const stop = claimRefusal(result, afterSpace);
      throw new Stop(stop.refusal, stop.retryAfterS, undefined, result.maybeClaimed === true);
    }
    return result;
  }

  /** Relay one log over its slot route under this key's demo realm, then pull it back and require every frame. */
  async function relayLog(key: string, route: SavedRoute, frames: CarrierOpFrame[], run: { accepted: number }): Promise<void> {
    const dial = () =>
      connect({
        url: route.url,
        localRealm: demoTransportRealm(key),
        replica: route.replica,
        signer: signerFor(key),
        expectedPeerRealm: route.expectedPeerRealm,
        expectedPeerPubkey: base64ToBytes(route.expectedPeerPubkey),
        verifier,
        signal: abort.signal,
      });
    let client: SlotClient;
    try {
      client = await dial();
    } catch (error) {
      if (!unauthenticated(error)) throw new Stop("unreachable");
      // The relay forgot this key (a restart, a lapsed row): admit once, dial once more.
      const again = admitRefusal(await requestDemoAdmission(origin, key, opts.fetch, abort.signal), "full");
      if (again) throw new Stop(again.refusal, again.retryAfterS);
      try {
        client = await dial();
      } catch {
        throw new Stop("unreachable");
      }
    }
    try {
      for (const frame of causalOrder(frames)) {
        let report;
        try {
          report = await client.relay(frame);
        } catch (error) {
          const reason = carrierPeerErrorReason(error);
          if (reason === "read_only") throw new Stop(reason, undefined, run.accepted);
          if (reason === "log_full" || reason === "unavailable") throw new Stop(reason);
          if (reason === "rate_limited") throw new Stop("rate_limited", 60);
          throw new Stop("unreachable");
        }
        // An empty report is a frame the relay already held (a resumed send): success.
        if (report.pending.includes(frame.id) || report.rejected.some(([id]) => id === frame.id) || report.quarantined.some(([id]) => id === frame.id))
          throw new Stop("refused");
        if (report.accepted.includes(frame.id)) run.accepted++;
      }
      let pulled: unknown[];
      try {
        pulled = await client.pull([]);
      } catch {
        throw new Stop("unreachable");
      }
      // Every saved frame must come back whole: a frame of this replica whose content hash is its id and whose
      // author's signature verifies, not only the id (review round 1).
      const held = new Set<string>();
      for (const raw of pulled) {
        try {
          const frame = decodeCarrierOpFrame(raw);
          if (frame.replica === route.replica && (await verifyCarrierOp(frame, opVerifier)).valid) held.add(frame.id);
        } catch {
          // Not a frame: it proves nothing.
        }
      }
      if (frames.some((f) => !held.has(f.id))) throw new Stop("unavailable");
    } finally {
      client.close();
    }
  }

  async function step(record: ProvisionRecord, key: string): Promise<ProvisionRecord | null> {
    switch (record.step as StartStep) {
      case "intent_saved": {
        await ensureAdmitted();
        const frames = await authorDemoGroupFrames({
          founder: signerFor(key),
          name: record.name,
          spaceNonce: record.spaceNonce,
          threadNonce: record.threadNonce,
          random,
        });
        return {
          ...record,
          step: "frames_saved",
          spaceReplica: frames.spaceReplica,
          threadReplica: frames.threadReplica,
          threadRoot: frames.threadRoot,
          spaceFrames: frames.space,
          threadFrames: frames.thread,
        };
      }
      case "frames_saved": {
        await ensureAdmitted();
        // Saved before the POST: a claim whose answer is lost may be committed on the relay, so Cancel is gone until
        // the relay answers plainly that it claimed nothing (review round 1).
        // A flag found already set stays until a 200: an earlier attempt's lost reply may hold the claim (review
        // round 2), whatever this attempt's answer is.
        const setHere = record.spaceClaimSent !== true;
        if (setHere) {
          record = { ...record, spaceClaimSent: true };
          await save(record);
        }
        let claimed;
        try {
          claimed = await claim(framesOf(record.spaceFrames)[0]!, key, false);
        } catch (error) {
          // Unreachable or unavailable may have committed the claim (the relay answers unavailable when it cannot
          // sync a committed claim), and so may a 2xx whose route failed its checks (review round 3); every other
          // answer claimed nothing, so Cancel comes back. Anything that is not a Stop keeps the flag too.
          if (setHere && error instanceof Stop && !error.maybeClaimed && error.refusal !== "unreachable" && error.refusal !== "unavailable") {
            const { spaceClaimSent: _sent, ...rest } = record;
            await save(rest);
          }
          throw error;
        }
        return { ...record, step: "space_claimed", spaceRoute: claimed.route, spaceSlot: claimed.slot };
      }
      case "space_claimed": {
        // T is admitted by its public key alone: its seed is gone, and admission needs no signature.
        const admitted = admitRefusal(await requestDemoAdmission(origin, record.threadRoot!, opts.fetch, abort.signal), "full_after_space");
        if (admitted) throw new Stop(admitted.refusal, admitted.retryAfterS);
        const claimed = await claim(framesOf(record.threadFrames)[0]!, record.threadRoot!, true);
        return { ...record, step: "thread_claimed", threadRoute: claimed.route, threadSlot: claimed.slot };
      }
      case "thread_claimed": {
        await ensureAdmitted();
        const run = { accepted: 0 };
        await relayLog(key, record.spaceRoute!, framesOf(record.spaceFrames), run);
        await relayLog(key, record.threadRoute!, framesOf(record.threadFrames), run);
        return { ...record, step: "on_relay" };
      }
      case "on_relay": {
        const group = groupOf(record);
        if (groupExists(group)) throw new Stop("group_exists");
        // The frames go into this key's replica store before the Group is saved, so the Group opens whole without a
        // pull (sync may be paused). Once the Group is saved they were kept already, and a session may hold that store.
        if (JSON.stringify(local.group()) !== JSON.stringify(group)) {
          try {
            await opts.hold(key, [
              { replica: record.spaceReplica!, product: "Treehouse.Space", frames: framesOf(record.spaceFrames) },
              { replica: record.threadReplica!, product: "Treehouse.Thread", frames: framesOf(record.threadFrames) },
            ]);
          } catch {
            throw new Stop("storage_failed");
          }
        }
        // Custody is the durable fact for key_ready, so the record goes before the Group is saved.
        if (local.ceremony(JOINER_CEREMONY_ID)?.step === "key_ready") await local.saveCeremony(JOINER_CEREMONY_ID, null);
        await local.saveGroup(group);
        return { ...record, step: "group_saved" };
      }
      default:
        return null;
    }
  }

  async function run(): Promise<void> {
    const key = await myKey();
    for (let record = local.provision(); record !== null && !closed; ) {
      if (record.founder !== key) throw new Stop("key_mismatch");
      // The slots and the routes are this record's origin's: never continue it against another relay (review round 1).
      if (record.origin !== origin) throw new Stop("other_relay");
      // Before the Group is saved, any saved Group or a join under way is another one: a stale start never claims or
      // relays again over it (review round 1).
      if (at(record.step) < at("on_relay") && groupExists(null)) throw new Stop("group_exists");
      const next = await step(record, key);
      if (next === null || closed) return;
      await save(next);
      record = next;
    }
  }

  function single(body: () => Promise<void>): Promise<StartGroupView> {
    if (inflight) return inflight;
    busy = true;
    refusal = null;
    retryInS = null;
    acceptedBeforeStop = null;
    notify();
    inflight = (async () => {
      try {
        await body();
      } catch (error) {
        if (!(error instanceof Stop)) throw error;
        refusal = error.refusal;
        retryInS = error.retryAfterS ?? null;
        acceptedBeforeStop = error.accepted ?? null;
      } finally {
        busy = false;
        inflight = null;
        if (!closed) notify();
      }
      return view();
    })();
    return inflight;
  }

  return {
    view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start(name) {
      if (local.provision() !== null) return single(run);
      return single(async () => {
        const chosen = startName(name);
        if (chosen === null) throw new Stop("invalid_name");
        const key = await myKey();
        if (groupExists(null)) throw new Stop("group_exists");
        await save({
          step: "intent_saved",
          founder: key,
          origin,
          name: chosen,
          spaceNonce: base64Url(Uint8Array.from(random(32)).slice(0, 32)),
          threadNonce: base64Url(Uint8Array.from(random(32)).slice(0, 32)),
        });
        await run();
      });
    },
    resume() {
      if (local.provision() === null) return Promise.resolve(view());
      return single(run);
    },
    cancel() {
      if (inflight) return inflight;
      return single(async () => {
        const record = local.provision();
        if (record === null) return;
        if (at(record.step) >= at("space_claimed") || record.spaceClaimSent === true) throw new Stop("refused");
        await local.saveProvision(null);
      });
    },
    copy: START_GROUP_COPY,
    close() {
      closed = true;
      abort.abort();
      offLocal();
      listeners.clear();
    },
  };
}
