// Plan 701 throwaway probe (Core tier, Node only): can a witnessed Space survive losing the key that started it,
// judged only by lattice-client? Builds its own six-identity group (starter, holder, nominee, three witnesses) from
// lattice-client authoring primitives, since no mobile fixture creates witnesses or a continuation pin.
//
// No relay and no network: each identity holds its own frame set and "sync" unions the sets of the identities still
// alive, which is what a relay that only delivers signed frames could do. Every judgment is observeTreehouse /
// reviewContinuationFromFrames, the same lattice-client judge the app uses. This does not run Lattice.Sim; the BEAM
// side of each fact is cited in docs/research/founder_loss_in_app.md section 1. Disposable keys, never printed.
//
//   cd clients/treehouse-mobile && tsx --preserve-symlinks test/support/founder_loss_probe.mts [A|B|C]
//   A (default): leased transfer to a holder, then delete the starter AND the holder, as the plan requires.
//   B: the starter holds admin (no transfer); delete the starter.
//   C: negative control: the helper-authored pin (continuation only, no beacon policy); witnessed beacons must refuse.
import { createHash, randomBytes } from "node:crypto";
import {
  assembleContinuationFromFrames,
  authorCarrierDelegation,
  authorCarrierOp,
  authorTreehouseCommand,
  authorTreehouseContinuationPin,
  canonicalBytesForContinuationClaim,
  canonicalBytesForWitnessedBeaconClaim,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  createWitnessedBeaconClaim,
  frontier,
  normalizeContinuationProfile,
  continuationProfileToCarrierTerm,
  observeTreehouse,
  prepareTreehouseBoundedSpaceCreation,
  reviewContinuationFromFrames,
  treehouseCommandDecoders,
  treehouseSpaceSchema,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, CarrierOpSigner, CarrierTerm } from "@treetopdevs/lattice-client";
import { ed25519 } from "@noble/curves/ed25519.js";

const scenario = (process.argv[2] ?? "A").toUpperCase();
if (!["A", "B", "C"].includes(scenario)) throw new Error("scenario must be A, B or C");

const ADMIN_OPS = ["create_thread", "issue_invitation", "revoke_invitation", "admit_member", "remove_member"];
const NAMESPACE = randomBytes(16).toString("hex");
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const atom = (name: string): CarrierTerm => ["atom", name];
const tuple = (...values: CarrierTerm[]): CarrierTerm => ["tuple", values];
const nil: CarrierTerm = ["nil"];

interface Who {
  name: string;
  signer: CarrierOpSigner;
  pub: string;
}
function who(name: string): Who {
  const seed = createHash("sha256").update(`founder-loss-probe:${NAMESPACE}:${name}`).digest();
  const signer: CarrierOpSigner = {
    publicKey: ed25519.getPublicKey(seed),
    sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed),
  };
  return { name, signer, pub: b64(signer.publicKey) };
}

const starter = who("starter"), holder = who("holder"), nominee = who("nominee");
const witnesses = [who("w1"), who("w2"), who("w3")].sort((a, b) => Buffer.compare(a.signer.publicKey, b.signer.publicKey));
const everyone = [starter, holder, nominee, ...witnesses];
const nameOf = (pub: string | null | undefined): string => everyone.find((w) => w.pub === pub)?.name ?? String(pub);

// One frame set per identity; a deleted identity has none. sync() is union among the living.
const held = new Map<string, Map<string, CarrierOpFrame>>(everyone.map((w) => [w.name, new Map()]));
const alive = new Set(everyone.map((w) => w.name));
function deliver(to: string, frames: CarrierOpFrame[]): void {
  for (const frame of frames) held.get(to)!.set(frame.id, frame);
}
function sync(): void {
  const union = new Map<string, CarrierOpFrame>();
  for (const name of alive) for (const [id, frame] of held.get(name)!) union.set(id, frame);
  for (const name of alive) deliver(name, [...union.values()]);
}
function lose(name: string): void {
  alive.delete(name);
  held.get(name)!.clear();
}
const framesOf = (w: Who): CarrierOpFrame[] => [...held.get(w.name)!.values()];
const decoders = treehouseCommandDecoders("Treehouse.Space");
const semantic = (frames: CarrierOpFrame[]) => carrierOpsToSemanticOps(frames, {}, decoders);
const frontierOf = (w: Who): string[] => frontier(semantic(framesOf(w)));
function judge(w: Who) {
  const observed = observeTreehouse("Treehouse.Space", semantic(framesOf(w)));
  return { admin: (observed.state as { admin?: string | null }).admin ?? null, quarantine: observed.quarantineReasons as Map<string, string> };
}
function roster(label: string): string {
  const rows = [...alive].map((name) => {
    const view = judge(everyone.find((w) => w.name === name)!);
    return `${name}->${nameOf(view.admin)}`;
  });
  return `${label}: ${rows.join(" ")}`;
}

let current = "start";
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  current = name;
  const value = await run();
  console.log(`STEP ok   ${name}`);
  return value;
}
function expect(condition: boolean, what: string): void {
  if (!condition) throw new Error(`expectation failed: ${what}`);
}

async function main(): Promise<void> {
  const nonce = randomBytes(32).toString("base64url");
  const created = await step("Space genesis and create_space (prepareTreehouseBoundedSpaceCreation)", () =>
    prepareTreehouseBoundedSpaceCreation({ replica: `replica:treehouse:space:${nonce}`, name: "Probe", signer: starter.signer }));
  const replica = created.replica;
  const [genesis, createSpace] = created.pending as [CarrierOpFrame, CarrierOpFrame];
  const rootGrant = carrierDelegationsFromFrames([genesis])[0]!;
  const profile = normalizeContinuationProfile({ mode: "bounded_continuation", version: 1, product: "treehouse", kind: "space",
    role: "admin", nominee: nominee.pub, witnesses: witnesses.map((w) => w.pub), threshold: 2, maxLeaseEpochs: 7 });
  if (profile === null) throw new Error("profile did not normalize");

  let pin: CarrierOpFrame;
  if (scenario === "C") {
    pin = await step("pin via authorTreehouseContinuationPin (continuation only, no __beacon__)", () =>
      authorTreehouseContinuationPin({ frames: [genesis, createSpace], signer: starter.signer, nominee: nominee.pub,
        witnesses: witnesses.map((w) => w.pub), threshold: 2, maxLeaseEpochs: 7 }));
  } else {
    pin = await step("combined pin: raw authorCarrierOp with __continuation__ and __beacon__", async () => {
      const empty = await authorCarrierDelegation({ replica, audiencePubkey: starter.signer.publicKey, parentId: null,
        ops: [], roles: [], live: false, signer: starter.signer });
      const beacon: CarrierTerm = ["map", [
        [atom("mode"), atom("witnessed")], [atom("version"), ["int", 1]],
        [atom("witnesses"), ["list", profile.witnesses.map((key): CarrierTerm => ["bin", key])]],
        [atom("threshold"), ["int", 2]], [atom("max_epoch_step"), ["int", 1]],
      ]];
      const policies: CarrierTerm = ["map", [
        [atom("__continuation__"), continuationProfileToCarrierTerm(profile)!], [atom("__beacon__"), beacon],
      ]];
      return authorCarrierOp({ replica, deps: [createSpace.id], kind: "authority", signer: starter.signer, cap: nil,
        body: tuple(atom("genesis"), ["delegation", empty], policies) });
    });
  }
  const epoch0 = await step("root beacon epoch 0 (raw authorCarrierOp)", () =>
    authorCarrierOp({ replica, deps: [pin.id], kind: "authority", signer: starter.signer, cap: nil, body: tuple(atom("beacon"), ["int", 0]) }));
  const base = [genesis, createSpace, pin, epoch0];
  for (const w of everyone) deliver(w.name, base);

  let tip = epoch0.id;
  let holderGrantId: string | null = null;
  let predecessor = starter;
  if (scenario === "A") {
    const leased = await step("leased transfer admin starter->holder, expires_epoch 6 (authorCarrierDelegation + raw op)", async () => {
      const delegation = await authorCarrierDelegation({ replica, audiencePubkey: holder.signer.publicKey, parentId: rootGrant.id,
        ops: ADMIN_OPS, roles: ["admin"], expiresEpoch: 6, signer: starter.signer });
      const frame = await authorCarrierOp({ replica, deps: [tip], kind: "authority", signer: starter.signer, cap: nil,
        body: tuple(atom("transfer"), atom("admin"), ["delegation", delegation], ["int", 0]) });
      return { delegation, frame };
    });
    deliver(starter.name, [leased.frame]);
    sync();
    holderGrantId = leased.delegation.id;
    tip = leased.frame.id;
    predecessor = holder;
    await step("holder's admin command is honored before any loss", async () => {
      const invite = await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: frontierOf(holder), signer: holder.signer,
        capId: holderGrantId, command: { command: "issue_invitation", recipient: nominee.pub, threads: [] } });
      deliver(holder.name, [invite]);
      sync();
      expect(!judge(nominee).quarantine.has(invite.id), "holder invitation quarantined");
    });
  }
  sync();
  console.log(roster("before loss (judged admin per living identity)"));
  const before = judge(nominee).admin;
  expect(before === predecessor.pub, `before loss admin should be ${predecessor.name}, was ${nameOf(before)}`);

  await step(`delete ${scenario === "A" ? "starter, then holder" : "starter"} (realm, log and capability state)`, async () => {
    lose(starter.name);
    if (scenario === "A") lose(holder.name);
  });
  console.log(roster("after loss, before any witness acts"));

  const w1 = witnesses[0]!, w2 = witnesses[1]!;
  async function witnessedBeacon(epoch: number): Promise<CarrierOpFrame> {
    const deps = frontierOf(w1);
    const claim = createWitnessedBeaconClaim(replica, epoch, w1.pub, deps);
    const payload = canonicalBytesForWitnessedBeaconClaim(claim);
    const signers = [w1, w2].sort((a, b) => Buffer.compare(a.signer.publicKey, b.signer.publicKey));
    const certificate: CarrierTerm = ["map", [
      [atom("claim"), ["map", [
        [atom("version"), ["int", claim.version]], [atom("replica"), ["bin", b64(new TextEncoder().encode(claim.replica))]],
        [atom("epoch"), ["int", claim.epoch]], [atom("author"), ["bin", claim.author]],
        [atom("deps"), ["list", claim.deps.map((id): CarrierTerm => ["bin", b64(new TextEncoder().encode(id))])]],
      ]]],
      [atom("signatures"), ["list", await Promise.all(signers.map(async (s): Promise<CarrierTerm> => ["map", [
        [atom("witness"), ["bin", s.pub]], [atom("signature"), ["bin", b64(await s.signer.sign(payload))]],
      ]]))]],
    ]];
    const frame = await authorCarrierOp({ replica, deps: claim.deps, kind: "authority", signer: w1.signer, cap: nil,
      body: tuple(atom("beacon"), ["int", epoch], certificate) });
    deliver(w1.name, [frame]);
    sync();
    return frame;
  }

  const beacon1 = await step("witnessed beacon epoch 1 by w1, signed by w1 and w2", () => witnessedBeacon(1));
  const beaconVerdict = judge(nominee).quarantine.get(beacon1.id) ?? null;
  console.log(`witnessed beacon verdict on nominee's view: ${beaconVerdict ?? "honored"}`);
  if (scenario === "C") {
    expect(beaconVerdict === "unauthorized_beacon", "without __beacon__ the witnessed beacon must be unauthorized_beacon");
    console.log("PROBE_OK C (negative control): helper-authored pin leaves post-loss beacons refused");
    return;
  }
  expect(beaconVerdict === null, `witnessed beacon refused: ${beaconVerdict}`);

  const acquired = await step("continuation: review, two witness signatures, assemble (reviewContinuationFromFrames, assembleContinuationFromFrames)", async () => {
    const delegation = await authorCarrierDelegation({ replica, audiencePubkey: nominee.signer.publicKey, parentId: null,
      ops: ADMIN_OPS, roles: ["admin"], live: false, expiresEpoch: 7, signer: nominee.signer });
    const input = { schema: treehouseSpaceSchema, frames: framesOf(nominee), replica, role: "admin" as const, author: nominee.pub,
      deps: frontierOf(nominee), delegation };
    const reviewed = await reviewContinuationFromFrames(input);
    if (!reviewed.ok) throw new Error(`review refused: ${reviewed.reason}`);
    const bytes = canonicalBytesForContinuationClaim(reviewed.review.claim);
    const signers = [w1, w2].sort((a, b) => Buffer.compare(a.signer.publicKey, b.signer.publicKey));
    const certificate = { claim: reviewed.review.claim, signatures: await Promise.all(signers.map(async (s) =>
      ({ witness: s.pub, signature: b64(await s.signer.sign(bytes)) }))) };
    const assembled = await assembleContinuationFromFrames({ schema: treehouseSpaceSchema, frames: input.frames,
      review: reviewed.review, certificate, signer: nominee.signer });
    if (!assembled.ok) throw new Error(`assembly refused: ${assembled.reason}`);
    return { frame: assembled.frame, delegation };
  });
  deliver(nominee.name, [acquired.frame]);
  sync();
  console.log(roster("after continuation"));
  for (const name of alive) {
    const view = judge(everyone.find((w) => w.name === name)!);
    expect(view.admin === nominee.pub, `${name} sees admin ${nameOf(view.admin)}, not nominee`);
    expect(!view.quarantine.has(acquired.frame.id), `${name} quarantined the continuation: ${view.quarantine.get(acquired.frame.id)}`);
  }
  await step("new admin's first act is honored by every living identity", async () => {
    const invite = await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: frontierOf(nominee), signer: nominee.signer,
      capId: acquired.delegation.id, command: { command: "issue_invitation", recipient: witnesses[2]!.pub, threads: [] } });
    deliver(nominee.name, [invite]);
    sync();
    for (const name of alive) {
      const verdict = judge(everyone.find((w) => w.name === name)!).quarantine.get(invite.id) ?? null;
      expect(verdict === null, `${name} refused the new admin's invitation: ${verdict}`);
    }
  });
  await step("clock advance to epoch 8 lapses the nominee's epoch-7 lease", async () => {
    for (let epoch = 2; epoch <= 8; epoch += 1) await witnessedBeacon(epoch);
    const late = await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: frontierOf(nominee), signer: nominee.signer,
      capId: acquired.delegation.id, command: { command: "issue_invitation", recipient: witnesses[1]!.pub, threads: [] } });
    deliver(nominee.name, [late]);
    sync();
    const verdict = judge(w2).quarantine.get(late.id) ?? null;
    console.log(`command under the lapsed lease: ${verdict ?? "honored"}`);
    expect(verdict === "lease_expired", `expected lease_expired, got ${verdict}`);
  });
  console.log(`PROBE_OK ${scenario}: every living identity names ${nominee.name} as admin; ${scenario === "A" ? "starter and holder" : "starter"} held no state`);
}

main().catch((error: unknown) => {
  console.error(`PROBE_FAIL ${scenario} at step "${current}": ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
