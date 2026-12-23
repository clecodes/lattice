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
//   cd clients/treehouse-mobile && ./node_modules/.bin/tsx --preserve-symlinks test/support/founder_loss_probe.mts [A|B|C|D|E]
//   A (default): combined pin, root beacon 0, leased transfer to a holder, then delete the starter AND the holder.
//   B: combined pin, root beacon 0, the starter holds admin (no transfer); delete the starter. The nominee's
//      continuation grant carries issue_invitation only (a subset of the predecessor's nine genesis ops), and a
//      create_thread citing it is operation_not_granted.
//   C: the helper-authored pin (continuation only, no beacon policy): witnessed beacons refuse, but a first handoff
//      on the root's epoch-0 beacon still works; a root beacon signed before loss and delivered after it still
//      lapses the nominee's lease.
//   D: combined pin and NO root beacon: the witnesses author the initial epoch-0 beacon, then the handoff.
//   E: no loss, no continuation. In the demo's Start a group shape, General's judged moderator is the zeroed root T
//      (the starting key's archive_thread is not_holder) and an admitted member's General post is honored. The admin
//      key admits a member, then hands it admin by an ordinary transfer; that member, as admin, admits a fresh
//      member through the mobile session: one General grant chained from its own General member grant. With no General
//      grant of its own it is refused thread_key_unavailable. A recipient that already holds a live General grant is
//      admitted with no new grant. Every admission leaves the Space delegation set unchanged.
import { randomBytes } from "node:crypto";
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
if (!["A", "B", "C", "D", "E"].includes(scenario)) throw new Error("scenario must be A, B, C, D or E");

const ADMIN_OPS = ["create_thread", "issue_invitation", "revoke_invitation", "admit_member", "remove_member"];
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
  // A fresh random seed per identity, held only here: nothing retained can re-derive it after destroy().
  const seed = randomBytes(32);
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
/** True when `ancestor` is reachable from `id` through deps in `w`'s frames. */
function isAncestor(w: Who, ancestor: string, id: string): boolean {
  const byId = new Map(framesOf(w).map((frame) => [frame.id, frame]));
  const seen = new Set<string>();
  const stack = [...(byId.get(id)?.deps ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (next === ancestor) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(byId.get(next)?.deps ?? []));
  }
  return false;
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
  // C only: a root beacon at epoch 7 signed before loss and held back (as a relay could), delivered after the handoff.
  const preSigned = scenario === "C"
    ? await step("root signs a beacon at epoch 7 before loss; nobody receives it yet", () =>
      authorCarrierOp({ replica, deps: [tip], kind: "authority", signer: starter.signer, cap: nil, body: tuple(atom("beacon"), ["int", 7]) }))
    : null;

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
  const predecessorOps = (holderGrant ?? rootGrant).ops;
  console.log(roster("before loss (judged admin per living identity)"));
  const before = judge(nominee).admin;
  expect(before === predecessor.pub, `before loss admin should be ${predecessor.name}, was ${nameOf(before)}`);

  const lost = scenario === "A" ? [starter, holder] : [starter];
  await step(`delete ${lost.map((w) => w.name).join(", then ")} (realm, log, capability state and signing key)`, async () => {
    // The sign functions captured before loss: after it they must not yield a signature that verifies under the
    // lost key (the seed itself is gone), not merely be replaced by a throwing signer.
    const capturedSigns = lost.map((w) => w.signer.sign);
    for (const w of lost) lose(w);
    const message = randomBytes(32);
    for (const [index, w] of lost.entries()) {
      let signature: Uint8Array | null = null;
      try { signature = await capturedSigns[index]!(message); } catch { signature = null; }
      expect(signature === null || !ed25519.verify(signature, message, w.signer.publicKey),
        `${w.name}'s pre-loss signer still signs under the lost key`);
    }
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
  // The accepted grant's exact scope, as carried by the honored continuation frame.
  const accepted = carrierDelegationsFromFrames([acquired.frame]).find((d) => d.audience === nominee.pub);
  expect(accepted !== undefined && accepted.id === acquired.delegation.id &&
    JSON.stringify([...accepted.ops].sort()) === JSON.stringify([...continuationOps].sort()),
    `the honored continuation carries ops ${JSON.stringify(accepted?.ops)}, not ${JSON.stringify(continuationOps)}`);
  console.log(`  predecessor grant ops (${predecessorOps.length}): ${predecessorOps.join(",")}; continuation grant ops: ${accepted!.ops.join(",")}`);
  if (scenario === "B") {
    await step("a create_thread citing the issue_invitation-only continuation grant is operation_not_granted everywhere", async () => {
      const outside = await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: frontierOf(nominee), signer: nominee.signer,
        capId: acquired.delegation.id, command: { command: "create_thread", title: "Outside the grant",
          threadReplica: `replica:treehouse:thread:${randomBytes(32).toString("base64url")}` } });
      deliver(nominee.name, [outside]);
      sync();
      for (const name of alive) {
        const verdict = verdictOn(byName(name), outside.id);
        expect(verdict === "operation_not_granted", `${name}: expected operation_not_granted, got ${verdict}`);
      }
    });
  }

  // The app's own grant lookup, lease fresh. The judge honors the nominee's commands when the continuation grant id
  // is supplied directly (below); this records whether the app could find that grant to cite.
  const fresh = appLookup(nominee, replica, nominee, "issue_invitation", acquired.delegation.id);
  console.log(`app grant lookup for the nominee, lease fresh: ${JSON.stringify(fresh)}`);
  expect(fresh.memberCapability === acquired.delegation.id && fresh.ability.allowed && fresh.inDelegationStates &&
    fresh.grantRefusal === null, "the app's grant lookup must offer the honored continuation grant (row 757)");
  // The app's invitation authoring selects its grant through that lookup, so the promoted admin can invite.
  let appInvite = "authored";
  try {
    await authorTreehouseIssueInvitation({ signer: nominee.signer, replica, frames: framesOf(nominee), threadFrames: {}, routes: [], recipient: w3.pub });
  } catch (error) {
    appInvite = error instanceof Error ? error.message : String(error);
  }
  console.log(`authorTreehouseIssueInvitation as the nominee, lease fresh: ${appInvite}`);
  expect(appInvite === "authored", `the app's invitation authoring must find the continuation grant, got ${appInvite}`);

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
    await step("the root's pre-loss epoch-7 beacon, delivered after the handoff, lapses the nominee's epoch-6 lease", async () => {
      deliver(w2.name, [preSigned!]);
      sync();
      expectHonoredByAll(preSigned!.id, "the root's pre-signed epoch-7 beacon");
      const late = await nomineeInvite(w1, "command after the pre-signed beacon 7");
      for (const name of alive) {
        expect(isAncestor(byName(name), preSigned!.id, late.id), `${name}: the pre-signed beacon is not an ancestor of the late command`);
        const verdict = verdictOn(byName(name), late.id);
        expect(verdict === "lease_expired", `${name}: expected lease_expired, got ${verdict}`);
      }
    });
    console.log("PROBE_OK C: the first handoff works on the root's epoch-0 beacon without __beacon__; post-loss witnessed beacons are refused, but a root beacon signed before loss and delivered later still lapses a lease");
    return;
  }
  if (scenario === "D") {
    console.log("PROBE_OK D: witnesses supplied the initial epoch-0 beacon with no root beacon; the handoff completed");
    return;
  }

  await step(`lease boundary: a beacon AT epoch ${leaseTo} leaves the nominee's lease usable`, async () => {
    let boundary: CarrierOpFrame | null = null;
    for (let epoch = 2; epoch <= leaseTo; epoch += 1) boundary = await witnessedBeacon(epoch);
    expectHonoredByAll(boundary!.id, `witnessed beacon ${leaseTo}`);
    const atBound = await nomineeInvite(w2, `command after beacon ${leaseTo}`);
    // The boundary is only tested if the honored epoch-leaseTo beacon is in the command's causal past.
    for (const name of alive) {
      expect(isAncestor(byName(name), boundary!.id, atBound.id), `${name}: beacon ${leaseTo} is not an ancestor of the at-bound command`);
    }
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
    const lapsing = await witnessedBeacon(leaseTo + 1);
    expectHonoredByAll(lapsing.id, `witnessed beacon ${leaseTo + 1}`);
    const late = await nomineeInvite(w1, `command after beacon ${leaseTo + 1}`);
    for (const name of alive) {
      // A concurrent command also lapses, so the honored lapsing beacon must be in the late command's causal past.
      expect(isAncestor(byName(name), lapsing.id, late.id), `${name}: beacon ${leaseTo + 1} is not an ancestor of the late command`);
      const verdict = verdictOn(byName(name), late.id);
      expect(verdict === "lease_expired", `${name}: expected lease_expired, got ${verdict}`);
    }
    const lapsed = appLookup(nominee, replica, nominee, "issue_invitation", acquired.delegation.id);
    console.log(`app grant lookup for the nominee after beacon ${leaseTo + 1}: ${JSON.stringify(lapsed)}`);
    expect(lapsed.memberCapability === null && !lapsed.ability.allowed && lapsed.ability.reason === "no_capability" &&
      lapsed.inDelegationStates && lapsed.grantRefusal === "lease_expired",
      "the app's grant lookup must exclude the lapsed continuation grant and report lease_expired");
  });
  console.log(`PROBE_OK ${scenario}: every living identity names ${nominee.name} as admin; ${lost.map((w) => w.name).join(" and ")} held no state and could not sign`);
}

/** Scenario E: Thread enrollment by a second admin who was admitted as a member first (no loss, no continuation). */
async function scenarioE(): Promise<void> {
  const { authorTreehouseRoleTransfer, encodeTreehouseAcceptance, liveTreehouseDelegations, signTreehouseAcceptance } =
    await import("@treetopdevs/lattice-client");
  const { authorDemoGroupFrames } = await import("../../src/demo/start_group_frames");
  const { openPhone } = await import("./command_session");
  const { heads, testIdentity } = await import("./group_fixture");
  type Phone = Awaited<ReturnType<typeof openPhone>>;
  type Ident = ReturnType<typeof testIdentity>;
  const admin = testIdentity("starter"), second = testIdentity("second"), fresh = testIdentity("fresh");
  const nonce = () => randomBytes(32).toString("base64url");
  const demo = await step("demo Start a group frames (bounded Space, bounded General rooted by a zeroed key)", () =>
    authorDemoGroupFrames({ founder: admin.signer, name: "Probe", spaceNonce: nonce(), threadNonce: nonce() }));
  const space = { replica: demo.spaceReplica, frames: demo.space }, thread = { replica: demo.threadReplica, frames: demo.thread };
  const routes = [space.replica, thread.replica];
  const spaceGrants = (frames: CarrierOpFrame[], key: Ident) => carrierDelegationsFromFrames(frames).filter((d) => d.audience === key.pubkey).length;
  const spaceDelegationIds = (frames: CarrierOpFrame[]) => JSON.stringify(carrierDelegationsFromFrames(frames).map((d) => d.id).sort());
  const liveGeneral = (frames: CarrierOpFrame[], key: Ident) =>
    liveTreehouseDelegations("Treehouse.Thread", frames, thread.replica).filter((d) => d.audience === key.pubkey);
  const generalGrant = (frames: CarrierOpFrame[], key: Ident) => liveGeneral(frames, key).length > 0;
  const judgedMember = (frames: CarrierOpFrame[], key: Ident) => {
    const members = (observeTreehouse("Treehouse.Space", semantic(frames)).state as { members?: unknown }).members;
    return Array.isArray(members) && members.includes(key.pubkey);
  };
  async function admit(phone: Phone, joiner: Ident) {
    const issued = await phone.session.issueInvitation(joiner.pubkey, routes);
    if (!issued.ok) throw new Error(`invitation refused: ${issued.reason}`);
    const frames = phone.store.profile(space.replica)!.frames;
    const text = encodeTreehouseAcceptance(await signTreehouseAcceptance({ replica: space.replica, frames, invitationId: issued.value.invitationId, signer: joiner.signer }));
    return phone.session.admitAndGrant(text);
  }

  const before = await step("the admin admits a second member", async () => {
    const phone = await openPhone({ group: { admin, members: [], space, thread } });
    try {
      const admitted = await admit(phone, second);
      expect(admitted.ok, `admission refused: ${JSON.stringify(admitted)}`);
      return { space: phone.store.profile(space.replica)!.frames, thread: phone.threadProfile().frames };
    } finally {
      await phone.close();
    }
  });
  expect(!judgedMember(space.frames, second), "the second key is a judged member before admission (vacuous)");
  expect(judgedMember(before.space, second), "the admission did not make the second key a judged Space member");
  expect(generalGrant(before.thread, second), "the admitted member holds no live General grant");

  // General's moderator: the judged holder is the one-shot root T; the starting phone's all-ops grant from T does
  // not make it the holder. An admitted member's live General grant still posts.
  const threadDecoders = treehouseCommandDecoders("Treehouse.Thread");
  const threadVerdict = (frames: CarrierOpFrame[], id: string) => {
    const observed = observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps(frames, {}, threadDecoders));
    if (!(observed.order as readonly string[]).includes(id)) return "not_in_judged_order";
    return (observed.quarantineReasons as Map<string, string>).get(id) ?? null;
  };
  const generalModerator = (observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps(demo.thread, {}, threadDecoders)).state as
    { moderator?: string | null }).moderator ?? null;
  expect(generalModerator === demo.threadRoot, `General's judged moderator is ${generalModerator}, not the root T`);
  const starterGeneral = liveGeneral(demo.thread, admin);
  expect(starterGeneral.length === 1 && starterGeneral[0]!.roles.includes("moderator"), "the starting key holds no live General moderator grant (vacuous)");
  const archive = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: thread.replica, deps: heads(demo.thread),
    signer: admin.signer, capId: starterGeneral[0]!.id, command: { command: "archive_thread" } });
  const archiveVerdict = threadVerdict([...demo.thread, archive], archive.id);
  console.log(`  General moderator = T; the starting key's archive_thread under its grant from T: ${archiveVerdict ?? "honored"}`);
  expect(archiveVerdict === "not_holder", `expected not_holder for the starting key's archive_thread, got ${archiveVerdict}`);
  const firstGrant = liveGeneral(before.thread, second);
  expect(firstGrant.length === 1 && firstGrant[0]!.parent_id === starterGeneral[0]!.id &&
    JSON.stringify([...firstGrant[0]!.ops].sort()) === JSON.stringify(["author_edit", "author_tombstone", "post"]),
    `the first admission's General grant is not the member grant chained from the starting key's grant: ${JSON.stringify(firstGrant)}`);
  const memberPost = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: thread.replica, deps: heads(before.thread),
    signer: second.signer, capId: liveGeneral(before.thread, second)[0]!.id, command: { command: "post", text: "still here" } });
  const postVerdict = threadVerdict([...before.thread, memberPost], memberPost.id);
  console.log(`  admitted member's General post under its member grant: ${postVerdict ?? "honored"}`);
  expect(postVerdict === null, `expected the admitted member's post to be honored, got ${postVerdict}`);
  expect(spaceGrants(before.space, admin) >= 1, "the Space delegation count sees no delegation for the admin key (vacuous)");
  expect(spaceDelegationIds(before.space) === spaceDelegationIds(space.frames), "admission changed the Space delegation set");
  console.log("  admitted member: judged Space member, live General member grant, Space delegation set unchanged");

  const transfer = await step("ordinary transfer of admin to the admitted member, signed by the living admin", async () => {
    const parent = carrierDelegationsFromFrames([before.space[0]!])[0]!;
    return (await authorTreehouseRoleTransfer({ replica: space.replica, deps: heads(before.space), signer: admin.signer, parent,
      recipient: second.pubkey, action: "transfer_admin" })).frame;
  });
  const after = { space: [...before.space, transfer], thread: before.thread };
  expect(spaceGrants(after.space, second) === 1, "the transfer did not give the second member a Space delegation");

  const secondGeneral = liveGeneral(after.thread, second);
  expect(secondGeneral.length === 1, `expected one live General grant for the second admin, found ${secondGeneral.length}`);
  let chainedThread: CarrierOpFrame[] = [];
  // Second case: the history from before the second admin's own admission, so it holds no General grant to pass on.
  // Third case: the recipient already holds a live General grant (from the first run) while the Space has not
  // admitted it, so no new grant is needed.
  const cases = [
    { label: "holding a General grant", chained: true, seeded: false },
    { label: "holding no General grant", chained: false, seeded: false },
    { label: "recipient already holds a live General grant", chained: false, seeded: true },
  ];
  for (const { label, chained, seeded } of cases) {
    await step(`the second admin admits a fresh member, ${label}`, async () => {
      const threadFrames = seeded ? chainedThread : chained ? after.thread : thread.frames;
      if (!chained && !seeded) expect(!generalGrant(threadFrames, second), "the second admin already holds a General grant (vacuous)");
      if (seeded) {
        expect(generalGrant(threadFrames, fresh), "the seeded recipient holds no live General grant (vacuous)");
        expect(!judgedMember(after.space, fresh), "the seeded recipient is already a judged Space member (vacuous)");
      }
      const phone = await openPhone({ group: { admin: second, members: [], space: { ...space, frames: after.space },
        thread: { ...thread, frames: threadFrames } } });
      try {
        const signsBefore = phone.signs.count;
        const admitted = await admit(phone, fresh);
        console.log(`  ${label}: ${admitted.ok ? `admitted, ${admitted.value.grants.length} General grant` : admitted.reason}`);
        const spaceAfter = phone.store.profile(space.replica)!.frames;
        expect(spaceDelegationIds(spaceAfter) === spaceDelegationIds(after.space), "this admission changed the Space delegation set");
        if (chained) {
          expect(admitted.ok && admitted.value.grants.length === 1, `expected an admission with one chained grant: ${JSON.stringify(admitted)}`);
          expect(judgedMember(spaceAfter, fresh), "the chained admission did not make the fresh key a judged Space member");
          chainedThread = phone.threadProfile().frames;
          const freshGeneral = liveGeneral(chainedThread, fresh);
          expect(freshGeneral.length === 1, `expected one live General grant for the fresh member, found ${freshGeneral.length}`);
          expect(freshGeneral[0]!.parent_id === secondGeneral[0]!.id, "the fresh grant is not chained from the second admin's General grant");
          expect(JSON.stringify([...freshGeneral[0]!.ops].sort()) === JSON.stringify([...secondGeneral[0]!.ops].sort()),
            `the fresh grant's ops ${freshGeneral[0]!.ops} differ from its parent's ${secondGeneral[0]!.ops}`);
          console.log(`  chained grant parent = second admin's General grant; ops ${freshGeneral[0]!.ops.join(",")}`);
        } else if (seeded) {
          expect(admitted.ok && admitted.value.admit !== null && admitted.value.grants.length === 0,
            `expected an admission with no new General grant: ${JSON.stringify(admitted)}`);
          expect(judgedMember(spaceAfter, fresh), "the seeded admission did not make the fresh key a judged Space member");
        } else {
          expect(!admitted.ok && admitted.reason === "thread_key_unavailable", `expected thread_key_unavailable: ${JSON.stringify(admitted)}`);
          expect(phone.signs.count === signsBefore + 1, "only the invitation may be signed before the refusal");
          expect(!judgedMember(spaceAfter, fresh), "a refused admission made the fresh key a judged Space member");
        }
      } finally {
        await phone.close();
      }
    });
  }
  console.log("PROBE_OK E: an admitted member made admin issues a new General grant chained from its own, and none when it holds none; a recipient already holding one is admitted with no new grant");
}

(scenario === "E" ? scenarioE() : main()).catch((error: unknown) => {
  console.error(`PROBE_FAIL ${scenario} at step "${current}": ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
