import { verifyEd25519 } from "./signature";
import { base64ToBytes, canonicalTerm } from "./carrier";
import { pastOf } from "./reach";
const consentDomainTag = "lattice-custody-consent-v1";
/** The domain-tagged canonical bytes the recipient signs (ADR 0007). */
export function custodyConsentPayload(replica, requestOpId, fromPub, toPub) {
    return canonicalTerm([consentDomainTag, replica, requestOpId, fromPub, toPub]);
}
/**
 * Judge one command against the consent conjunct. Legacy Tier-A ops without
 * outer-replica evidence stay on their characterized path, exactly like
 * `capabilityQuarantine`; a carrier-decoded consent command without parseable
 * evidence fails closed as `missing_consent`.
 */
export function consentQuarantine(op, schema, byId, ancCache = new Map()) {
    if (op.kind !== "command" || op.replica === undefined) {
        return { quarantined: false };
    }
    if (op.command === undefined || !(schema.consentCommands ?? []).includes(op.command)) {
        return { quarantined: false };
    }
    const evidence = op.consent;
    if (evidence === undefined || evidence.sig === null || evidence.sig === "") {
        return { quarantined: true, reason: "missing_consent" };
    }
    if (!pastOf(op.id, byId, ancCache)(evidence.requestOpId)) {
        return { quarantined: true, reason: "invalid_consent" };
    }
    try {
        const payload = custodyConsentPayload(op.replica, evidence.requestOpId, base64ToBytes(op.authorPubkey ?? evidence.authorPub), base64ToBytes(evidence.toPub));
        if (!verifyEd25519(base64ToBytes(evidence.sig), payload, base64ToBytes(evidence.toPub))) {
            return { quarantined: true, reason: "invalid_consent" };
        }
    }
    catch {
        return { quarantined: true, reason: "invalid_consent" };
    }
    return { quarantined: false };
}
