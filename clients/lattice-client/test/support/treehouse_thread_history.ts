// Signed Treehouse Thread histories for the judge tests.
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorCarrierDelegation, authorCarrierOp, authorTownshipGenesis, authorTreehouseCommand, carrierDelegationsFromFrames, carrierOpsToSemanticOps,
  treehouseCommandDecoders,
} from "../../src/index";
import type { CarrierOpFrame, Op, TreehouseCommand } from "../../src/index";

const product = "Treehouse.Thread";

function signer(name: string) {
  const seed = createHash("sha256").update(name).digest();
  return { publicKey: ed25519.getPublicKey(seed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) };
}

export async function threadHistory() {
  const founder = signer("founder");
  const member = signer("member");
  const intruder = signer("intruder");
  const replica = `replica:treehouse:thread:t1#root:${createHash("sha256").update(founder.publicKey).digest("base64url")}`;
  const genesis = await authorTownshipGenesis({
    replica, signer: founder, ops: [...treehouseCommandDecoders(product).keys()], roles: ["moderator"], live: false,
  });
  const capId = carrierDelegationsFromFrames([genesis])[0]!.id;
  const frames: CarrierOpFrame[] = [genesis];
  /** Grants a second author, who may post, edit and tombstone their own posts. */
  let memberCapId: string | undefined;
  async function admit() {
    const delegation = await authorCarrierDelegation({
      replica, signer: founder, audiencePubkey: member.publicKey, parentId: capId,
      ops: ["author_edit", "author_tombstone", "post"], roles: [],
    });
    memberCapId = delegation.id;
    frames.push(await authorCarrierOp({
      replica, deps: [frames.at(-1)!.id], signer: founder, kind: "authority", cap: ["nil"],
      body: ["tuple", [["atom", "grant"], ["delegation", delegation]]],
    }));
  }
  return {
    frames,
    admit,
    async add(command: TreehouseCommand, deps: string[], by: "founder" | "member" | "intruder" = "founder"): Promise<string> {
      const frame = await authorTreehouseCommand({
        product, replica, deps, signer: by === "founder" ? founder : by === "member" ? member : intruder,
        capId: by === "member" ? memberCapId! : capId, command,
      });
      frames.push(frame);
      return frame.id;
    },
    ops(count = frames.length): Op[] {
      return carrierOpsToSemanticOps(frames.slice(0, count), {}, treehouseCommandDecoders(product));
    },
  };
}
