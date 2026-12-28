import { createHash, createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorCarrierOp,
  frontier,
  materialize,
  decodeCarrierOpFrame,
  verifyCarrierOp,
  authorAndPersistTownshipCommand,
  authorAndPersistTownshipDelegation,
  canonicalBytesForCarrierOp,
  canonicalBytesForWitnessedBeaconClaim,
  analyzeAuthority,
  createWitnessedBeaconClaim,
  authorCarrierDelegation,
  authorTownshipGenesis,
  authorTownshipDelegation,
  authorTownshipCommand,
  authorTownshipCommandFromLog,
  authorTownshipRevocation,
  bindTownshipReplica,
  canonicalBytesForCarrierDelegation,
  canonicalOrder,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  createJsonCarrierFrameStore,
  createJsonLocalOpLogStore,
  index,
  selectTownshipCapId,
  townshipCapTerm,
  townshipCommandBody,
  townshipGenesisBody,
  townshipReplicaCommitment,
  townshipRevokeBody,
} from "../src/index";
import type { CarrierOpFrame, CarrierTerm, ReplicaSchema, WitnessedBeaconClaimEvidence } from "../src/index";

const here = dirname(fileURLToPath(import.meta.url));
const vector = JSON.parse(
  readFileSync(join(here, "vectors", "township_carrier_w1.json"), "utf8"),
) as TownshipCarrierVector;

let failures = 0;

function check(name: string, got: unknown, want: unknown) {
  const ok = isDeepStrictEqual(got, want);
  if (!ok) failures++;
  const tag = ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m";
  console.log(`  ${tag} ${name}`);
  if (!ok) {
    console.log(`       got : ${JSON.stringify(got)}`);
    console.log(`       want: ${JSON.stringify(want)}`);
  }
}

interface TownshipCarrierVector {
  scenario: string;
  schema: ReplicaSchema;
  replica: string;
  realmByPubkey: Record<string, string>;
  client: { realm: string; sessionSeed: string };
  clientBaseCarrierOps: CarrierOpFrame[];
  clientDivergedCarrierOps: CarrierOpFrame[];
  authorityRevocation: {
    delegationId: string;
    preRevokeCommandId: string;
    revokeOp: CarrierOpFrame;
    revokedCommandOp: CarrierOpFrame;
    authorityQuarantine: [string, string][];
    stateB64: string;
    opIds: string[];
  };
  authorityBadRevocation: {
    delegationId: string;
    revokeOp: CarrierOpFrame;
    postRevokeCommandOp: CarrierOpFrame;
    authorityQuarantine: [string, string][];
    stateB64: string;
    opIds: string[];
  };
}

class MemoryKeyValueStore {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

console.log(`\n▸ ${vector.scenario} Township command authoring`);

for (const rootKey of [
  `${vector.clientBaseCarrierOps[0]!.author}\n`,
  vector.clientBaseCarrierOps[0]!.author.replace(/=+$/, ""),
  Buffer.alloc(31, 1).toString("base64"),
  new Uint8Array(33),
]) {
  let refused = false;
  try {
    await bindTownshipReplica("replica:matter:strict-root", rootKey);
  } catch {
    refused = true;
  }
  check("replica binding refuses non-canonical or incorrectly sized root keys", refused, true);
}

check("set_title body", townshipCommandBody({ command: "set_title", text: "Road diet" }), commandBody("set_title", "Road diet"));
check(
  "set_summary body",
  townshipCommandBody({ command: "set_summary", text: "Needs traffic study" }),
  commandBody("set_summary", "Needs traffic study"),
);
check("post body", townshipCommandBody({ command: "post", text: "resident: posted while offline" }), commandBody("post", "resident: posted while offline"));
check("admit body", townshipCommandBody({ command: "admit", member: "resident" }), commandBody("admit", "resident"));
check(
  "remove_member body",
  townshipCommandBody({ command: "remove_member", member: "resident" }),
  commandBody("remove_member", "resident"),
);
check("close_matter body", townshipCommandBody({ command: "close_matter" }), commandBody("close_matter"));
check("reopen_matter body", townshipCommandBody({ command: "reopen_matter" }), commandBody("reopen_matter"));

const residentAuthor = seededEd25519Identity(`${vector.client.sessionSeed}:${vector.client.realm}`);
const clerkAuthor = seededEd25519Identity(`${vector.client.sessionSeed}:clerk`);
const evilAuthor = seededEd25519Identity(`${vector.client.sessionSeed}:evil`);
const delegations = carrierDelegationsFromFrames(vector.clientDivergedCarrierOps);

const genesisFixture = vector.clientBaseCarrierOps.find((frame) => authorityCommandName(frame) === "genesis");
if (!genesisFixture) throw new Error("missing genesis fixture frame");
const genesisDelegation = carrierDelegationsFromFrames([genesisFixture])[0];
if (!genesisDelegation) throw new Error("missing genesis fixture delegation");
const unboundReplica = genesisFixture.replica.split("#root:")[0]!;
check("bound Township replica id", await bindTownshipReplica(unboundReplica, clerkAuthor.publicKey), genesisFixture.replica);

for (const replica of ["town#root:", "town#root:attacker", `${genesisFixture.replica}#root:again`, `${genesisFixture.replica}\n`]) {
  check("root parser refuses malformed marker", townshipReplicaCommitment(replica), null);
  let refused = false;
  try { await bindTownshipReplica(replica, clerkAuthor.publicKey); } catch { refused = true; }
  check("direct binding refuses existing marker", refused, true);

  const delegation = await authorCarrierDelegation({
    replica, audiencePubkey: clerkAuthor.publicKey, ops: ["post"], roles: ["clerk"],
    parentId: null, signer: clerkAuthor,
  });
  const frame = await authorCarrierOp({
    replica, deps: [], kind: "authority", body: townshipGenesisBody(delegation),
    cap: ["nil"], signer: clerkAuthor,
  });
  const analysis = authorityForFrames([frame]);
  check("malformed marker cannot select root", analysis.security.root, null);
  check("malformed marker cannot assign role", analysis.acquiresByRole.get("clerk")?.length ?? 0, 0);
  check("malformed marker retains genesis refusal", analysis.quarantineReasons.get(frame.id), "impostor_genesis");
}

let directRebindRefused = false;
try { await bindTownshipReplica(genesisFixture.replica, clerkAuthor.publicKey); } catch { directRebindRefused = true; }
check("direct binding refuses a canonical already-bound name", directRebindRefused, true);

const legacyDelegation = await authorCarrierDelegation({
  replica: "legacy:thread", audiencePubkey: clerkAuthor.publicKey, ops: ["post"], roles: ["clerk"],
  parentId: null, signer: clerkAuthor,
});
const legacyGenesis = await authorCarrierOp({
  replica: "legacy:thread", deps: [], kind: "authority", body: townshipGenesisBody(legacyDelegation),
  cap: ["nil"], signer: clerkAuthor,
});
check("marker-free legacy roots remain accepted", authorityForFrames([legacyGenesis]).security.root?.pubkey, clerkAuthor.publicKeyBase64);

const authoredGenesis = await authorTownshipGenesis({
  replica: unboundReplica,
  ops: genesisDelegation.ops,
  roles: genesisDelegation.roles,
  live: genesisDelegation.live,
  policies: {
    clerk: {
      successorPubkey: residentAuthor.publicKey,
      dormantTicks: 3,
    },
  },
  signer: clerkAuthor,
});
check("authored root-bound genesis frame", authoredGenesis, genesisFixture);

let wrongRootRefused = false;
try { await authorTownshipGenesis({
  replica: genesisFixture.replica,
  ops: ["post"],
  roles: ["clerk"],
  live: true,
  signer: evilAuthor,
}); } catch { wrongRootRefused = true; }
check("high-level genesis authoring refuses a mismatched bound root", wrongRootRefused, true);

const impostorDelegation = await authorCarrierDelegation({
  replica: genesisFixture.replica, audiencePubkey: evilAuthor.publicKey,
  ops: ["post"], roles: ["clerk"], live: true, parentId: null, signer: evilAuthor,
});
const forgedGenesis = await authorCarrierOp({
  replica: genesisFixture.replica, deps: [], kind: "authority", body: townshipGenesisBody(impostorDelegation),
  cap: ["nil"], signer: evilAuthor,
});
const forgedDelegation = carrierDelegationsFromFrames([forgedGenesis])[0];
if (!forgedDelegation) throw new Error("missing forged genesis delegation");
check("forged genesis keeps honest root-bound replica", forgedGenesis.replica, genesisFixture.replica);
check("forged genesis is self-issued", forgedDelegation.issuer, forgedDelegation.audience);
check("forged genesis root differs from bound root", forgedDelegation.audience === genesisDelegation.audience, false);
check("signed impostor genesis remains semantically refused", authorityForFrames([forgedGenesis]).quarantineReasons.get(forgedGenesis.id), "impostor_genesis");

const laterDraft = await authorTownshipGenesis({
  replica: authoredGenesis.replica, ops: genesisDelegation.ops, roles: genesisDelegation.roles,
  live: genesisDelegation.live,
  policies: { clerk: { successorPubkey: residentAuthor.publicKey, dormantTicks: 5 } },
  signer: clerkAuthor,
});
const laterGenesis = await authorCarrierOp({
  replica: laterDraft.replica, deps: [authoredGenesis.id], kind: "authority", body: laterDraft.body,
  cap: ["nil"], signer: clerkAuthor,
});
const twoGenesisFrames = [authoredGenesis, laterGenesis];
const twoGenesisAnalysis = authorityForFrames(twoGenesisFrames);
check("later genesis keeps the exact bound replica", laterGenesis.replica, authoredGenesis.replica);
check("later genesis retains both distinct root records", new Set(twoGenesisFrames.map((frame) => frame.id)).size, 2);
check("both valid root records remain honored", twoGenesisFrames.some((frame) => twoGenesisAnalysis.quarantineReasons.has(frame.id)), false);
const laterPolicy = twoGenesisAnalysis.policiesByRole.get("clerk");
check("later genesis updates the policy", laterPolicy && "dormantTicks" in laterPolicy ? laterPolicy.dormantTicks : undefined, 5n);

const grantFixture = vector.clientDivergedCarrierOps.find((frame) => authorityCommandName(frame) === "grant");
if (!grantFixture) throw new Error("missing resident grant fixture frame");
const grantDelegation = carrierDelegationsFromFrames([grantFixture])[0];
if (!grantDelegation) throw new Error("missing resident grant fixture delegation");
const capId = grantDelegation.id;

// Signed wrong-arity beacons are retained evidence, with no epoch or lease effect.
const leasedCore = { ...grantDelegation, expires_epoch: 3 };
const leasedBytes = canonicalBytesForCarrierDelegation(leasedCore);
const wrongArityLeasedDelegation = {
  ...leasedCore,
  id: createHash("sha256").update(leasedBytes).digest("base64url"),
  sig: Buffer.from(clerkAuthor.sign(leasedBytes)).toString("base64"),
};
const leasedGrant = await authorCarrierOp({
  replica: authoredGenesis.replica, deps: [authoredGenesis.id], kind: "authority",
  body: ["tuple", [["atom", "grant"], ["delegation", wrongArityLeasedDelegation]]],
  cap: ["nil"], signer: clerkAuthor,
});
const wrongArityBeacon = await authorCarrierOp({
  replica: authoredGenesis.replica, deps: [leasedGrant.id], kind: "authority",
  body: ["tuple", [["atom", "beacon"], ["int", 9], ["nil"], ["nil"]]],
  cap: ["nil"], signer: clerkAuthor,
});
const liveLeasePost = await authorTownshipCommand({
  replica: authoredGenesis.replica, deps: [wrongArityBeacon.id],
  command: { command: "post", text: "lease remains live" },
  capId: wrongArityLeasedDelegation.id, signer: residentAuthor,
});
const wrongArityFrames = [authoredGenesis, leasedGrant, wrongArityBeacon, liveLeasePost];
const wrongArityOps = carrierOpsToSemanticOps(wrongArityFrames, vector.realmByPubkey);
const wrongArityState = materialize(vector.schema, wrongArityOps);
check("signed four-field beacon remains stored", wrongArityOps.some((op) => op.id === wrongArityBeacon.id), true);
check("signed four-field beacon remains unquarantined", wrongArityState.quarantineReasons.has(wrongArityBeacon.id), false);
check("signed four-field beacon adds no epoch", authorityForFrames(wrongArityFrames).security.validBeacons, []);
check("signed four-field beacon cannot lapse the leased post", wrongArityState.quarantineReasons.has(liveLeasePost.id), false);
check("post after four-field beacon stays materialized", wrongArityState.state.posts, ["lease remains live"]);

const legacyBeacon = await authorCarrierOp({
  replica: authoredGenesis.replica, deps: [liveLeasePost.id], kind: "authority",
  body: ["tuple", [["atom", "beacon"], ["int", 9]]], cap: ["nil"], signer: clerkAuthor,
});
const lapsedLeasePost = await authorTownshipCommand({
  replica: authoredGenesis.replica, deps: [legacyBeacon.id],
  command: { command: "post", text: "lease now lapsed" },
  capId: wrongArityLeasedDelegation.id, signer: residentAuthor,
});
const legacyBeaconFrames = [...wrongArityFrames, legacyBeacon, lapsedLeasePost];
const legacyBeaconState = materialize(vector.schema, carrierOpsToSemanticOps(legacyBeaconFrames, vector.realmByPubkey));
check("two-field beacon advances the epoch", authorityForFrames(legacyBeaconFrames).security.validBeacons, [{ opId: legacyBeacon.id, epoch: 9 }]);
check("two-field beacon still lapses the leased post", legacyBeaconState.quarantineReasons.get(lapsedLeasePost.id), "lease_expired");
check("two-field beacon preserves the earlier causal post", legacyBeaconState.state.posts, ["lease remains live"]);

check("delegation cap term", townshipCapTerm(capId), ["bin", textBase64(capId)]);
check("missing cap term", townshipCapTerm(null), ["nil"]);
check("carrier delegation ids from frames", delegations.map((delegation) => delegation.id), [
  genesisDelegation.id,
  grantDelegation.id,
]);

const authoredResidentDelegation = await authorCarrierDelegation({
  replica: grantDelegation.replica,
  audiencePubkey: residentAuthor.publicKey,
  parentId: grantDelegation.parent_id,
  ops: grantDelegation.ops,
  roles: grantDelegation.roles,
  live: grantDelegation.live,
  signer: clerkAuthor,
});
check("authored resident delegation", authoredResidentDelegation, grantDelegation);

const authoredResidentGrant = await authorTownshipDelegation({
  replica: grantFixture.replica,
  deps: grantFixture.deps,
  audiencePubkey: residentAuthor.publicKey,
  parentId: grantDelegation.parent_id,
  ops: grantDelegation.ops,
  roles: grantDelegation.roles,
  live: grantDelegation.live,
  signer: clerkAuthor,
});
check("authored resident grant frame", authoredResidentGrant, grantFixture);

check(
  "resident post cap id",
  selectTownshipCapId({ command: "post", text: "resident: posted while offline" }, delegations, residentAuthor.publicKeyBase64),
  capId,
);
check(
  "resident close_matter cap id",
  selectTownshipCapId({ command: "close_matter" }, delegations, residentAuthor.publicKeyBase64),
  null,
);
check(
  "clerk close_matter cap id",
  selectTownshipCapId({ command: "close_matter" }, delegations, clerkAuthor.publicKeyBase64),
  genesisDelegation.id,
);

const residentPostCommand = { command: "post", text: "resident: posted while offline" } as const;
const postFixture = vector.clientDivergedCarrierOps.find(
  (frame) =>
    frame.kind === "command" &&
    frame.author === residentAuthor.publicKeyBase64 &&
    isDeepStrictEqual(frame.body, townshipCommandBody(residentPostCommand)),
);
if (!postFixture) throw new Error("missing resident post fixture frame");
const issuedResidentPostCapId = selectTownshipCapId(
  residentPostCommand,
  carrierDelegationsFromFrames([authoredResidentGrant]),
  residentAuthor.publicKeyBase64,
);
check("issued resident post cap id", issuedResidentPostCapId, capId);

const authoredPostWithIssuedCap = await authorTownshipCommand({
  replica: postFixture.replica,
  deps: postFixture.deps,
  command: residentPostCommand,
  capId: issuedResidentPostCapId,
  signer: residentAuthor,
});
check("authored resident post frame with issued cap", authoredPostWithIssuedCap, postFixture);

const authoredPostFrame = await authorTownshipCommand({
  replica: postFixture.replica,
  deps: postFixture.deps,
  command: residentPostCommand,
  capId,
  signer: residentAuthor,
});
check("authored resident post frame", authoredPostFrame, postFixture);

async function refusesIllFormedText(author: () => unknown): Promise<boolean> {
  try { await author(); } catch (error) { return /well-formed UTF-16/.test(String(error)); }
  return false;
}
for (const [name, command] of [
  ["lone high surrogate post", { command: "post", text: "lone \uD800 high" }],
  ["lone low surrogate title", { command: "set_title", text: "lone \uDC00 low" }],
  ["trailing lone surrogate member in arg list", { command: "admit", member: "resident:\uDBFF" }],
  ["reversed surrogate pair summary", { command: "set_summary", text: "\uDC00\uD800" }],
] as const) {
  check(`${name} is refused before signing`, await refusesIllFormedText(() => authorTownshipCommand({
    replica: postFixture.replica, deps: postFixture.deps, command, capId, signer: residentAuthor,
  })), true);
}
check("lone surrogate cap id is refused", await refusesIllFormedText(() => townshipCapTerm("cap:\uD800")), true);
check("lone surrogate revoke id is refused", await refusesIllFormedText(() => townshipRevokeBody("\uDFFF")), true);
check(
  "well-formed astral text still encodes as UTF-8",
  townshipCommandBody({ command: "post", text: "tree \u{1F333}" }),
  commandBody("post", "tree \u{1F333}"),
);

const localOpsBeforePost = carrierOpsToSemanticOps(
  vector.clientDivergedCarrierOps.filter((frame) => frame.id !== postFixture.id),
  vector.realmByPubkey,
);
const authoredPostFrameFromLog = await authorTownshipCommandFromLog({
  replica: postFixture.replica,
  localOps: localOpsBeforePost,
  command: residentPostCommand,
  capId,
  signer: residentAuthor,
});
check("authored resident post frame from local log", authoredPostFrameFromLog, postFixture);

check(
  "revoke body",
  townshipRevokeBody(vector.authorityRevocation.delegationId),
  vector.authorityRevocation.revokeOp.body,
);
check("revocation delegates target resident grant", vector.authorityRevocation.delegationId, capId);
check(
  "pre-revoke command stays authorized",
  vector.authorityRevocation.preRevokeCommandId,
  postFixture.id,
);

const authoredRevokeFrame = await authorTownshipRevocation({
  replica: vector.authorityRevocation.revokeOp.replica,
  deps: vector.authorityRevocation.revokeOp.deps,
  delegationId: vector.authorityRevocation.delegationId,
  signer: clerkAuthor,
});
check("authored revocation frame", authoredRevokeFrame, vector.authorityRevocation.revokeOp);

const [authoredRevokeOp] = carrierOpsToSemanticOps([authoredRevokeFrame], vector.realmByPubkey);
if (!authoredRevokeOp) throw new Error("authored revocation did not decode to a semantic op");
check("authored revocation semantic command", authoredRevokeOp.command, `revoke ${vector.authorityRevocation.delegationId}`);

const revokedResidentPostCommand = { command: "post", text: "resident: attempted after revocation" } as const;
const authoredRevokedPostFrame = await authorTownshipCommand({
  replica: vector.authorityRevocation.revokedCommandOp.replica,
  deps: vector.authorityRevocation.revokedCommandOp.deps,
  command: revokedResidentPostCommand,
  capId: vector.authorityRevocation.delegationId,
  signer: residentAuthor,
});
check("authored revoked-cap post frame", authoredRevokedPostFrame, vector.authorityRevocation.revokedCommandOp);
check(
  "revoked-cap post authority quarantine member",
  vector.authorityRevocation.authorityQuarantine.some(
    ([id, reason]) => id === authoredRevokedPostFrame.id && reason === "revoked_capability",
  ),
  true,
);

check(
  "bad revoke body",
  townshipRevokeBody(vector.authorityBadRevocation.delegationId),
  vector.authorityBadRevocation.revokeOp.body,
);
check("bad revocation targets resident grant", vector.authorityBadRevocation.delegationId, capId);

const authoredBadRevokeFrame = await authorTownshipRevocation({
  replica: vector.authorityBadRevocation.revokeOp.replica,
  deps: vector.authorityBadRevocation.revokeOp.deps,
  delegationId: vector.authorityBadRevocation.delegationId,
  signer: residentAuthor,
});
check("authored bad revocation frame", authoredBadRevokeFrame, vector.authorityBadRevocation.revokeOp);

const [authoredBadRevokeOp] = carrierOpsToSemanticOps([authoredBadRevokeFrame], vector.realmByPubkey);
if (!authoredBadRevokeOp) throw new Error("authored bad revocation did not decode to a semantic op");
check("authored bad revocation semantic command", authoredBadRevokeOp.command, `revoke ${vector.authorityBadRevocation.delegationId}`);

const postAfterBadRevokeCommand = { command: "post", text: "resident: post after unauthorized revoke" } as const;
const authoredPostAfterBadRevokeFrame = await authorTownshipCommand({
  replica: vector.authorityBadRevocation.postRevokeCommandOp.replica,
  deps: vector.authorityBadRevocation.postRevokeCommandOp.deps,
  command: postAfterBadRevokeCommand,
  capId: vector.authorityBadRevocation.delegationId,
  signer: residentAuthor,
});
check(
  "authored post after bad revoke frame",
  authoredPostAfterBadRevokeFrame,
  vector.authorityBadRevocation.postRevokeCommandOp,
);
check(
  "bad revoke authority quarantine member",
  vector.authorityBadRevocation.authorityQuarantine.some(
    ([id, reason]) => id === authoredBadRevokeFrame.id && reason === "unauthorized_revoke",
  ),
  true,
);
check(
  "post after bad revoke stays authorized",
  vector.authorityBadRevocation.authorityQuarantine.some(([id]) => id === authoredPostAfterBadRevokeFrame.id),
  false,
);

const persistedStore = createJsonLocalOpLogStore(new MemoryKeyValueStore(), "township:resident");
await persistedStore.save(localOpsBeforePost);
check("persisted local log roundtrip", await persistedStore.load(), localOpsBeforePost);

const authoredPostFrameFromPersistedLog = await authorTownshipCommandFromLog({
  replica: postFixture.replica,
  localOps: await persistedStore.load(),
  command: residentPostCommand,
  capId,
  signer: residentAuthor,
});
check("authored resident post frame from persisted local log", authoredPostFrameFromPersistedLog, postFixture);

const carrierFrameStore = createJsonCarrierFrameStore(new MemoryKeyValueStore(), "township:resident:frames");
await carrierFrameStore.save(vector.clientDivergedCarrierOps.filter((frame) => frame.id !== postFixture.id));
await carrierFrameStore.append(authoredPostFrameFromPersistedLog);
await carrierFrameStore.append(authoredPostFrameFromPersistedLog);
check("persisted carrier frame outbox is idempotent", await carrierFrameStore.load(), vector.clientDivergedCarrierOps);

const workflowLocalLog = createJsonLocalOpLogStore(new MemoryKeyValueStore(), "township:workflow:ops");
await workflowLocalLog.save(localOpsBeforePost);
const workflowFrameStore = createJsonCarrierFrameStore(new MemoryKeyValueStore(), "township:workflow:frames");
await workflowFrameStore.save(vector.clientDivergedCarrierOps.filter((frame) => frame.id !== postFixture.id));
const workflowPost = await authorAndPersistTownshipCommand({
  replica: postFixture.replica,
  command: residentPostCommand,
  signer: residentAuthor,
  localLog: workflowLocalLog,
  carrierFrames: workflowFrameStore,
  realmByPubkey: vector.realmByPubkey,
});
check("author-and-persist cap id", workflowPost.capId, capId);
check("author-and-persist frame", workflowPost.frame, postFixture);
check("author-and-persist op id", workflowPost.op.id, postFixture.id);
check("author-and-persist local log ids", (await workflowLocalLog.load()).map((op) => op.id), vector.clientDivergedCarrierOps.map((frame) => frame.id));
check("author-and-persist frame outbox", await workflowFrameStore.load(), vector.clientDivergedCarrierOps);

let rejectedMissingCap = false;
try {
  await authorAndPersistTownshipCommand({
    replica: postFixture.replica,
    command: { command: "close_matter" },
    signer: residentAuthor,
    localLog: workflowLocalLog,
    carrierFrames: workflowFrameStore,
    realmByPubkey: vector.realmByPubkey,
  });
} catch (error) {
  rejectedMissingCap = error instanceof Error && error.message === "no local delegation authorizes close_matter";
}
check("author-and-persist rejects missing cap", rejectedMissingCap, true);

await persistedStore.append(carrierOpsToSemanticOps([postFixture], vector.realmByPubkey)[0]!);
await persistedStore.append(carrierOpsToSemanticOps([postFixture], vector.realmByPubkey)[0]!);
check("persisted local log append is idempotent", (await persistedStore.load()).map((op) => op.id), vector.clientDivergedCarrierOps.map((frame) => frame.id));

// Plan 179: authoring must reproduce BEAM bytes, not merely replay its frames.
const beaconVector = JSON.parse(
  readFileSync(
    join(here, "vectors", "township_beacon_witnessed_advance.json"),
    "utf8",
  ),
) as {
  schema: ReplicaSchema;
  replica: string;
  realmByPubkey: Record<string, string>;
  oracleCarrierOps: CarrierOpFrame[];
  capabilityCase: {
    founderSeed: string;
    genesisOperationId: string;
    beaconOperationId: string;
    claimPreimageHex: string;
    genesisCanonicalHex: string;
  };
};
const beaconFounder = seededEd25519Identity(
  beaconVector.capabilityCase.founderSeed,
);
const beaconGenesis = beaconVector.oracleCarrierOps.find(
  (frame) => frame.id === beaconVector.capabilityCase.genesisOperationId,
)!;
const beaconGenesisDelegation = carrierDelegationsFromFrames([
  beaconGenesis,
])[0]!;
const witnessKeys = ["w0", "w1", "w2", "w3"].map(
  (realm) =>
    Object.entries(beaconVector.realmByPubkey).find(
      ([, value]) => value === realm,
    )![0],
);
const authoredBeaconGenesis = await authorTownshipGenesis({
  replica: beaconVector.replica,
  ops: beaconGenesisDelegation.ops,
  roles: beaconGenesisDelegation.roles,
  live: beaconGenesisDelegation.live,
  signer: beaconFounder,
  policies: {
    __beacon__: {
      mode: "witnessed",
      version: 1,
      witnesses: witnessKeys,
      threshold: 2,
      maxEpochStep: 10,
    },
  },
});
check(
  "beacon policy genesis canonical bytes equal BEAM",
  Buffer.from(canonicalBytesForCarrierOp(authoredBeaconGenesis)).toString(
    "hex",
  ),
  beaconVector.capabilityCase.genesisCanonicalHex,
);
check(
  "beacon policy genesis id and signature equal BEAM",
  [authoredBeaconGenesis.id, authoredBeaconGenesis.sig],
  [beaconGenesis.id, beaconGenesis.sig],
);
const beaconOp = carrierOpsToSemanticOps(
  beaconVector.oracleCarrierOps,
  beaconVector.realmByPubkey,
).find((op) => op.id === beaconVector.capabilityCase.beaconOperationId)!;
if (beaconOp.authority?.type !== "beacon" || !beaconOp.authority.certificate)
  throw new Error("missing beacon claim");
check(
  "witnessed beacon claim preimage equals BEAM",
  Buffer.from(
    canonicalBytesForWitnessedBeaconClaim(beaconOp.authority.certificate.claim),
  ).toString("hex"),
  beaconVector.capabilityCase.claimPreimageHex,
);
const leasedFrame = beaconVector.oracleCarrierOps.find(
  (frame) => authorityCommandName(frame) === "grant",
)!;
const leasedDelegation = carrierDelegationsFromFrames([leasedFrame])[0]!;
const authoredLeased = await authorCarrierDelegation({
  replica: leasedDelegation.replica,
  audiencePubkey: leasedDelegation.audience,
  parentId: leasedDelegation.parent_id,
  ops: leasedDelegation.ops,
  roles: leasedDelegation.roles,
  live: leasedDelegation.live,
  expiresEpoch: 3,
  signer: beaconFounder,
});
check(
  "leased authoring preserves the v3 epoch",
  authoredLeased.expires_epoch,
  3,
);
check(
  "leased authoring canonical bytes equal BEAM",
  Buffer.from(canonicalBytesForCarrierDelegation(authoredLeased)).toString(
    "hex",
  ),
  Buffer.from(canonicalBytesForCarrierDelegation(leasedDelegation)).toString(
    "hex",
  ),
);
check(
  "leased authoring id and signature equal BEAM",
  [authoredLeased.id, authoredLeased.sig],
  [leasedDelegation.id, leasedDelegation.sig],
);
const leaseStorage = new MemoryKeyValueStore();
const leaseLocalLog = createJsonLocalOpLogStore(leaseStorage, "lease-local");
const leaseFrames = createJsonCarrierFrameStore(leaseStorage, "lease-frames");
await leaseFrames.save([beaconGenesis]);
await leaseLocalLog.save(
  carrierOpsToSemanticOps([beaconGenesis], beaconVector.realmByPubkey),
);
const persistedLease = await authorAndPersistTownshipDelegation({
  replica: beaconVector.replica,
  audiencePubkey: leasedDelegation.audience,
  parentId: leasedDelegation.parent_id,
  ops: leasedDelegation.ops,
  roles: leasedDelegation.roles,
  live: leasedDelegation.live,
  expiresEpoch: 3,
  signer: beaconFounder,
  localLog: leaseLocalLog,
  carrierFrames: leaseFrames,
  realmByPubkey: beaconVector.realmByPubkey,
});
const restoredLease = carrierDelegationsFromFrames(
  await createJsonCarrierFrameStore(leaseStorage, "lease-frames").load(),
).find((delegation) => delegation.id === persistedLease.delegation.id);
check(
  "leased authoring persistence retains expiresEpoch",
  restoredLease?.expires_epoch,
  3,
);
check(
  "omitted lease preserves existing unleased bytes and signature",
  authoredResidentDelegation,
  grantDelegation,
);

// Hosted R03: automatic parent selection must cover the requested lease.
const leaseIssuer = seededEd25519Identity("township:beacon:resident");
const longerParent = await authorTownshipDelegation({ replica: beaconVector.replica,
  deps: [leasedFrame.id], audiencePubkey: leaseIssuer.publicKey, parentId: leasedDelegation.parent_id,
  ops: ["post"], expiresEpoch: 9, signer: beaconFounder });
const longerDelegation = carrierDelegationsFromFrames([longerParent])[0]!;
async function reviewLeaseStores(frames: CarrierOpFrame[]) {
  const storage = new MemoryKeyValueStore();
  const localLog = createJsonLocalOpLogStore(storage, "local");
  const carrierFrames = createJsonCarrierFrameStore(storage, "frames");
  await localLog.save(carrierOpsToSemanticOps(frames, beaconVector.realmByPubkey));
  await carrierFrames.save(frames);
  return { localLog, carrierFrames };
}
const parentFrames = [beaconGenesis, leasedFrame, longerParent];
const parentStores = await reviewLeaseStores(parentFrames);
const selectedLease = await authorAndPersistTownshipDelegation({ replica: beaconVector.replica,
  audiencePubkey: witnessKeys[0]!, ops: ["post"], expiresEpoch: 8, signer: leaseIssuer,
  ...parentStores, realmByPubkey: beaconVector.realmByPubkey });
check("automatic lease parent skips an earlier inadequate lease", selectedLease.parentId, longerDelegation.id);
check("automatically selected lease remains semantically valid", materialize(beaconVector.schema,
  await parentStores.localLog.load()).quarantine.includes(selectedLease.op.id), false);
for (const expiry of [4, undefined]) {
  const stores = await reviewLeaseStores([beaconGenesis, leasedFrame]);
  let refused = false;
  try {
    await authorAndPersistTownshipDelegation({ replica: beaconVector.replica,
      audiencePubkey: witnessKeys[0]!, ops: ["post"], signer: leaseIssuer,
      ...(expiry === undefined ? {} : { expiresEpoch: expiry }), ...stores,
      realmByPubkey: beaconVector.realmByPubkey });
  } catch (error) { refused = error instanceof Error && error.message === "no local delegation authorizes grant"; }
  check("automatic selection refuses uncovered or unbounded child lease", refused, true);
  check("missing suitable lease parent appends no frame", isDeepStrictEqual(await stores.carrierFrames.load(), [beaconGenesis, leasedFrame]), true);
}
const explicitStores = await reviewLeaseStores([beaconGenesis, leasedFrame]);
const explicitLease = await authorAndPersistTownshipDelegation({ replica: beaconVector.replica,
  audiencePubkey: witnessKeys[0]!, ops: ["post"], expiresEpoch: 8, parentId: leasedDelegation.id,
  signer: leaseIssuer, ...explicitStores, realmByPubkey: beaconVector.realmByPubkey });
check("explicit inadequate parent still reaches the existing judge refusal", materialize(beaconVector.schema,
  await explicitStores.localLog.load()).quarantineReasons.get(explicitLease.op.id), "not_attenuated");

// A two-tip frontier retains delivery order. Witnesses must sign the same sorted
// dependency list that is carried by the final ordinary operation.
const claimWitness = seededEd25519Identity("township:beacon:w0");
const claimWitness2 = seededEd25519Identity("township:beacon:w1");
const tips: CarrierOpFrame[] = [];
for (const text of ["left tip", "right tip"]) tips.push(await authorTownshipCommand({
  replica: beaconVector.replica, deps: [beaconGenesis.id], command: { command: "post", text },
  capId: beaconGenesisDelegation.id, signer: beaconFounder }));
tips.sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const claimFrames = [beaconGenesis, ...tips];
const deliveredDeps = frontier(carrierOpsToSemanticOps(claimFrames, beaconVector.realmByPubkey));
const claim = createWitnessedBeaconClaim(beaconVector.replica, 4, claimWitness.publicKeyBase64, deliveredDeps);
const claimPayload = canonicalBytesForWitnessedBeaconClaim(claim);
const entries = [claimWitness, claimWitness2].sort((a, b) => Buffer.compare(a.publicKey, b.publicKey));
const finalBeacon = await authorCarrierOp({ replica: beaconVector.replica, deps: claim.deps,
  kind: "authority", cap: ["nil"], signer: claimWitness,
  body: beaconClaimBody(claim, entries.map((entry) => ({ witness: entry.publicKeyBase64,
    signature: Buffer.from(entry.sign(claimPayload)).toString("base64") }))) });
check("authored beacon claim uses final canonical dependencies", claim.deps, finalBeacon.deps);
check("witnessed beacon authored from a two-tip frontier is honored", materialize(beaconVector.schema,
  carrierOpsToSemanticOps([...claimFrames, finalBeacon], beaconVector.realmByPubkey)).quarantine.includes(finalBeacon.id), false);

// Hosted fvK0j: only the raw outer dependency list changes; the signed claim is exact.
const rawDuplicateBeacon = { ...finalBeacon, deps: [...finalBeacon.deps].reverse().concat(finalBeacon.deps) };
check("raw duplicate outer deps preserve the original hash and signature", await verifyCarrierOp(rawDuplicateBeacon,
  { verify: async (pub, bytes, signature) => ed25519.verify(signature, bytes, Buffer.from(pub, "base64"), {zip215: false}) }),
  { hash: true, signature: true, valid: true });
check("strict frame decode retains raw duplicate dependencies", decodeCarrierOpFrame(rawDuplicateBeacon), rawDuplicateBeacon);
const rawDuplicateOps = carrierOpsToSemanticOps([...claimFrames, rawDuplicateBeacon], beaconVector.realmByPubkey);
check("semantic projection retains raw duplicate dependencies", rawDuplicateOps.find((op) => op.id === finalBeacon.id)?.deps,
  rawDuplicateBeacon.deps);
for (const delivered of [rawDuplicateOps, [...rawDuplicateOps].reverse()]) {
  check("authentic raw duplicate dependencies preserve witnessed admission", materialize(beaconVector.schema, delivered)
    .quarantineReasons.get(finalBeacon.id), undefined);
}
const rawDuplicatePost = await authorTownshipCommand({ replica: beaconVector.replica,
  deps: [rawDuplicateBeacon.id, leasedFrame.id], command: { command: "post", text: "raw duplicate lease lapse" },
  capId: leasedDelegation.id, signer: leaseIssuer });
check("authentic raw duplicate beacon still lapses a finite lease", materialize(beaconVector.schema,
  carrierOpsToSemanticOps([...claimFrames, leasedFrame, rawDuplicateBeacon, rawDuplicatePost], beaconVector.realmByPubkey))
  .quarantineReasons.get(rawDuplicatePost.id), "lease_expired");
const receivedDuplicateClaim = { ...claim, deps: [...claim.deps, claim.deps[0]!] };
const receivedDuplicateBeacon = await authorCarrierOp({ replica: beaconVector.replica, deps: claim.deps,
  kind: "authority", cap: ["nil"], signer: claimWitness,
  body: beaconClaimBody(receivedDuplicateClaim, entries.map((entry) => ({ witness: entry.publicKeyBase64,
    signature: Buffer.from(entry.sign(canonicalBytesForWitnessedBeaconClaim(receivedDuplicateClaim))).toString("base64") }))) });
check("actually duplicated received claim remains cryptographically authentic", (await verifyCarrierOp(receivedDuplicateBeacon,
  { verify: async (pub, bytes, signature) => ed25519.verify(signature, bytes, Buffer.from(pub, "base64"), {zip215: false}) })).valid, true);
check("actually duplicated received claim remains unauthorized", materialize(beaconVector.schema,
  carrierOpsToSemanticOps([...claimFrames, receivedDuplicateBeacon], beaconVector.realmByPubkey))
  .quarantineReasons.get(receivedDuplicateBeacon.id), "unauthorized_beacon");

// Fable P2: malformed Tier-A null lease evidence re-encodes as genuinely unleased.
// Public materialization must preserve that existing representation without throwing.
const nullLeaseOps = carrierOpsToSemanticOps([...claimFrames, finalBeacon], beaconVector.realmByPubkey);
const nullLeaseControl = materialize(beaconVector.schema, nullLeaseOps);
const nullLeaseGenesis = nullLeaseOps.find((op) => op.id === beaconGenesis.id)?.authority;
if (nullLeaseGenesis?.type !== "genesis") throw new Error("expected unleased root genesis fixture");
Reflect.set(nullLeaseGenesis.delegation, "expiresEpoch", null);
let nullLeaseError: string | null = null;
let nullLeaseMatches = false;
try { nullLeaseMatches = isDeepStrictEqual(materialize(beaconVector.schema, nullLeaseOps), nullLeaseControl); }
catch (error) { nullLeaseError = error instanceof Error ? error.message : String(error); }
check("null unleased semantic evidence does not throw during public materialization", nullLeaseError, null);
check("null unleased semantic evidence preserves the unleased result", nullLeaseMatches, true);
const nullLeaseWire = structuredClone(beaconGenesis);
if (nullLeaseWire.body[0] !== "tuple") throw new Error("expected genesis tuple fixture");
const nullLeaseWireDelegation = nullLeaseWire.body[1][1];
if (nullLeaseWireDelegation?.[0] !== "delegation") throw new Error("expected genesis delegation fixture");
Reflect.set(nullLeaseWireDelegation[1], "expires_epoch", null);
let nullLeaseWireRefused = false;
try { decodeCarrierOpFrame(nullLeaseWire); } catch { nullLeaseWireRefused = true; }
check("carrier ingress still refuses an explicit null lease field", nullLeaseWireRefused, true);
for (const expiry of [0, 3]) {
  const finiteGrant = await authorTownshipDelegation({ replica: beaconVector.replica,
    deps: [beaconGenesis.id], audiencePubkey: leaseIssuer.publicKey,
    parentId: beaconGenesisDelegation.id, ops: ["post"], expiresEpoch: expiry, signer: beaconFounder });
  const finiteDelegation = carrierDelegationsFromFrames([finiteGrant])[0]!;
  const finitePost = await authorTownshipCommand({ replica: beaconVector.replica,
    deps: [finiteGrant.id, finalBeacon.id], command: { command: "post", text: "finite lease" },
    capId: finiteDelegation.id, signer: leaseIssuer });
  check("explicit zero and finite leases retain their signed epoch", finiteDelegation.expires_epoch, expiry);
  check("explicit zero and finite leases still lapse at an effective epoch four beacon",
    materialize(beaconVector.schema, carrierOpsToSemanticOps([...claimFrames, finiteGrant,
      finalBeacon, finitePost], beaconVector.realmByPubkey)).quarantineReasons.get(finitePost.id), "lease_expired");
}

check("claim construction removes duplicates without mutating caller order",
  createWitnessedBeaconClaim(beaconVector.replica, 4, claimWitness.publicKeyBase64,
    [...deliveredDeps, deliveredDeps[0]!]).deps, finalBeacon.deps);
check("claim constructor leaves original delivered order unchanged", deliveredDeps, tips.map((tip) => tip.id));
const unnormalizedClaim = { ...claim, deps: deliveredDeps };
const unnormalizedBeacon = await authorCarrierOp({ replica: beaconVector.replica, deps: claim.deps,
  kind: "authority", cap: ["nil"], signer: claimWitness,
  body: beaconClaimBody(unnormalizedClaim, entries.map((entry) => ({ witness: entry.publicKeyBase64,
    signature: Buffer.from(entry.sign(canonicalBytesForWitnessedBeaconClaim(unnormalizedClaim))).toString("base64") }))) });
check("received unsorted certificate claim still refuses", materialize(beaconVector.schema,
  carrierOpsToSemanticOps([...claimFrames, unnormalizedBeacon], beaconVector.realmByPubkey))
  .quarantineReasons.get(unnormalizedBeacon.id), "unauthorized_beacon");

const unrelatedIntegerBody: CarrierTerm = ["tuple", [["atom", "genesis"], ["delegation", beaconGenesisDelegation],
  ["map", [[["atom", "admin"], ["int", "9007199254740992"]]]]]];
for (const body of [unrelatedIntegerBody]) {
  const frame = await authorCarrierOp({ replica: beaconVector.replica, deps: [beaconGenesis.id],
    kind: "authority", cap: ["nil"], body, signer: beaconFounder });
  check("an unrelated signed large integer is read, as BEAM reads it", decodeCarrierOpFrame(frame), frame);
  check("a policy value that is not a policy stays inert, as on BEAM",
    carrierOpsToSemanticOps([frame])[0]?.structuralError, undefined);
}

// PR68 fuGvf: canonical high root epochs remain exact causal evidence. These
// two integers collapse to the same Number, so rounded maxima cannot pass.
async function legacyHigh(epoch: string, deps: string[], signer = beaconFounder) {
  return authorCarrierOp({replica: beaconVector.replica, deps, signer, kind: "authority", cap: ["nil"],
    body: ["tuple", [["atom", "beacon"], ["int", epoch]]]});
}
async function witnessedAfter(deps: string[], epoch = 0) {
  const exact = createWitnessedBeaconClaim(beaconVector.replica, epoch, claimWitness.publicKeyBase64, deps);
  const bytes = canonicalBytesForWitnessedBeaconClaim(exact);
  return authorCarrierOp({replica: beaconVector.replica, deps: exact.deps, signer: claimWitness,
    kind: "authority", cap: ["nil"], body: beaconClaimBody(exact, entries.map((entry) => ({
      witness: entry.publicKeyBase64, signature: Buffer.from(entry.sign(bytes)).toString("base64"),
    })))});
}
const highFirst = await legacyHigh("9007199254740992", [leasedFrame.id]);
const highSecond = await legacyHigh("9007199254740993", [highFirst.id]);
const highDescending = await legacyHigh("9007199254740992", [highSecond.id]);
const highWitnessed = await witnessedAfter([highDescending.id]);
const highPost = await authorTownshipCommand({replica: beaconVector.replica, deps: [highWitnessed.id],
  signer: leaseIssuer, capId: leasedDelegation.id, command: {command: "post", text: "high root epoch lapses lease"}});
const highFrames = [beaconGenesis, leasedFrame, highFirst, highSecond, highDescending, highWitnessed, highPost];
for (const frame of [highFirst, highSecond, highDescending]) {
  let decoded: CarrierOpFrame | undefined;
  try { decoded = decodeCarrierOpFrame(frame); } catch { /* the RED assertion below reports refusal */ }
  check("canonical high legacy beacon preserves its exact raw frame", decoded, frame);
  check("canonical high legacy beacon still verifies its original signature", (await verifyCarrierOp(frame,
    {verify: async (author, bytes, signature) => ed25519.verify(signature, bytes, Buffer.from(author, "base64"), {zip215: false})})).valid, true);
}
for (const delivered of [highFrames, [...highFrames].reverse()]) {
  const semantic = carrierOpsToSemanticOps(delivered, beaconVector.realmByPubkey);
  const projected = materialize(beaconVector.schema, semantic);
  const byId = index(semantic), order = canonicalOrder(semantic, byId);
  const security = analyzeAuthority(beaconVector.schema, semantic, new Set(order), order, byId, beaconVector.replica).security;
  check("two distinct high root epochs stay honored exactly", security.validBeacons.map((b) => [b.opId, b.epoch]),
    [[highFirst.id, "9007199254740992"], [highSecond.id, "9007199254740993"]]);
  check("descending high root epoch stays stale", projected.quarantineReasons.get(highDescending.id), "stale_beacon");
  check("low witnessed descendant cannot erase a high root maximum", projected.quarantineReasons.get(highWitnessed.id), "stale_beacon");
  check("valid high root epoch still lapses a numeric lease", projected.quarantineReasons.get(highPost.id), "lease_expired");
}
const outsiderHigh = await legacyHigh("18446744073709551615", [leasedFrame.id], claimWitness);
const afterOutsider = await witnessedAfter([outsiderHigh.id], 4);
const outsiderProjection = materialize(beaconVector.schema,
  carrierOpsToSemanticOps([beaconGenesis, leasedFrame, outsiderHigh, afterOutsider], beaconVector.realmByPubkey));
check("high non-root beacon confers no maximum", outsiderProjection.quarantineReasons.get(outsiderHigh.id), "unauthorized_beacon");
check("witnessed descendant of refused high non-root beacon remains eligible", outsiderProjection.quarantineReasons.has(afterOutsider.id), false);
const concurrentLow = await witnessedAfter([leasedFrame.id], 4);
check("a concurrent low witnessed fork is not a descendant of the high maximum", materialize(beaconVector.schema,
  carrierOpsToSemanticOps([...highFrames, concurrentLow], beaconVector.realmByPubkey)).quarantineReasons.has(concurrentLow.id), false);
const rootCeiling = await legacyHigh("18446744073709551615", [highSecond.id]);
check("canonical uint64 ceiling remains valid only on the root legacy branch", materialize(beaconVector.schema,
  carrierOpsToSemanticOps([beaconGenesis, leasedFrame, highFirst, highSecond, rootCeiling], beaconVector.realmByPubkey))
  .quarantineReasons.has(rootCeiling.id), false);
for (const epoch of [["int", "18446744073709551616"], ["int", "09007199254740992"],
  ["int", "+9007199254740992"], ["int", 9007199254740992]] as CarrierTerm[]) {
  let refused = false;
  const malformed = {...highFirst, body: ["tuple", [["atom", "beacon"], epoch]] as CarrierTerm};
  try { decodeCarrierOpFrame(malformed); } catch { refused = true; }
  check("legacy epoch context preserves strict integer and nested grammar", refused, true);
}
for (const outside of [{...highFirst, kind: "command"},
  {...highFirst, body: ["tuple", [["atom", "beacon"], ["int", "9007199254740992"], ["map", []]]]}]) {
  check("high command and witnessed body epochs are read", decodeCarrierOpFrame(outside), outside);
  check("high command and witnessed body epochs refuse only their own op", materialize(beaconVector.schema,
    carrierOpsToSemanticOps([beaconGenesis, leasedFrame, outside], beaconVector.realmByPubkey)).quarantineReasons.get(outside.id),
    outside.kind === "command" ? "malformed_command" : "malformed_term");
}
const malformedPolicyFrame = structuredClone(beaconGenesis);
if (malformedPolicyFrame.body[0] !== "tuple" || malformedPolicyFrame.body[1][2]?.[0] !== "map") throw new Error("policy fixture");
(malformedPolicyFrame.body[1][2][1][0] as unknown[]).push(["nil"]);
let malformedPolicyRefused = false;
try { decodeCarrierOpFrame(malformedPolicyFrame); } catch { malformedPolicyRefused = true; }
check("contextual policy decode keeps malformed map-pair refusal", malformedPolicyRefused, true);

// Reserved metadata invalidity must stay local to its policy/certificate.
const wideBeaconInteger: CarrierTerm = ["int", "9007199254740992"];
const validPolicyTerm: ["map", [CarrierTerm, CarrierTerm][]] = ["map", [
  [["atom", "mode"], ["atom", "witnessed"]], [["atom", "version"], ["int", 1]],
  [["atom", "witnesses"], ["list", witnessKeys.map((key) => ["bin", key])]],
  [["atom", "threshold"], ["int", 2]], [["atom", "max_epoch_step"], ["int", 10]],
]];
const invalidPolicyTerms: CarrierTerm[] = [
  ["map", [...validPolicyTerm[1], [["atom", "extra"], wideBeaconInteger]]],
  ["map", validPolicyTerm[1].filter(([key]) => key[1] !== "mode").map(([key, value]) =>
    [key, key[1] === "version" ? wideBeaconInteger : value])],
  ["map", [...validPolicyTerm[1], [["atom", "extra"], ["list", [["map", [
    [["atom", "nested"], wideBeaconInteger],
  ]]]]]]],
  wideBeaconInteger,
  ["int", "18446744073709551615"],
  ["tuple", [wideBeaconInteger]],
  ["mapset", [wideBeaconInteger]],
  ["map", [[wideBeaconInteger, ["nil"]]]],
];
for (const [caseIndex, policy] of invalidPolicyTerms.entries()) {
  const frame = await authorCarrierOp({ replica: beaconVector.replica, deps: [beaconGenesis.id],
    signer: beaconFounder, kind: "authority", cap: ["nil"], body: ["tuple", [
      ["atom", "genesis"], ["delegation", beaconGenesisDelegation], ["map", [
        [["atom", "__beacon__"], policy],
        [["atom", "clerk"], ["map", [
          [["atom", "successor"], ["bin", leaseIssuer.publicKeyBase64]],
          [["atom", "dormant_ticks"], ["int", 0]],
        ]]],
      ]],
    ]] });
  await checkMetadataFrame(frame, `invalid policy ${caseIndex}`, undefined);
  const decoded = carrierOpsToSemanticOps([frame], beaconVector.realmByPubkey)[0]!;
  check(`invalid policy ${caseIndex} preserves another valid policy`,
    decoded.authority?.type === "genesis" ? decoded.authority.policies?.clerk?.mode : undefined, "legacy");
}
const validClaimBody = beaconClaimBody(claim, entries.map((entry) => ({ witness: entry.publicKeyBase64,
  signature: Buffer.from(entry.sign(claimPayload)).toString("base64") })));
if (validClaimBody[0] !== "tuple" || validClaimBody[1][2]?.[0] !== "map") throw new Error("claim fixture");
const validCertificate = validClaimBody[1][2];
const rawClaim = validCertificate[1].find(([key]) => key[0] === "atom" && key[1] === "claim")![1];
if (rawClaim[0] !== "map") throw new Error("claim fixture");
const invalidCertificates: CarrierTerm[] = [
  ["map", validCertificate[1].map(([key, value]): [CarrierTerm, CarrierTerm] => [key, key[1] === "claim"
    ? ["map", rawClaim[1].map(([field, fieldValue]): [CarrierTerm, CarrierTerm] => [field, field[1] === "version" ? wideBeaconInteger : fieldValue])]
    : value])],
  ["map", [...validCertificate[1], [["atom", "extra"], ["list", [wideBeaconInteger]]]]],
  ["map", [[["atom", "signatures"], ["list", [wideBeaconInteger]]]]],
  wideBeaconInteger,
];
for (const [caseIndex, certificate] of invalidCertificates.entries()) {
  const frame = await authorCarrierOp({ replica: beaconVector.replica, deps: claim.deps,
    signer: claimWitness, kind: "authority", cap: ["nil"],
    body: ["tuple", [["atom", "beacon"], ["int", claim.epoch], certificate]] });
  await checkMetadataFrame(frame, `invalid certificate ${caseIndex}`, "unauthorized_beacon");
}
const overflowingClaim: CarrierTerm = ["map", [
  ...rawClaim[1].map(([key, value]): [CarrierTerm, CarrierTerm] =>
    [key, key[1] === "epoch" ? wideBeaconInteger : value]),
  [["atom", "extra"], wideBeaconInteger],
]];
const overflowingCertificate: CarrierTerm = ["map", [
  ...validCertificate[1].map(([key, value]): [CarrierTerm, CarrierTerm] =>
    [key, key[1] === "claim" ? overflowingClaim : value]),
  [["atom", "extra"], wideBeaconInteger],
]];
for (const [label, epoch, certificate] of [
  ["direct body epoch", wideBeaconInteger, validCertificate],
  ["direct claim epoch despite extra fields", ["int", claim.epoch], overflowingCertificate],
] as [string, CarrierTerm, CarrierTerm][]) {
  const frame = await authorCarrierOp({ replica: beaconVector.replica, deps: claim.deps,
    signer: claimWitness, kind: "authority", cap: ["nil"],
    body: ["tuple", [["atom", "beacon"], epoch, certificate]] });
  check(`${label} raw bytes remain authentic`, (await verifyCarrierOp(frame, { verify: async (pub, bytes, sig) =>
    ed25519.verify(sig, bytes, Buffer.from(pub, "base64"), { zip215: false }) })).valid, true);
  check(`${label} is read, so only its op is judged`, decodeCarrierOpFrame(frame), frame);
  check(`${label} keeps structural malformed_term`, materialize(beaconVector.schema,
    carrierOpsToSemanticOps([...claimFrames, frame], beaconVector.realmByPubkey)).quarantineReasons.get(frame.id), "malformed_term");
}
const malformedMetadata: unknown[] = [
  ["list", [wideBeaconInteger, ["int", "09007199254740992"]]],
  ["list", [wideBeaconInteger, ["int", "18446744073709551616"]]],
  ["list", [wideBeaconInteger, ["int", 9007199254740992]]],
  ["list", [wideBeaconInteger, ["bin", "%%%"]]],
  ["list", [wideBeaconInteger, ["int", "9007199254740992", "extra"]]],
  ["map", [[["atom", "extra"], wideBeaconInteger, ["nil"]]]],
];
for (const [caseIndex, invalid] of malformedMetadata.entries()) {
  const frame = structuredClone(beaconGenesis);
  if (frame.body[0] !== "tuple") throw new Error("genesis fixture");
  frame.body[1][2] = ["map", [[["atom", "__beacon__"], invalid as CarrierTerm]]];
  let refused = false;
  try { decodeCarrierOpFrame(frame); } catch { refused = true; }
  check(`metadata grammar ${caseIndex} remains strict`, refused, true);
  let ingestRefusal = "";
  try { carrierOpsToSemanticOps([frame]); } catch (error) { ingestRefusal = (error as Error).message; }
  check(`metadata grammar ${caseIndex} refuses direct ingest`, ingestRefusal, "malformed carrier op");
}
async function checkMetadataFrame(frame: CarrierOpFrame, label: string, reason: string | undefined) {
  check(`${label} raw hash and signature`, (await verifyCarrierOp(frame, { verify: async (pub, bytes, sig) =>
    ed25519.verify(sig, bytes, Buffer.from(pub, "base64"), { zip215: false }) })).valid, true);
  let decoded: CarrierOpFrame | undefined;
  try { decoded = decodeCarrierOpFrame(frame); } catch { /* Assertion below records the strict boundary RED. */ }
  check(`${label} strict decoder preserves the original frame`, decoded, frame);
  const ops = carrierOpsToSemanticOps([...claimFrames, frame], beaconVector.realmByPubkey);
  check(`${label} semantic refusal stays local`, materialize(beaconVector.schema, ops).quarantineReasons.get(frame.id), reason);
}

function beaconClaimBody(claim: WitnessedBeaconClaimEvidence,
  signatures: { witness: string; signature: string }[]): CarrierTerm {
  const fields: [CarrierTerm, CarrierTerm][] = [
    [["atom", "version"], ["int", claim.version]], [["atom", "replica"], ["bin", textBase64(claim.replica)]],
    [["atom", "epoch"], ["int", claim.epoch]], [["atom", "author"], ["bin", claim.author]],
    [["atom", "deps"], ["list", claim.deps.map((id) => ["bin", textBase64(id)])]],
  ];
  const signatureTerms: CarrierTerm[] = signatures.map((entry) => ["map", [
    [["atom", "witness"], ["bin", entry.witness]], [["atom", "signature"], ["bin", entry.signature]],
  ]]);
  const certificate: CarrierTerm = ["map", [
    [["atom", "claim"], ["map", fields]], [["atom", "signatures"], ["list", signatureTerms]],
  ]];
  return ["tuple", [["atom", "beacon"], ["int", claim.epoch], certificate]];
}


console.log(
  `\n${failures === 0 ? "\x1b[32m✓ Township authoring checks passed\x1b[0m" : `\x1b[31m✗ ${failures} check(s) failed\x1b[0m`}`,
);
process.exit(failures === 0 ? 0 : 1);

function commandBody(command: string, arg?: string): CarrierTerm {
  const args: CarrierTerm[] = arg === undefined ? [] : [["bin", textBase64(arg)]];
  return ["tuple", [["atom", command], ["list", args]]];
}

function authorityForFrames(frames: CarrierOpFrame[]) {
  const ops = carrierOpsToSemanticOps(frames, vector.realmByPubkey);
  const byId = index(ops);
  return analyzeAuthority(vector.schema, ops, new Set(byId.keys()), canonicalOrder(ops, byId), byId, frames[0]!.replica);
}

function authorityCommandName(frame: CarrierOpFrame): string | null {
  const body = frame.body;
  return frame.kind === "authority" && body[0] === "tuple" && body[1][0]?.[0] === "atom"
    ? body[1][0][1]
    : null;
}

function textBase64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function seededEd25519Identity(seed: string) {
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
    publicKeyBase64: Buffer.from(publicKey).toString("base64"),
    sign(bytes: Uint8Array): Uint8Array {
      return new Uint8Array(edSign(null, Buffer.from(bytes), privateKey));
    },
  };
}
