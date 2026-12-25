// Row 769: the delegation chain walk is iterative. `township_delegation_chain` pins the verdicts,
// written by the BEAM; this file checks the same verdicts on a longer chain through a pull.
// `npm run portable:frames` sets the stack size, so the result does not depend on the machine.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorCarrierDelegation, authorCarrierOp, authorTownshipGenesis, carrierDelegationsFromFrames, materialize, syncCarrierOnce,
} from "../src/index";
import type { CarrierDelegation, CarrierOpFrame, CarrierTerm, ReplicaSchema } from "../src/index";
import { authorCarrierOpUnchecked } from "./support/unchecked_author";

const links = 1500;
const { schema } = JSON.parse(readFileSync(new URL("./vectors/township_delegation_chain.json", import.meta.url), "utf8")) as { schema: ReplicaSchema };

const seed = createHash("sha256").update("portable-frames:chain").digest();
const signer = { publicKey: ed25519.getPublicKey(seed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) };
const genesis = await authorTownshipGenesis({ replica: "replica:matter:long-chain", signer, ops: ["post"], roles: ["clerk"] });
const replica = genesis.replica;
const grants: CarrierOpFrame[] = [];
const link = async (above: CarrierDelegation, op: string): Promise<CarrierDelegation> => {
  const delegation = await authorCarrierDelegation({ replica, audiencePubkey: signer.publicKey, parentId: above.id,
    ops: [op], roles: [], live: false, signer });
  grants.push(await authorCarrierOp({ replica, deps: [genesis.id], kind: "authority", cap: ["nil"], signer,
    body: ["tuple", [["atom", "grant"], ["delegation", delegation]]] }));
  return delegation;
};
let last = carrierDelegationsFromFrames([genesis])[0]!;
for (let i = 0; i < links; i++) last = await link(last, "post");
await link(last, "admit");
const widened = grants.at(-1)!;
const text = (value: string): CarrierTerm => ["bin", Buffer.from(value).toString("base64")];
// Its deps name every grant, so it is over the relay's frame limit (row 787): only the unchecked author signs it.
const post = await authorCarrierOpUnchecked({ replica, deps: grants.map((frame) => frame.id), kind: "command", signer, cap: text(last.id),
  body: ["tuple", [["atom", "post"], ["list", [text("from the last link")]]]] });

const { ops } = await syncCarrierOnce({
  advertise: async () => [], pull: async () => [genesis, ...grants, post],
  push: async () => ({ accepted: [], pending: [], quarantined: [], rejected: [] }),
}, [], [], {}, { expectedReplica: replica,
  verifier: { verify: async (author, bytes, signature) => ed25519.verify(signature, bytes, Buffer.from(author, "base64"), { zip215: false }) } });

const judged = materialize(schema, ops);
assert.deepEqual([...judged.quarantineReasons], [[widened.id, "not_attenuated"]]);
assert.deepEqual((judged.state as { posts: unknown }).posts, ["from the last link"]);
console.log(`PASS a pulled delegation chain of ${links} links gets the pinned verdicts`);
