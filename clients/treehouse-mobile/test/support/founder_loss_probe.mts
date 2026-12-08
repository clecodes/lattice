// Plan 701 throwaway probe (Core tier, Node only): can a witnessed Space survive losing the key that started it,
// judged only by lattice-client? Builds its own six-identity group (starter, holder, nominee, three witnesses) from
// lattice-client authoring primitives, since no mobile fixture creates witnesses or a continuation pin.
//
// No relay and no network: each identity holds its own frame set and "sync" unions the sets of the identities still
// alive, which is what a relay that only delivers signed frames could do. Every judgment is observeTreehouse /
// reviewContinuationFromFrames, the same lattice-client judge the app uses; the app's own grant lookup is asked too
// (memberCapability, and the mobile abilityOf / grantRefusal projections over viewReplica). This does not run
// Lattice.Sim; the BEAM side of each fact is cited in docs/research/founder_loss_in_app.md section 1. Disposable
// keys, never printed.
//
//   cd clients/treehouse-mobile && tsx --preserve-symlinks test/support/founder_loss_probe.mts [A|B|C|D]
//   A (default): combined pin, root beacon 0, leased transfer to a holder, then delete the starter AND the holder.
//   B: combined pin, root beacon 0, the starter holds admin (no transfer); delete the starter. The nominee's
//      continuation grant carries issue_invitation only (a subset of the predecessor's ops).
//   C: the helper-authored pin (continuation only, no beacon policy): witnessed beacons refuse, but a first handoff
//      on the root's epoch-0 beacon still works.
//   D: combined pin and NO root beacon: the witnesses author the initial epoch-0 beacon, then the handoff.
import { createHash, randomBytes } from "node:crypto";
import {
  assembleContinuationFromFrames,
  authorCarrierDelegation,
  authorCarrierOp,
  authorTreehouseCommand,
  authorTreehouseContinuationPin,
  authorTreehouseIssueInvitation,
  canonicalBytesForContinuationClaim,
  canonicalBytesForWitnessedBeaconClaim,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  createWitnessedBeaconClaim,
  frontier,
  memberCapability,
  normalizeContinuationProfile,
  continuationProfileToCarrierTerm,
  observeTreehouse,
  prepareTreehouseBoundedSpaceCreation,
  reviewContinuationFromFrames,
  treehouseCommandDecoders,
  treehouseSpaceSchema,
} from "@treetopdevs/lattice-client";
import type { CarrierDelegation, CarrierOpFrame, CarrierOpSigner, CarrierTerm } from "@treetopdevs/lattice-client";
import { ed25519 } from "@noble/curves/ed25519.js";
import { abilityOf, grantRefusal } from "../../src/session/projections/abilities";
import { viewReplica } from "../../src/session/projections/replica_view";

const scenario = (process.argv[2] ?? "A").toUpperCase();
if (!["A", "B", "C", "D"].includes(scenario)) throw new Error("scenario must be A, B, C or D");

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
  /** Zero the seed and make the signer throw: a lost identity can sign nothing afterwards. */
  destroy: () => void;
}
function who(seedLabel: string): Who {
  const seed = createHash("sha256").update(`founder-loss-probe:${NAMESPACE}:${seedLabel}`).digest();
  const signer: CarrierOpSigner = {
    publicKey: ed25519.getPublicKey(seed),
    sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed),
  };
  const destroy = () => {
    seed.fill(0);
    signer.sign = () => { throw new Error(`lost identity signed`); };
  };
  return { name: seedLabel, signer, pub: b64(signer.publicKey), destroy };
}

const starter = who("starter"), holder = who("holder"), nominee = who("nominee");
// The certificate orders witnesses by public key; name them w1, w2, w3 in that order so every log line is true.
const witnesses = [who("witness-a"), who("witness-b"), who("witness-c")]
  .sort((a, b) => Buffer.compare(a.signer.publicKey, b.signer.publicKey))
  .map((w, index) => ({ ...w, name: `w${index + 1}` }));
const everyone = [starter, holder, nominee, ...witnesses];
const byName = (name: string): Who => everyone.find((w) => w.name === name)!;
const nameOf = (pub: string | null | undefined): string => everyone.find((w) => w.pub === pub)?.name ?? String(pub);

// One frame set per identity; a lost identity has no entry at all. sync() is union among the living.
const held = new Map<string, Map<string, CarrierOpFrame>>(everyone.map((w) => [w.name, new Map()]));
const alive = new Set(everyone.map((w) => w.name));
function deliver(to: string, frames: CarrierOpFrame[]): void {
  const set = held.get(to);
  if (set === undefined) throw new Error(`delivery to lost identity ${to}`);
  for (const frame of frames) set.set(frame.id, frame);
}
function sync(): void {
  const union = new Map<string, CarrierOpFrame>();
  for (const name of alive) for (const [id, frame] of held.get(name)!) union.set(id, frame);
  for (const name of alive) deliver(name, [...union.values()]);
}
function lose(w: Who): void {
  alive.delete(w.name);
  held.delete(w.name);
  w.destroy();
}
function framesOf(w: Who): CarrierOpFrame[] {
  const set = held.get(w.name);
  if (set === undefined) throw new Error(`${w.name} is lost and holds no frames`);
  return [...set.values()];
}
const decoders = treehouseCommandDecoders("Treehouse.Space");
const semantic = (frames: CarrierOpFrame[]) => carrierOpsToSemanticOps(frames, {}, decoders);
const frontierOf = (w: Who): string[] => frontier(semantic(framesOf(w)));
function judge(w: Who) {
  const observed = observeTreehouse("Treehouse.Space", semantic(framesOf(w)));
  return {
    admin: (observed.state as { admin?: string | null }).admin ?? null,
    state: observed.state as Record<string, unknown>,
    order: observed.order as readonly string[],
    quarantine: observed.quarantineReasons as Map<string, string>,
  };
}
/** Null when `w` holds the op, the judge placed it in its order, and did not quarantine it; else the reason. */
function verdictOn(w: Who, id: string): string | null {
  if (!framesOf(w).some((frame) => frame.id === id)) return "absent";
  const view = judge(w);
  if (!view.order.includes(id)) return "not_in_judged_order";
  return view.quarantine.get(id) ?? null;
}
function expectHonoredByAll(id: string, what: string): void {
  for (const name of alive) {
    const verdict = verdictOn(byName(name), id);
    expect(verdict === null, `${name} does not honor ${what}: ${verdict}`);
  }
}
function invitedRecipients(w: Who): string[] {
  const list = judge(w).state.invitations;
  const values = Array.isArray(list) ? list : [];
  return values.map((entry) => (entry as { recipient?: unknown; value?: { recipient?: unknown } })).map((entry) =>
    String(entry.recipient ?? entry.value?.recipient ?? ""));
}
function roster(label: string): string {
  const rows = [...alive].map((name) => `${name}->${nameOf(judge(byName(name)).admin)}`);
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

/** What the app's own grant lookup says about `key` for `command`, judged from `viewer`'s frames. */
function appLookup(viewer: Who, replica: string, key: Who, command: string, delegationId: string) {
  const frames = framesOf(viewer);
  const view = viewReplica(replica, "Treehouse.Space", frames);
  return {
    memberCapability: memberCapability(frames, key.pub, replica, { product: "Treehouse.Space", command })?.id ?? null,
    ability: abilityOf(view, key.pub, command),
    grantRefusal: grantRefusal(view, key.pub, command),
    inDelegationStates: view.delegationStates.has(delegationId),
  };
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
  const base = [genesis, createSpace, pin];
  let tip = pin.id;
  if (scenario !== "D") {
    const epoch0 = await step("root beacon epoch 0 (raw authorCarrierOp)", () =>
      authorCarrierOp({ replica, deps: [pin.id], kind: "authority", signer: starter.signer, cap: nil, body: tuple(atom("beacon"), ["int", 0]) }));
    base.push(epoch0);
    tip = epoch0.id;
  }
  for (const w of everyone) deliver(w.name, base);

  let holderGrant: CarrierDelegation | null = null;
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
    holderGrant = leased.delegation;
    predecessor = holder;
    await step("holder's admin command is honored before any loss", async () => {
      const invite = await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: frontierOf(holder), signer: holder.signer,
        capId: holderGrant!.id, command: { command: "issue_invitation", recipient: nominee.pub, threads: [] } });
      deliver(holder.name, [invite]);
      sync();
      expectHonoredByAll(invite.id, "the holder's invitation");
    });
  }
  sync();
  console.log(roster("before loss (judged admin per living identity)"));
  const before = judge(nominee).admin;
  expect(before === predecessor.pub, `before loss admin should be ${predecessor.name}, was ${nameOf(before)}`);

  const lost = scenario === "A" ? [starter, holder] : [starter];
  await step(`delete ${lost.map((w) => w.name).join(", then ")} (realm, log, capability state and signing key)`, async () => {
    for (const w of lost) lose(w);
    for (const w of lost) {
      expect(!alive.has(w.name) && !held.has(w.name), `${w.name} still holds state`);
      let signed = true;
      try { await w.signer.sign(new Uint8Array(1)); } catch { signed = false; }
      expect(!signed, `${w.name} can still sign`);
    }
  });
  const afterLoss = roster("after loss, before any witness acts");
  console.log(afterLoss);
  for (const w of lost) expect(!afterLoss.includes(`${w.name}->`), `${w.name} still takes part in sync`);

  const [w1, w2, w3] = witnesses as [Who, Who, Who];
  async function witnessedBeacon(epoch: number): Promise<CarrierOpFrame> {
    const author = w1;
    const deps = frontierOf(author);
    const claim = createWitnessedBeaconClaim(replica, epoch, author.pub, deps);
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
    const frame = await authorCarrierOp({ replica, deps: claim.deps, kind: "authority", signer: author.signer, cap: nil,
      body: tuple(atom("beacon"), ["int", epoch], certificate) });
    deliver(author.name, [frame]);
    sync();
    console.log(`  beacon ${epoch}: author ${nameOf(author.pub)}, signers ${signers.map((s) => nameOf(s.pub)).join(",")}`);
    return frame;
  }

  // A and B: post-loss witnessed epoch 1 is the continuation basis. C: the witnessed beacon must be refused, so the
  // basis stays the root's epoch 0. D: the witnesses author the first beacon (epoch 0) with no root beacon at all.
  const firstWitnessed = scenario === "D" ? 0 : 1;
  const beacon = await step(`witnessed beacon epoch ${firstWitnessed}`, () => witnessedBeacon(firstWitnessed));
  const beaconVerdict = verdictOn(nominee, beacon.id);
  console.log(`witnessed beacon verdict on nominee's view: ${beaconVerdict ?? "honored"}`);
  if (scenario === "C") {
    expect(beaconVerdict === "unauthorized_beacon", "without __beacon__ the witnessed beacon must be unauthorized_beacon");
  } else {
    expectHonoredByAll(beacon.id, `witnessed beacon ${firstWitnessed}`);
  }
  const basis = scenario === "A" || scenario === "B" ? 1 : 0;
  const leaseTo = basis + 6;
  const continuationOps = scenario === "B" ? ["issue_invitation"] : ADMIN_OPS;

  const acquired = await step(`continuation on basis epoch ${basis}, nominee lease to ${leaseTo}, ops [${continuationOps.join(",")}]`, async () => {
    const delegation = await authorCarrierDelegation({ replica, audiencePubkey: nominee.signer.publicKey, parentId: null,
      ops: continuationOps, roles: ["admin"], live: false, expiresEpoch: leaseTo, signer: nominee.signer });
    const input = { schema: treehouseSpaceSchema, frames: framesOf(nominee), replica, role: "admin" as const, author: nominee.pub,
      deps: frontierOf(nominee), delegation };
    const reviewed = await reviewContinuationFromFrames(input);
    if (!reviewed.ok) throw new Error(`review refused: ${reviewed.reason}`);
    const bytes = canonicalBytesForContinuationClaim(reviewed.review.claim);
    const signers = [w1, w2].sort((a, b) => Buffer.compare(a.signer.publicKey, b.signer.publicKey));
    const certificate = { claim: reviewed.review.claim, signatures: await Promise.all(signers.map(async (s) =>
      ({ witness: s.pub, signature: b64(await s.signer.sign(bytes)) }))) };
    // A witness quorum cannot finish the handoff without the nominee's own signature on the op.
    const byWitness = await assembleContinuationFromFrames({ schema: treehouseSpaceSchema, frames: input.frames,
      review: reviewed.review, certificate, signer: w1.signer });
    console.log(`  assembly signed by ${w1.name} instead of the nominee: ${byWitness.ok ? "accepted" : byWitness.reason}`);
    expect(!byWitness.ok && byWitness.reason === "wrong_signer", "a witness-signed continuation must be wrong_signer");
    const assembled = await assembleContinuationFromFrames({ schema: treehouseSpaceSchema, frames: input.frames,
      review: reviewed.review, certificate, signer: nominee.signer });
    if (!assembled.ok) throw new Error(`assembly refused: ${assembled.reason}`);
    return { frame: assembled.frame, delegation };
  });
  deliver(nominee.name, [acquired.frame]);
  sync();
  console.log(roster("after continuation"));
  expectHonoredByAll(acquired.frame.id, "the continuation");
  for (const name of alive) {
    const view = judge(byName(name));
    expect(view.admin === nominee.pub, `${name} sees admin ${nameOf(view.admin)}, not nominee`);
  }

  // The app's own grant lookup, lease fresh. The judge honors the nominee's commands when the continuation grant id
  // is supplied directly (below); this records whether the app could find that grant to cite.
  const fresh = appLookup(nominee, replica, nominee, "issue_invitation", acquired.delegation.id);
  console.log(`app grant lookup for the nominee, lease fresh: ${JSON.stringify(fresh)}`);
  expect(fresh.memberCapability === null && !fresh.ability.allowed && fresh.ability.reason === "no_capability" &&
    !fresh.inDelegationStates && fresh.grantRefusal === null,
    "FINDING CHANGED: the app's grant lookup now sees the continuation grant; update docs/research/founder_loss_in_app.md");
  // The app's invitation authoring selects its grant through that lookup, so the promoted admin cannot invite.
  let appInvite = "authored";
  try {
    await authorTreehouseIssueInvitation({ signer: nominee.signer, replica, frames: framesOf(nominee), threadFrames: {}, routes: [], recipient: w3.pub });
  } catch (error) {
    appInvite = error instanceof Error ? error.message : String(error);
  }
  console.log(`authorTreehouseIssueInvitation as the nominee, lease fresh: ${appInvite}`);
  expect(appInvite === "no_capability",
    "FINDING CHANGED: the app's invitation authoring now finds the continuation grant; update docs/research/founder_loss_in_app.md");

  async function nomineeInvite(recipient: Who, label: string): Promise<CarrierOpFrame> {
    const invite = await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: frontierOf(nominee), signer: nominee.signer,
      capId: acquired.delegation.id, command: { command: "issue_invitation", recipient: recipient.pub, threads: [] } });
    deliver(nominee.name, [invite]);
    sync();
    console.log(`  ${label}: ${verdictOn(w2, invite.id) ?? "honored"}`);
    return invite;
  }
  await step("new admin's first act (continuation grant id supplied directly) is honored and in judged state everywhere", async () => {
    const invite = await nomineeInvite(w3, "first invitation");
    expectHonoredByAll(invite.id, "the new admin's first invitation");
    for (const name of alive) expect(invitedRecipients(byName(name)).includes(w3.pub), `${name}'s judged invitations lack the new one`);
  });
  if (scenario === "C") {
    console.log("PROBE_OK C: the first handoff works on the root's epoch-0 beacon without __beacon__; post-loss beacons are refused, so no lease can lapse");
    return;
  }
  if (scenario === "D") {
    console.log("PROBE_OK D: witnesses supplied the initial epoch-0 beacon with no root beacon; the handoff completed");
    return;
  }

  await step(`lease boundary: a beacon AT epoch ${leaseTo} leaves the nominee's lease usable`, async () => {
    for (let epoch = 2; epoch <= leaseTo; epoch += 1) await witnessedBeacon(epoch);
    const atBound = await nomineeInvite(w2, `command after beacon ${leaseTo}`);
    expectHonoredByAll(atBound.id, `a command after beacon ${leaseTo} under a lease to ${leaseTo}`);
  });
  if (holderGrant !== null) {
    // agy's point, on a delegation the app can select: the holder's epoch-6 lease, judged after beacon 7.
    const lapsedHolder = appLookup(nominee, replica, holder, "issue_invitation", holderGrant.id);
    console.log(`app grant lookup for the lost holder's epoch-6 lease after beacon ${leaseTo}: ${JSON.stringify(lapsedHolder)}`);
    expect(lapsedHolder.memberCapability === null && !lapsedHolder.ability.allowed && lapsedHolder.ability.reason === "no_capability" &&
      lapsedHolder.inDelegationStates && lapsedHolder.grantRefusal === "lease_expired",
      "the app's grant lookup must exclude the holder's lapsed lease and report lease_expired");
  }
  await step(`clock advance to epoch ${leaseTo + 1} lapses the nominee's epoch-${leaseTo} lease`, async () => {
    await witnessedBeacon(leaseTo + 1);
    const late = await nomineeInvite(w1, `command after beacon ${leaseTo + 1}`);
    for (const name of alive) {
      const verdict = verdictOn(byName(name), late.id);
      expect(verdict === "lease_expired", `${name}: expected lease_expired, got ${verdict}`);
    }
    const lapsed = appLookup(nominee, replica, nominee, "issue_invitation", acquired.delegation.id);
    console.log(`app grant lookup for the nominee after beacon ${leaseTo + 1}: ${JSON.stringify(lapsed)}`);
    expect(lapsed.memberCapability === null && !lapsed.inDelegationStates && lapsed.grantRefusal === null,
      "FINDING CHANGED: the app's grant lookup now tracks the continuation grant's lapse; update the research doc");
  });
  console.log(`PROBE_OK ${scenario}: every living identity names ${nominee.name} as admin; ${lost.map((w) => w.name).join(" and ")} held no state and could not sign`);
}

main().catch((error: unknown) => {
  console.error(`PROBE_FAIL ${scenario} at step "${current}": ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
