// Signed Treehouse Thread and Space histories for the judge tests.
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { authorCarrierDelegation, authorCarrierOp, authorTownshipGenesis, authorTreehouseCommand, carrierDelegationsFromFrames, carrierOpsToSemanticOps, acceptTreehouseInvitation, treehouseCommandDecoders, } from "../../src/index";
import { townshipRevokeBody } from "../../src/township";
function signer(name) {
    const seed = createHash("sha256").update(name).digest();
    return { publicKey: ed25519.getPublicKey(seed), sign: (bytes) => ed25519.sign(bytes, seed) };
}
export const threadHistory = () => history("Treehouse.Thread");
export const spaceHistory = () => history("Treehouse.Space");
async function history(product) {
    const space = product === "Treehouse.Space";
    const founder = signer("founder");
    const member = signer("member");
    const intruder = signer("intruder");
    const replica = `replica:treehouse:${space ? "space" : "thread"}:t1#root:${createHash("sha256").update(founder.publicKey).digest("base64url")}`;
    const genesis = await authorTownshipGenesis({
        replica, signer: founder, ops: [...treehouseCommandDecoders(product).keys()], roles: space ? ["admin", "moderator"] : ["moderator"], live: false,
    });
    const capId = carrierDelegationsFromFrames([genesis])[0].id;
    const frames = [genesis];
    /** Grants a second author, who may post, edit and tombstone their own posts. */
    let memberCapId;
    async function admit(expiresEpoch) {
        const delegation = await authorCarrierDelegation({
            replica, signer: founder, audiencePubkey: member.publicKey, parentId: capId,
            ops: space ? ["create_thread", "issue_invitation"] : ["author_edit", "author_tombstone", "post"], roles: space ? ["admin"] : [], ...(expiresEpoch === undefined ? {} : { expiresEpoch }),
        });
        memberCapId = delegation.id;
        frames.push(await authorCarrierOp({
            replica, deps: [frames.at(-1).id], signer: founder, kind: "authority", cap: ["nil"],
            body: ["tuple", [["atom", "grant"], ["delegation", delegation]]],
        }));
    }
    async function authority(body, deps) {
        frames.push(await authorCarrierOp({ replica, deps, signer: founder, kind: "authority", cap: ["nil"], body }));
    }
    return {
        frames,
        admit,
        /** Withdraws the member's grant. */
        revoke: (deps) => authority(townshipRevokeBody(memberCapId), deps),
        beacon: (epoch, deps) => authority(["tuple", [["atom", "beacon"], ["int", epoch]]], deps),
        recipient: Buffer.from(member.publicKey).toString("base64"),
        /** The member's acceptance of an invitation in this history. */
        accept(invitation) {
            return acceptTreehouseInvitation(replica, this.ops().find((op) => op.id === invitation), member);
        },
        /** Hands the moderator role to the member. */
        async transfer(deps) {
            const delegation = await authorCarrierDelegation({
                replica, signer: founder, audiencePubkey: member.publicKey, parentId: capId,
                ops: ["archive_thread", "moderator_tombstone"], roles: ["moderator"],
            });
            await authority(["tuple", [["atom", "transfer"], ["atom", "moderator"], ["delegation", delegation], ["int", 0]]], deps);
        },
        async add(command, deps, by = "founder") {
            const frame = await authorTreehouseCommand({
                product, replica, deps, signer: by === "founder" ? founder : by === "member" ? member : intruder,
                capId: by === "member" ? memberCapId : capId, command,
            });
            frames.push(frame);
            return frame.id;
        },
        ops(count = frames.length) {
            return carrierOpsToSemanticOps(frames.slice(0, count), {}, treehouseCommandDecoders(product));
        },
    };
}
