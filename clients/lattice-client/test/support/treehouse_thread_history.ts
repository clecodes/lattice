// Signed Treehouse Thread and Space histories for the judge tests.
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorCarrierDelegation, authorCarrierOp, authorTownshipGenesis, authorTreehouseCommand, carrierDelegationsFromFrames, carrierOpsToSemanticOps,
  acceptTreehouseInvitation, treehouseCommandDecoders,
} from "../../src/index";
import type { CarrierOpFrame, CarrierTerm, Op, TreehouseCommand } from "../../src/index";
import { townshipRevokeBody } from "../../src/township";

function signer(name: string) {
  const seed = createHash("sha256").update(name).digest();
  return { publicKey: ed25519.getPublicKey(seed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) };
}

/** `dormantTicks` arms a succession policy that names the member as the moderator successor. */
export const threadHistory = (dormantTicks?: number) => history("Treehouse.Thread", dormantTicks);
export const spaceHistory = () => history("Treehouse.Space");

async function history(product: "Treehouse.Thread" | "Treehouse.Space", dormantTicks?: number) {
  const space = product === "Treehouse.Space";
  const founder = signer("founder");
  const member = signer("member");
  const intruder = signer("intruder");
  const replica = `replica:treehouse:${space ? "space" : "thread"}:t1#root:${createHash("sha256").update(founder.publicKey).digest("base64url")}`;
  const genesis = await authorTownshipGenesis({
    replica, signer: founder, ops: [...treehouseCommandDecoders(product).keys()], roles: space ? ["admin", "moderator"] : ["moderator"], live: false,
    ...(dormantTicks === undefined ? {} : { policies: { moderator: { successorPubkey: member.publicKey, dormantTicks } } }),
  });
  const capId = carrierDelegationsFromFrames([genesis])[0]!.id;
  const frames: CarrierOpFrame[] = [genesis];
  /** Grants a second author, who may post, edit and tombstone their own posts. */
  let memberCapId: string | undefined;
  async function admit(expiresEpoch?: number) {
    const delegation = await authorCarrierDelegation({
      replica, signer: founder, audiencePubkey: member.publicKey, parentId: capId,
      ops: space ? ["create_thread", "issue_invitation"] : ["author_edit", "author_tombstone", "post"], roles: space ? ["admin"] : [], ...(expiresEpoch === undefined ? {} : { expiresEpoch }),
    });
    memberCapId = delegation.id;
    frames.push(await authorCarrierOp({
      replica, deps: [frames.at(-1)!.id], signer: founder, kind: "authority", cap: ["nil"],
      body: ["tuple", [["atom", "grant"], ["delegation", delegation]]],
    }));
  }
  async function authority(body: CarrierTerm, deps: string[], signed = founder) {
    frames.push(await authorCarrierOp({ replica, deps, signer: signed, kind: "authority", cap: ["nil"], body }));
  }
  /** The member's self-issued moderator delegation, which only an honored succession activates. */
  let successionId: string | undefined;
  return {
    frames,
    admit,
    /** Withdraws the member's grant. */
    revoke: (deps: string[]) => authority(townshipRevokeBody(memberCapId!), deps),
    beacon: (epoch: number, deps: string[]) => authority(["tuple", [["atom", "beacon"], ["int", epoch]]], deps),
    heartbeat: (atTick: number, deps: string[], by: "founder" | "member" = "founder") =>
      authority(["tuple", [["atom", "heartbeat"], ["atom", "moderator"], ["int", atTick]]], deps, by === "founder" ? founder : member),
    /** The member claims the moderator role under the genesis succession policy. */
    async succeed(atTick: number, deps: string[]) {
      const delegation = await authorCarrierDelegation({
        replica, signer: member, audiencePubkey: member.publicKey, parentId: null,
        ops: ["archive_thread", "moderator_tombstone"], roles: ["moderator"],
      });
      successionId = delegation.id;
      await authority(["tuple", [["atom", "succeed"], ["atom", "moderator"], ["delegation", delegation], ["int", atTick]]], deps, member);
    },
    /** The member hands the role back under its succession delegation (needs `succeed` first). */
    async handBack(deps: string[]) {
      const delegation = await authorCarrierDelegation({
        replica, signer: member, audiencePubkey: founder.publicKey, parentId: successionId!,
        ops: ["archive_thread", "moderator_tombstone"], roles: ["moderator"],
      });
      await authority(["tuple", [["atom", "transfer"], ["atom", "moderator"], ["delegation", delegation], ["int", 0]]], deps, member);
    },
    recipient: Buffer.from(member.publicKey).toString("base64"),
    /** The member's acceptance of an invitation in this history. */
    accept(invitation: string): Promise<string> {
      return acceptTreehouseInvitation(replica, this.ops().find((op) => op.id === invitation)!, member);
    },
    /** Hands the moderator role to the member. */
    async transfer(deps: string[]) {
      const delegation = await authorCarrierDelegation({
        replica, signer: founder, audiencePubkey: member.publicKey, parentId: capId,
        ops: ["archive_thread", "moderator_tombstone"], roles: ["moderator"],
      });
      await authority(["tuple", [["atom", "transfer"], ["atom", "moderator"], ["delegation", delegation], ["int", 0]]], deps);
    },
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
