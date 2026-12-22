import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorTownshipGenesis, authorTreehouseCommand, carrierOpsToSemanticOps,
  materialize, treehouseCommandDecoders, treehouseThreadSchema,
  treehouseSpaceSchema,
  acceptTreehouseInvitation, authorCarrierDelegation, authorCarrierOp, analyzeAuthority, canonicalOrder, index,
  canonicalBytesForCarrierOp,
  prepareTreehouseSpaceCreation, authorTreehouseRoleTransfer, treehouseSpaceInitialization,
  observeTreehouse,
  authorTreehouseWitnessedSuccession, verifyCarrierOp,
} from "../src/index";
import { rivalSpaceCreation } from "../src/treehouse";
import type { CarrierOpFrame, Op, TreehouseCommand, TreehouseProduct } from "../src/index";

const privateSeed = createHash("sha256").update("treehouse-ts:root").digest();
const signer = { publicKey: ed25519.getPublicKey(privateSeed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, privateSeed) };
const preparation = await prepareTreehouseSpaceCreation({ replica: "treehouse:ts:creation", name: "Canopy", signer });
assert.equal(preparation.status, "uninitialized");
assert.equal(preparation.profile, "legacy_root_only");
const [creationGenesis, creationName] = preparation.pending;
assert.deepEqual(creationName!.deps, [creationGenesis!.id]);
const retry = await prepareTreehouseSpaceCreation({ replica: preparation.replica, name: "Canopy", signer, retained: [creationGenesis!] });
assert.equal(retry.status, "incomplete");
assert.deepEqual(retry.pending, [creationName]);
const creationReady = await prepareTreehouseSpaceCreation({ replica: preparation.replica, name: "Canopy", signer, retained: preparation.pending });
assert.equal(creationReady.status, "ready");
assert.deepEqual(creationReady.pending, []);
await assert.rejects(() => prepareTreehouseSpaceCreation({ replica: preparation.replica, name: "Other", signer, retained: preparation.pending }), /different_initialization/);
await assert.rejects(() => prepareTreehouseSpaceCreation({ replica: preparation.replica, name: "Canopy", signer, retained: [{ ...creationGenesis!, sig: Buffer.alloc(64).toString("base64") }] }), /invalid_retained_frame/);
console.log("PASS root-only preparation retains incomplete initialization and exact signed retry");
const genesis = await authorTownshipGenesis({ replica: "treehouse:ts:thread", signer,
  ops: ["create_thread", "post", "author_edit", "author_tombstone", "moderator_tombstone", "archive_thread"], roles: ["moderator"] });
// Read the authenticated delegation through the public carrier extractor below
// once its frame has been authored; the command frame remains the real seam.
const { carrierDelegationsFromFrames } = await import("../src/index");
const capId = carrierDelegationsFromFrames([genesis])[0]!.id;
const post = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: genesis.replica, deps: [genesis.id], signer, capId, command: { command: "post", text: "original" } });
const edit = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: genesis.replica, deps: [post.id], signer, capId, command: { command: "author_edit", postId: post.id, targetId: post.id, text: "edited" } });
const archive = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: genesis.replica, deps: [edit.id], signer, capId, command: { command: "archive_thread" } });
const late = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: genesis.replica, deps: [archive.id], signer, capId, command: { command: "post", text: "late" } });
const tombstone = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: genesis.replica, deps: [late.id], signer, capId, command: { command: "moderator_tombstone", postId: post.id, targetId: edit.id } });
const decode = (frames: unknown[]) => carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Thread"));
assert.deepEqual(materialize(treehouseThreadSchema, decode([genesis, post, edit])).state.posts, ["edited"]);
const editedView = observeTreehouse("Treehouse.Thread", decode([genesis, post, edit]));
assert.deepEqual(editedView.posts, [{ id: post.id, author: post.author, text: "edited" }]);
assert.equal(editedView.operationCount, 3);
const result = materialize(treehouseThreadSchema, decode([genesis, post, edit, archive, late, tombstone]));
assert.deepEqual(result.state.posts, []);
assert.equal(result.state.archived, true);
assert.equal(result.quarantineReasons.get(late.id), "application_archived_thread");
assert.equal(result.quarantineReasons.has(tombstone.id), false);
assert.equal(decode([tombstone])[0]!.effects!.length, 2);
console.log("PASS Treehouse public signed Thread authoring, lineage, archive and atomic moderator tombstone");

const spaceGenesis = await authorTownshipGenesis({ replica: "treehouse:ts:space", signer,
  ops: ["create_space", "create_thread", "issue_invitation", "revoke_invitation", "admit_member", "remove_member"], roles: ["admin", "moderator"] });
const spaceOps = carrierOpsToSemanticOps([spaceGenesis], {}, treehouseCommandDecoders("Treehouse.Space"));
const spaceState = materialize(treehouseSpaceSchema, spaceOps).state;
assert.equal(spaceState.admin, spaceOps[0]!.author);
assert.equal(spaceState.moderator, spaceOps[0]!.author);
assert.equal(spaceOps.length, 1);
console.log("PASS one signed Space genesis initializes both role holders");
const spaceIndex = index(spaceOps);
const holders = analyzeAuthority(treehouseSpaceSchema, spaceOps, new Set(spaceOps.map((op) => op.id)), canonicalOrder(spaceOps, spaceIndex), spaceIndex);
assert.equal(holders.acquiresByRole.get("admin")!.at(-1)!.holder, spaceOps[0]!.author);
assert.equal(holders.acquiresByRole.get("moderator")!.at(-1)!.holder, spaceOps[0]!.author);

const repeatedEdit = decode([genesis, post, edit]);
repeatedEdit[2]!.effects = [
  { field: "posts", mutation: "edit", value: { target: post.id, value: "z" } },
  { field: "posts", mutation: "edit", value: { target: post.id, value: "a" } },
];
assert.deepEqual(materialize(treehouseThreadSchema, repeatedEdit).state.posts, ["a"]);
console.log("PASS ordered same-target edit effects choose the last text");

const aliceSeed = createHash("sha256").update("treehouse-ts:alice").digest();
const aliceSigner = { publicKey: ed25519.getPublicKey(aliceSeed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, aliceSeed) };
const alice = Buffer.from(aliceSigner.publicKey).toString("base64");
const roleParent = carrierDelegationsFromFrames([spaceGenesis])[0]!;
const modTransfer = await authorTreehouseRoleTransfer({ replica: spaceGenesis.replica, deps: [spaceGenesis.id], signer, parent: roleParent, recipient: alice, action: "change_moderator" });
const roleDecode = (frames: CarrierOpFrame[]) => carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
const modState = materialize(treehouseSpaceSchema, roleDecode([spaceGenesis, modTransfer.frame]));
assert.equal(modState.state.moderator, roleDecode([modTransfer.frame])[0]!.value);
assert.equal(modState.state.admin, spaceOps[0]!.author);
const adminTransfer = await authorTreehouseRoleTransfer({ replica: spaceGenesis.replica, deps: [modTransfer.frame.id], signer, parent: roleParent, recipient: alice, action: "transfer_admin" });
const transferred = [spaceGenesis, modTransfer.frame, adminTransfer.frame];
const transferredState = materialize(treehouseSpaceSchema, roleDecode(transferred));
assert.equal(transferredState.state.admin, transferredState.state.moderator);
const staleTransfer = await authorTreehouseRoleTransfer({ replica: spaceGenesis.replica, deps: [adminTransfer.frame.id], signer, parent: roleParent, recipient: signer.publicKey, action: "change_moderator" });
const currentTransfer = await authorTreehouseRoleTransfer({ replica: spaceGenesis.replica, deps: [adminTransfer.frame.id], signer: aliceSigner, parent: modTransfer.delegation, recipient: signer.publicKey, action: "change_moderator" });
const currentState = materialize(treehouseSpaceSchema, roleDecode([...transferred, staleTransfer.frame, currentTransfer.frame]));
assert.equal(currentState.quarantineReasons.get(staleTransfer.frame.id), "transfer_not_holder");
assert.equal(currentState.quarantineReasons.has(currentTransfer.frame.id), false);
assert.equal(currentState.state.moderator, spaceOps[0]!.author);
assert.equal(currentState.state.moderator_actions, null);
assert.equal(roleDecode(transferred).length, 3);
assert.equal(treehouseSpaceInitialization(roleDecode(preparation.pending)), "ready");
console.log("PASS actual independent role transfers, stale holder refusal and one signed node per action");
const spaceCap = carrierDelegationsFromFrames([spaceGenesis])[0]!.id;
const child = await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [spaceGenesis.id], signer, capId: spaceCap, command: { command: "create_thread", title: "One", threadReplica: "thread:one" } });
const invite = await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [child.id], signer, capId: spaceCap, command: { command: "issue_invitation", recipient: alice, threads: ["thread:one"] } });
const decodeSpace = (frames: unknown[]) => carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
const acceptance = await acceptTreehouseInvitation(spaceGenesis.replica, decodeSpace([invite])[0]!, aliceSigner);
const admit = await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [invite.id], signer, capId: spaceCap, command: { command: "admit_member", invitationId: invite.id, recipient: alice, level: "member", acceptance } });
assert.deepEqual(materialize(treehouseSpaceSchema, decodeSpace([spaceGenesis, child, invite, admit])).state.members, [alice]);
const rebound = await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [invite.id], signer, capId: spaceCap, command: { command: "admit_member", invitationId: invite.id, recipient: Buffer.from(signer.publicKey).toString("base64"), level: "member", acceptance } });
const reboundResult = materialize(treehouseSpaceSchema, decodeSpace([spaceGenesis, child, invite, rebound]));
assert.deepEqual(reboundResult.state.members, []);
assert.equal(reboundResult.quarantineReasons.get(rebound.id), "application_invalid_invitation");
console.log("PASS recipient-signed Space admission and rebinding refusal");

for (const [command, args] of [
  ["create_space", [["map", []]]],
  ["create_thread", [["nil"], ["int", 42]]],
  ["create_thread", [["bin", ""], ["bin", "dGl0bGU="]]],
  ["remove_member", [["bin", "YmFkLWtleQ=="]]],
] as [string, import("../src/index").CarrierTerm[]][]) {
  const bad = await authorCarrierOp({ replica: spaceGenesis.replica, deps: [spaceGenesis.id], signer, kind: "command",
    body: ["tuple", [["atom", command], ["list", args]]], cap: ["bin", Buffer.from(spaceCap).toString("base64")] });
  const result = materialize(treehouseSpaceSchema, decodeSpace([spaceGenesis, bad]));
  assert.equal(result.quarantineReasons.get(bad.id), "malformed_command");
  assert.deepEqual(result.state.threads, []);
  assert.deepEqual(result.state.members, []);
}
console.log("PASS malformed Space command values apply no effects");

function commandFromOp(op: Op, product: TreehouseProduct): TreehouseCommand {
  const args = op.commandArgs as string[];
  switch (op.command) {
    case "create_space": return { command: op.command, name: args[0]! };
    case "create_thread": return product === "Treehouse.Space"
      ? { command: op.command, threadReplica: args[0]!, title: args[1]! }
      : { command: op.command, title: args[0]! };
    case "issue_invitation": return { command: op.command, recipient: args[0]!, threads: op.commandArgs![1] as string[] };
    case "revoke_invitation": return { command: op.command, invitationId: args[0]! };
    case "admit_member": return { command: op.command, invitationId: args[0]!, recipient: args[1]!, level: args[2] as "member" | "moderator", acceptance: args[3]! };
    case "remove_member": return { command: op.command, recipient: args[0]! };
    case "post": return { command: op.command, text: args[0]! };
    case "author_edit": return { command: op.command, postId: args[0]!, targetId: args[1]!, text: args[2]! };
    case "author_tombstone": case "moderator_tombstone": return { command: op.command, postId: args[0]!, targetId: args[1]! };
    case "archive_thread": return { command: op.command };
    default: throw new Error("unexpected Treehouse fixture command");
  }
}

const vectorDir = join(dirname(fileURLToPath(import.meta.url)), "vectors");
const reciprocal: Record<string, CarrierOpFrame[]> = {};
for (const name of readdirSync(vectorDir).filter((name) => name.startsWith("treehouse_") && name.endsWith(".json"))) {
  const vector = JSON.parse(readFileSync(join(vectorDir, name), "utf8")) as {
    scenario: string; schema: { name: TreehouseProduct }; realmByPubkey: Record<string, string>;
    oracleCarrierOps: CarrierOpFrame[]; canonicalOps: { id: string; bytesHex: string }[];
    treehouseObservation?: { operationCount: number; posts: unknown[] };
  };
  const seed = vector.scenario === "treehouse_space_membership" ? "treehouse-membership" : vector.scenario.startsWith("treehouse_space_") ? `treehouse-space:${vector.scenario.replace("treehouse_space_", "")}` : `treehouse-thread:${vector.scenario.replace("treehouse_thread_", "")}`;
  const authored: CarrierOpFrame[] = [];
  for (const original of vector.oracleCarrierOps) {
    const realm = vector.realmByPubkey[original.author]!;
    const secret = createHash("sha256").update(`${seed}:${realm}`).digest();
    const signer = { publicKey: ed25519.getPublicKey(secret), sign: (bytes: Uint8Array) => ed25519.sign(bytes, secret) };
    assert.equal(Buffer.from(signer.publicKey).toString("base64"), original.author);
    const semantic = carrierOpsToSemanticOps([original], vector.realmByPubkey, treehouseCommandDecoders(vector.schema.name))[0]!;
    const result = semantic.authority?.type === "succeed" && semantic.authority.proof.mode === "witnessed" && original.body[0] === "tuple"
      ? await authorTreehouseWitnessedSuccession({ replica: original.replica, deps: original.deps, signer,
          role: (original.body[1][1] as ["atom", "admin" | "moderator"])[1],
          delegation: (original.body[1][2] as ["delegation", import("../src/index").CarrierDelegation])[1],
          certificate: (original.body[1][3] as ["tuple", import("../src/index").CarrierTerm[]])[1][1]! })
      : semantic.kind === "command" && semantic.commandError === undefined
      ? await authorTreehouseCommand({ product: vector.schema.name, replica: original.replica, deps: original.deps, signer, capId: semantic.cap ?? null, command: commandFromOp(semantic, vector.schema.name) })
      : await authorCarrierOp({ replica: original.replica, deps: original.deps, signer, kind: original.kind, body: original.body, cap: original.cap });
    assert.equal(result.id, original.id);
    assert.equal(result.sig, original.sig);
    assert.equal(Buffer.from(canonicalBytesForCarrierOp(result)).toString("hex"), vector.canonicalOps.find((entry) => entry.id === original.id)!.bytesHex);
    authored.push(result);
  }
  reciprocal[vector.scenario] = authored;
  if (vector.treehouseObservation) {
    const observed = observeTreehouse(vector.schema.name, carrierOpsToSemanticOps(authored, vector.realmByPubkey, treehouseCommandDecoders(vector.schema.name)));
    assert.deepEqual({ operationCount: observed.operationCount, posts: observed.posts }, vector.treehouseObservation);
  }
  console.log(`PASS reciprocal Treehouse command bytes and signatures: ${vector.scenario} (${authored.length} frames)`);
}
if (process.env.TREEHOUSE_TS_FRAMES !== undefined) writeFileSync(process.env.TREEHOUSE_TS_FRAMES, JSON.stringify(reciprocal));

// A role op moves a declared role. One that names a state field writes nothing and has no reason.
for (const [product, schema, name, command] of [
  ["Treehouse.Thread", treehouseThreadSchema, "title", { command: "create_thread", title: "Canopy" }],
  ["Treehouse.Space", treehouseSpaceSchema, "name", { command: "create_space", name: "Grove" }],
] as [TreehouseProduct, typeof treehouseThreadSchema, string, TreehouseCommand][]) {
  const roles = Object.keys(schema.fields).filter((field) => "authority" in schema.fields[field]!);
  const root = await authorTownshipGenesis({ replica: `treehouse:ts:role-names:${name}`, signer, ops: [command.command, "post"], roles });
  const rootCap = carrierDelegationsFromFrames([root])[0]!;
  const created = await authorTreehouseCommand({ product, replica: root.replica, deps: [root.id], signer, capId: rootCap.id, command });
  const memberCap = await authorCarrierDelegation({ replica: root.replica, signer, audiencePubkey: aliceSigner.publicKey, parentId: rootCap.id, ops: ["post"], roles: [] });
  const grant = await authorCarrierOp({ replica: root.replica, deps: [created.id], signer, kind: "authority", cap: ["nil"], body: ["tuple", [["atom", "grant"], ["delegation", memberCap]]] });
  const base = [root, created, grant];
  const read = (frames: CarrierOpFrame[]) => observeTreehouse(product, carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders(product)));
  const before = read(base);
  assert.equal(before.state[name], name === "title" ? "Canopy" : "Grove");
  assert.equal(before.quarantineReasons.size, 0);
  for (const [author, parentId] of [[aliceSigner, memberCap.id], [signer, rootCap.id]] as const) {
    const delegation = await authorCarrierDelegation({ replica: root.replica, signer: author, audiencePubkey: aliceSigner.publicKey, parentId, ops: ["post"], roles: [] });
    for (const field of Object.keys(schema.fields).filter((field) => !roles.includes(field))) {
      const op = await authorCarrierOp({ replica: root.replica, deps: [grant.id], signer: author, kind: "authority", cap: ["nil"],
        body: ["tuple", [["atom", "transfer"], ["atom", field], ["delegation", delegation], ["int", 0]]] });
      const after = read([...base, op]);
      assert.deepEqual(after.state, before.state, `${product} ${field}`);
      assert.deepEqual(after.winners, before.winners, `${product} ${field}`);
      assert.deepEqual([...after.quarantineReasons], [], `${product} ${field}`);
      assert.deepEqual(after.posts, before.posts, `${product} ${field}`);
    }
  }
}
console.log("PASS a role op that names a state field leaves Thread and Space state unchanged");

// Only commands write state, whatever effects an op of another kind carries, and only a role write moves a holder.
{
  const base = decode([genesis, post]);
  const read = (extra: Op[] = []) => observeTreehouse("Treehouse.Thread", [...base, ...extra]);
  const before = read();
  assert.equal(before.posts.length, 1);
  const root = base[0]!;
  for (const kind of ["authority", "inbox", "tombstone"] as const)
    for (const [field, mutation, value] of [["title", "write", "x"], ["posts", "append", "x"], ["posts", "delete", post.id],
      ["posts", "edit", { target: post.id, value: "x" }], ["archived", "write", true], ["moderator", "append", "x"]] as const) {
      const extra = { id: "extra", hash: "extra", deps: [post.id], kind, author: root.author, authorPubkey: root.authorPubkey,
        replica: root.replica, field, mutation, value, command: "extra", decodedProduct: "Treehouse.Thread" } as unknown as Op;
      const after = read([extra]);
      assert.deepEqual(after.state, before.state, `${kind} ${field} ${mutation}`);
      assert.deepEqual(after.posts, before.posts, `${kind} ${field} ${mutation}`);
      assert.deepEqual([...after.quarantineReasons], [], `${kind} ${field} ${mutation}`);
    }
}
console.log("PASS only commands write Treehouse state");

assert.throws(() => materialize(treehouseThreadSchema, carrierOpsToSemanticOps([genesis, post])), /decoder product/i);
assert.throws(() => materialize(treehouseSpaceSchema, decode([genesis, post])), /decoder product/i);
console.log("PASS Treehouse refuses default or mismatched product decoding");

const atomic = materialize({ name: "AtomicFixture", fields: { title: { merge: "lww", default: "" }, items: { merge: "causal_list" } } }, [{
  id: "atomic", deps: [], kind: "command", author: "root", hash: "atomic", field: "title", mutation: "write", value: "partial",
  effects: [{ field: "title", mutation: "write", value: "partial" }, { field: "constructor", mutation: "append", value: "unknown" }],
}]);
assert.equal(atomic.quarantineReasons.get("atomic"), "malformed_command");
assert.equal(atomic.state.title, "");
console.log("PASS inherited field names cannot leak partial command effects");

const unicodeScope = ["thread:\uE000", "thread:\u{10000}"];
const unicodeA = await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [spaceGenesis.id], signer, capId: spaceCap, command: { command: "create_thread", title: "BMP", threadReplica: unicodeScope[0]! } });
const unicodeB = await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [unicodeA.id], signer, capId: spaceCap, command: { command: "create_thread", title: "supplementary", threadReplica: unicodeScope[1]! } });
const unicodeInvite = await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [unicodeB.id], signer, capId: spaceCap, command: { command: "issue_invitation", recipient: alice, threads: unicodeScope } });
const unicodeResult = materialize(treehouseSpaceSchema, decodeSpace([spaceGenesis, unicodeA, unicodeB, unicodeInvite]));
assert.equal(unicodeResult.quarantineReasons.has(unicodeInvite.id), false);
assert.deepEqual((unicodeResult.state.threads as { replica: string }[]).map((reference) => reference.replica), unicodeScope);
console.log("PASS Unicode Thread references follow BEAM byte order in scopes and state");

for (const command of [
  { command: "create_thread", title: "lone \uD800 high", threadReplica: "thread:high" },
  { command: "create_thread", title: "lone \uDC00 low", threadReplica: "thread:low" },
  { command: "issue_invitation", recipient: alice, threads: ["thread:one", "thread:\uDBFF"] },
  { command: "create_thread", title: "\uDC00\uD800", threadReplica: "thread:reversed" },
] as TreehouseCommand[]) {
  await assert.rejects(authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [spaceGenesis.id], signer, capId: spaceCap, command }), /well-formed/);
}
await authorTreehouseCommand({ product: "Treehouse.Space", replica: spaceGenesis.replica, deps: [spaceGenesis.id], signer, capId: spaceCap,
  command: { command: "create_thread", title: "tree \u{1F333} \u{10000}\u{10FFFF}", threadReplica: "thread:astral" } });
console.log("PASS ill-formed UTF-16 text is refused before signing, matching BEAM's invalid-UTF-8 refusal");

// Plan 717: a verdict depends on an op's dependency set. The id and signature cover the sorted,
// de-duplicated list, so a relay may reorder or repeat the stored list of an honest op.
{
  const depsVariants = (frame: CarrierOpFrame): CarrierOpFrame[] => [
    ...(frame.deps.length >= 2 ? [{ ...frame, deps: [...frame.deps].reverse() }] : []),
    { ...frame, deps: [...frame.deps, frame.deps[0]!] },
  ];
  const verifier = { verify: async (pub: string, bytes: Uint8Array, sig: Uint8Array) => ed25519.verify(sig, bytes, Buffer.from(pub, "base64")) };
  const sameOp = async (original: CarrierOpFrame, copy: CarrierOpFrame) => {
    assert.equal(copy.id, original.id);
    assert.equal((await verifyCarrierOp(copy, verifier)).valid, true);
  };
  const decodeSpace = (frames: CarrierOpFrame[]) => carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
  const replica = "treehouse:ts:717";
  const prepared = await prepareTreehouseSpaceCreation({ replica, name: "Canopy", signer });
  const [normGenesis, normCreation] = prepared.pending as [CarrierOpFrame, CarrierOpFrame];
  assert.equal(treehouseSpaceInitialization(decodeSpace([normGenesis, normCreation])), "ready");
  for (const copy of depsVariants(normCreation)) {
    await sameOp(normCreation, copy);
    assert.equal(treehouseSpaceInitialization(decodeSpace([normGenesis, copy])), "ready");
  }
  const rival = await authorTreehouseCommand({ product: "Treehouse.Space", replica: normGenesis.replica, deps: [normGenesis.id], signer,
    capId: carrierDelegationsFromFrames([normGenesis])[0]!.id, command: { command: "create_space", name: "Other" } });
  for (const copy of [rival, ...depsVariants(rival)]) {
    await sameOp(rival, copy);
    await assert.rejects(() => prepareTreehouseSpaceCreation({ replica, name: "Canopy", signer, retained: [normGenesis, copy] }), /different_initialization/);
  }
  // A create_space of another arity is not a rival creation, on either copy, as in the BEAM.
  const noArgument = await authorCarrierOp({ replica: normGenesis.replica, deps: [normGenesis.id], signer, kind: "command", cap: rival.cap,
    body: ["tuple", [["atom", "create_space"], ["list", []]]] });
  for (const copy of [noArgument, ...depsVariants(noArgument)]) {
    await sameOp(noArgument, copy);
    const again = await prepareTreehouseSpaceCreation({ replica, name: "Canopy", signer, retained: [normGenesis, copy] });
    assert.equal(again.status, "incomplete");
    assert.deepEqual(again.pending, [normCreation]);
  }
  // A binary command name is not the atom the BEAM pattern matches, with or without an argument.
  const noArgs: CarrierOpFrame["body"][] = [];
  const oneArg: CarrierOpFrame["body"][] = [["bin", "T3RoZXI="]];
  for (const args of [noArgs, oneArg]) {
    const binaryHead = await authorCarrierOp({ replica: normGenesis.replica, deps: [normGenesis.id], signer, kind: "command", cap: rival.cap,
      body: ["tuple", [["bin", Buffer.from("create_space").toString("base64")], ["list", args]]] });
    for (const copy of [binaryHead, ...depsVariants(binaryHead)]) {
      const again = await prepareTreehouseSpaceCreation({ replica, name: "Canopy", signer, retained: [normGenesis, copy] });
      assert.deepEqual(again.pending, [normCreation]);
    }
  }
  // A tuple tag with an extra element is not a term the BEAM decodes, so it is not a rival either.
  const extraElement = { ...rival, body: [...rival.body, null] } as unknown as CarrierOpFrame;
  assert.equal(rivalSpaceCreation(rival, normGenesis.id), true);
  assert.equal(rivalSpaceCreation(extraElement, normGenesis.id), false);
  console.log("PASS reordered or repeated deps give the same Space initialization status and creation refusal");
}
