import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorTownshipDelegation,
  authorTownshipGenesis,
  authorTreehouseCommand,
  bindTownshipReplica,
  carrierDelegationsFromFrames,
  prepareTreehouseBoundedSpaceCreation,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, CarrierOpSigner } from "@treetopdevs/lattice-client";
import { bytesToBase64 } from "../native/custody";

// Demo only (row 641, the G-2 demo shortcut, phone side): the signed frames of a new one-thread group, authored
// before anything is claimed. Pure: no store, no network.
//
// - The Space is this phone's key's: lattice-client's prepareTreehouseBoundedSpaceCreation (genesis and
//   create_space), then the Space's create_thread reference to the Thread.
// - The Thread cannot share that root (the demo relay allows one claim per key, and lattice-client refuses a
//   reused root for a bounded Thread), and a one-person group has no nominee or witnesses for
//   prepareTreehouseBoundedThreadCreation. So, as scripts/demo_slot_smoke.exs does, a fresh one-shot key T roots a
//   bounded-family Thread with no continuation pin: its genesis (every Thread command, role moderator), the
//   create_thread title, and one all-ops moderator grant from T to this phone's key, parented on the genesis
//   delegation. T's seed is zeroed before this returns; T never signs again (05, O-11).

const AUTHORITY_SEGMENT = "#authority:bounded-continuation-v1";

export interface DemoGroupFrames {
  spaceReplica: string;
  threadReplica: string;
  /** T's public key (standard base64). */
  threadRoot: string;
  space: CarrierOpFrame[];
  thread: CarrierOpFrame[];
}

export interface AuthorDemoGroupFramesInput {
  founder: CarrierOpSigner;
  name: string;
  /** 43-character base64url nonces (32 bytes). */
  spaceNonce: string;
  threadNonce: string;
  title?: string;
  /** Random bytes for T's seed; defaults to crypto.getRandomValues. */
  random?(n: number): Uint8Array;
}

export const DEMO_THREAD_TITLE = "General";

function defaultRandom(n: number): Uint8Array {
  if (typeof globalThis.crypto?.getRandomValues !== "function") throw new Error("crypto_getRandomValues_unavailable");
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

/** Frame ids no other frame depends on, sorted. */
function heads(frames: readonly CarrierOpFrame[]): string[] {
  const referenced = new Set(frames.flatMap((f) => f.deps));
  return frames
    .filter((f) => !referenced.has(f.id))
    .map((f) => f.id)
    .sort();
}

export async function authorDemoGroupFrames(input: AuthorDemoGroupFramesInput): Promise<DemoGroupFrames> {
  const title = input.title ?? DEMO_THREAD_TITLE;
  const prepared = await prepareTreehouseBoundedSpaceCreation({
    replica: `replica:treehouse:space:${input.spaceNonce}`,
    name: input.name,
    signer: input.founder,
  });
  const space = [...prepared.pending];
  const spaceCap = carrierDelegationsFromFrames([space[0]!])[0]!.id;

  // T: a seed copied into this closure only (the drawn buffer wiped at once), zeroed in `finally` whatever happens.
  const drawn = (input.random ?? defaultRandom)(32);
  const seed = Uint8Array.from(drawn);
  // The drawn buffer is wiped too, so no copy outlives this call (review round 1).
  drawn.fill(0);
  if (seed.length !== 32) throw new Error("bad_random");
  try {
    const root: CarrierOpSigner = { publicKey: ed25519.getPublicKey(seed), sign: (bytes) => ed25519.sign(bytes, seed) };
    const threadRoot = bytesToBase64(root.publicKey);
    if (threadRoot === bytesToBase64(input.founder.publicKey)) throw new Error("thread_root_reused");
    const threadOps = [...treehouseCommandDecoders("Treehouse.Thread").keys()];
    const replica = await bindTownshipReplica(`replica:treehouse:thread:${input.threadNonce}${AUTHORITY_SEGMENT}`, root.publicKey);
    const genesis = await authorTownshipGenesis({ replica, signer: root, ops: threadOps, roles: ["moderator"], policies: {} });
    const genesisCap = carrierDelegationsFromFrames([genesis])[0]!.id;
    const created = await authorTreehouseCommand({
      product: "Treehouse.Thread",
      replica,
      deps: [genesis.id],
      signer: root,
      capId: genesisCap,
      command: { command: "create_thread", title },
    });
    const grant = await authorTownshipDelegation({
      replica,
      deps: [created.id],
      audiencePubkey: input.founder.publicKey,
      parentId: genesisCap,
      ops: threadOps,
      roles: ["moderator"],
      live: false,
      signer: root,
    });
    space.push(
      await authorTreehouseCommand({
        product: "Treehouse.Space",
        replica: prepared.replica,
        deps: heads(space),
        signer: input.founder,
        capId: spaceCap,
        command: { command: "create_thread", title, threadReplica: replica },
      }),
    );
    return { spaceReplica: prepared.replica, threadReplica: replica, threadRoot, space, thread: [genesis, created, grant] };
  } finally {
    seed.fill(0);
  }
}
