import { canonicalUint64Text, canonicalHighUint64Text } from "./uint64";
import { cmpHash } from "./op";
import { assertWireVocabularyTerm, maxTermDepth, verifyCarrierOp } from "./codec";
import { WIRE_REPORT_REASONS, isWireVocabularyName } from "./wire_vocabulary";
import { continuationFamily } from "./authority";
import { parseCarrierMessage } from "./wire_json";
import { continuationProfileFromCarrierTerm, continuationCertificateFromCarrierTerm } from "./continuation";
import { integrate } from "./sync";
/**
 * Row 196 (D3, 2026-10-14): the dial and every request/response round trip are bounded at this one
 * boundary. A dial gets 10 s and each request 30 s; neither can be disabled, only shortened or
 * lengthened. The bound is per request, so a paged `advertise()` or `pull()` is bounded per page, and
 * a subscription's `next()` waits for pushed hints until the socket closes or fails, by design.
 */
export const carrierDialTimeoutMs = 10_000;
export const carrierRequestTimeoutMs = 30_000;
// Native timers take a signed 32-bit delay; a larger one fires at once in Node and browsers, which
// would turn a "longer" bound into no bound.
const maxCarrierTimeoutMs = 2_147_483_647;
function carrierTimeoutMs(value, fallback, label) {
    const ms = value ?? fallback;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || ms > maxCarrierTimeoutMs) {
        throw new Error(`carrier ${label} timeout must be a positive number of milliseconds at most ${maxCarrierTimeoutMs}`);
    }
    return ms;
}
export function carrierDelegationsFromFrames(frames) {
    return frames.flatMap((frame) => carrierDelegationsFromTerm(frame.body));
}
function carrierDelegationsFromTerm(term, depth = maxTermDepth) {
    switch (term[0]) {
        case "delegation":
            return isCarrierDelegation(term[1]) ? [term[1]] : [];
        case "list":
        case "tuple":
        case "mapset":
            // A non-throwing collector: stop descending; decodeCarrierOpFrame owns the refusal. Row 286
            // kept this: the JSON frame store reloads frames undecoded, so a throw here would let one
            // corrupt stored frame block cap selection for every other frame.
            if (depth <= 0)
                return [];
            return Array.isArray(term[1])
                ? term[1].flatMap((child) => carrierDelegationsFromTerm(child, depth - 1))
                : [];
        case "map":
            if (depth <= 0)
                return [];
            return Array.isArray(term[1])
                ? term[1].flatMap((pair) => Array.isArray(pair) && pair.length === 2
                    ? [
                        ...carrierDelegationsFromTerm(pair[0], depth - 1),
                        ...carrierDelegationsFromTerm(pair[1], depth - 1),
                    ]
                    : [])
                : [];
        case "nil":
        case "bool":
        case "int":
        case "bin":
        case "atom":
            return [];
    }
    return [];
}
function isCarrierDelegation(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const field = (key) => Reflect.get(value, key);
    const expiresEpoch = field("expires_epoch");
    return (typeof field("id") === "string" &&
        typeof field("replica") === "string" &&
        typeof field("issuer") === "string" &&
        typeof field("audience") === "string" &&
        (field("parent_id") === null ||
            typeof field("parent_id") === "string") &&
        isWireNameArray(field("ops")) &&
        isWireNameArray(field("roles")) &&
        typeof field("live") === "boolean" &&
        typeof field("sig") === "string" &&
        (expiresEpoch === undefined ||
            (typeof expiresEpoch === "number" &&
                Number.isSafeInteger(expiresEpoch) &&
                expiresEpoch >= 0)));
}
/** Plan 190: delegation ops and roles are atom names, so each must be on the closed list. */
function isWireNameArray(value) {
    return isStringArray(value) && value.every(isWireVocabularyName);
}
function isStringArray(value) {
    return (Array.isArray(value) &&
        value.every((item) => typeof item === "string"));
}
const textEncoder = new TextEncoder();
const envelopeDecoder = new TextDecoder();
// BEAM compares binaries byte for byte, so a leading U+FEFF is part of a term's text.
const termTextDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const strictTextDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const uint64Max = 18446744073709551615n;
const atomTag = 60_000;
const tupleTag = 60_001;
const carrierOpWireVersion = 1;
const carrierSessionVersion = 2;
class HighIntegerRefusal extends Error {
    constructor() {
        super("unsupported integer precision");
    }
}
/**
 * Refuse an argument list that holds a wire integer above MAX_SAFE_INTEGER at any depth. Thrown
 * from a `CommandDecoder` it makes the operation `malformed_term`, as in the built-in tables; any
 * other error a decoder throws is `malformed_command`.
 */
export function refuseHighIntegers(args) {
    if (args.some(containsHighInteger))
        throw new HighIntegerRefusal();
}
function commandDecoder(arity, decode) {
    return { arity, decode };
}
const townshipCommandDecoders = new Map([
    [
        "set_title",
        commandDecoder(1, (args) => ({
            field: "title",
            mutation: "write",
            value: commandValue(args[0]),
            command: "set_title",
        })),
    ],
    [
        "set_summary",
        commandDecoder(1, (args) => ({
            field: "summary",
            mutation: "write",
            value: commandValue(args[0]),
            command: "set_summary",
        })),
    ],
    [
        "post",
        commandDecoder(1, (args) => ({
            field: "posts",
            mutation: "append",
            value: commandValue(args[0]),
            command: "post",
        })),
    ],
    [
        "admit",
        commandDecoder(1, (args) => ({
            field: "members",
            mutation: "add",
            value: commandValue(args[0]),
            command: "admit",
        })),
    ],
    [
        "remove_member",
        commandDecoder(1, (args) => ({
            field: "members",
            mutation: "remove",
            value: commandValue(args[0]),
            command: "remove_member",
        })),
    ],
    ["link_election", commandDecoder(1, () => neutralPayload("link_election"))],
    [
        "close_matter",
        commandDecoder(0, () => ({
            field: "clerk_locked",
            mutation: "write",
            value: true,
            command: "close_matter",
        })),
    ],
    [
        "reopen_matter",
        commandDecoder(0, () => ({
            field: "clerk_locked",
            mutation: "write",
            value: false,
            command: "reopen_matter",
        })),
    ],
]);
const toolshedCommandDecoders = new Map([
    [
        "describe",
        commandDecoder(1, (args) => ({
            field: "description",
            mutation: "write",
            value: commandValue(args[0]),
            command: "describe",
        })),
    ],
    [
        "note_condition",
        commandDecoder(1, (args) => ({
            field: "condition_notes",
            mutation: "append",
            value: commandValue(args[0]),
            command: "note_condition",
        })),
    ],
    [
        "custody_transfer",
        commandDecoder(3, (args, realmByPubkey) => {
            // ADR 0007: the holder write projects the recipient's realm; the
            // request id and consent signature ride as validity evidence for the
            // consent conjunct (src/consent.ts), never as state.
            const toBytes = binaryBytes(args[0]);
            const toPub = toBytes === null ? "" : bytesToBase64(toBytes);
            const requestOpId = binaryUtf8(args[1]) ?? "";
            const signatureBytes = binaryBytes(args[2]);
            const signatureMissing = args[2] === null || signatureBytes === null;
            return {
                field: "holder",
                mutation: "write",
                value: toBytes === null
                    ? commandValue(args[0])
                    : realmForPubkey(toPub, realmByPubkey),
                command: "custody_transfer",
                consent: {
                    toPub,
                    requestOpId,
                    sig: signatureMissing
                        ? null
                        : bytesToBase64(signatureBytes),
                },
            };
        }),
    ],
]);
// Plan 158 Wave A2: command decoders for `PolicyFixture`, the causal
// application-policy adversarial corpus fixture (mirrors
// Mix.Tasks.Lattice.ExportVectors.PolicyFixture). Event payload key order
// matches the exported vectors' canonical (alphabetically sorted) JSON
// exactly, since conformance compares materialized state by serialization.
const policyCommandDecoders = new Map([
    [
        "source",
        commandDecoder(1, (args) => ({
            field: "events",
            mutation: "append",
            value: { kind: "source", label: commandValue(args[0]) },
            command: "source",
        })),
    ],
    [
        "reference",
        commandDecoder(1, (args) => ({
            field: "events",
            mutation: "append",
            value: { kind: "reference", target: commandValue(args[0]) },
            command: "reference",
        })),
    ],
    [
        "deny",
        commandDecoder(1, (args) => ({
            field: "events",
            mutation: "append",
            value: { kind: "denied", label: commandValue(args[0]) },
            command: "deny",
        })),
    ],
    [
        "claim",
        commandDecoder(2, (args) => ({
            field: "events",
            mutation: "append",
            value: { key: commandValue(args[0]), kind: "claim", label: commandValue(args[1]) },
            command: "claim",
        })),
    ],
]);
/** Command names decoded for the Township matter carrier boundary. */
export function townshipCarrierCommandNames() {
    return [...townshipCommandDecoders.keys()].sort();
}
/** Command names and arities decoded for the Township matter carrier boundary. */
export function townshipCarrierCommandTable() {
    return commandTable(townshipCommandDecoders);
}
/** Command names decoded for the Toolshed tool carrier boundary. */
export function toolshedCarrierCommandNames() {
    return [...toolshedCommandDecoders.keys()].sort();
}
/** Command names and arities decoded for the Toolshed tool carrier boundary. */
export function toolshedCarrierCommandTable() {
    return commandTable(toolshedCommandDecoders);
}
function commandTable(decoders) {
    return [...decoders]
        .map(([name, decoder]) => [name, decoder.arity])
        .sort(([left], [right]) => cmpHash(left, right));
}
export function carrierTranscriptBytes(challenge, realm, pubkey) {
    return canonicalTerm([
        "carrier-session-v2",
        challenge.local_realm,
        challenge.replica,
        challenge.nonce,
        challenge.server_nonce,
        challenge.wire_version,
        challenge.session_version,
        realm,
        pubkey,
    ]);
}
export function carrierTranscriptHex(challenge, realm, pubkey) {
    return [...carrierTranscriptBytes(challenge, realm, pubkey)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}
export async function signCarrierChallenge(challenge, signer) {
    const transcript = carrierTranscriptBytes(challenge, challenge.local_realm, signer.publicKey);
    const signature = await signer.sign(transcript);
    return {
        ...challenge,
        pubkey: bytesToBase64(signer.publicKey),
        signature: bytesToBase64(signature),
    };
}
export function carrierChallenge(localRealm, replica, opts) {
    return {
        type: "carrier_challenge",
        local_realm: localRealm,
        replica,
        nonce: opts.nonce ?? randomNonce(),
        server_nonce: opts.serverNonce,
        wire_version: opts.wireVersion ?? carrierOpWireVersion,
        session_version: opts.sessionVersion ?? carrierSessionVersion,
    };
}
export async function verifyCarrierHello(challenge, hello, expectedRealm, expectedPubkey, verifier) {
    if (!hello || typeof hello !== "object")
        throw new Error("malformed carrier hello");
    const response = hello;
    if (response.type !== "carrier_hello" ||
        response.realm !== expectedRealm ||
        typeof response.pubkey !== "string" ||
        typeof response.signature !== "string") {
        throw new Error("malformed carrier hello");
    }
    // Undecodable key or signature text is a malformed hello, a permanent refusal like the other hello
    // failures rather than a transient error worth redialing.
    const decode = (text) => {
        try {
            return base64ToBytes(text);
        }
        catch {
            throw new Error("malformed carrier hello");
        }
    };
    const claimedPubkey = decode(response.pubkey);
    if (!bytesEqual(claimedPubkey, expectedPubkey))
        throw new Error("carrier hello pubkey mismatch");
    const signature = decode(response.signature);
    if (signature.length !== 64)
        throw new Error("malformed carrier hello");
    const transcript = carrierTranscriptBytes(challenge, expectedRealm, expectedPubkey);
    let verified = false;
    try {
        verified = await verifier.verify(expectedPubkey, transcript, signature);
    }
    catch {
        verified = false;
    }
    if (!verified)
        throw new Error("carrier hello bad signature");
    return {
        type: "carrier_hello",
        realm: response.realm,
        pubkey: response.pubkey,
        signature: response.signature,
    };
}
export async function connectCarrierWebSocket(opts) {
    // Validate both bounds before any socket exists, so a bad option never leaves one dangling.
    const dialTimeoutMs = carrierTimeoutMs(opts.dialTimeoutMs, carrierDialTimeoutMs, "dial");
    const clientOptions = {
        requestTimeoutMs: carrierTimeoutMs(opts.requestTimeoutMs, carrierRequestTimeoutMs, "request"),
    };
    const WebSocketImpl = opts.webSocket ?? defaultWebSocket();
    const socket = new WebSocketImpl(opts.url);
    const client = new CarrierWebSocketClient(socket, clientOptions);
    const wireVersion = opts.wireVersion ?? carrierOpWireVersion;
    const sessionVersion = opts.sessionVersion ?? carrierSessionVersion;
    const serverNoncePromise = client.receiveServerNonce(wireVersion, sessionVersion);
    // A server that never answers would otherwise hold the handshake open forever: the caller may abort,
    // and the dial deadline bounds it regardless. Both race the handshake, and either loser closes the
    // socket below.
    let onAbort = null;
    const aborted = new Promise((_resolve, reject) => {
        if (opts.signal === undefined)
            return;
        onAbort = () => reject(new Error("carrier connect aborted"));
        if (opts.signal.aborted)
            onAbort();
        else
            opts.signal.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => undefined);
    let dialTimer;
    const dialExpired = new Promise((_resolve, reject) => {
        dialTimer = setTimeout(() => reject(new Error("carrier connect timeout")), dialTimeoutMs);
    });
    dialExpired.catch(() => undefined);
    const handshake = async () => {
        const [, serverNonce] = await Promise.all([waitForOpen(socket), serverNoncePromise]);
        const challenge = carrierChallenge(opts.localRealm, opts.replica, {
            serverNonce,
            wireVersion,
            sessionVersion,
        });
        const hello = await client.request(await signCarrierChallenge(challenge, opts.signer));
        await verifyCarrierHello(challenge, hello, opts.expectedPeerRealm, opts.expectedPeerPubkey, opts.verifier);
    };
    try {
        await Promise.race([handshake(), aborted, dialExpired]);
        return client;
    }
    catch (error) {
        client.close();
        throw error;
    }
    finally {
        clearTimeout(dialTimer);
        if (onAbort !== null)
            opts.signal?.removeEventListener("abort", onAbort);
    }
}
class CarrierAvailabilityRoute {
    unsubscribeRoute;
    baselineValue = null;
    retained = null;
    highestGeneration = null;
    waiter = null;
    closedReason = null;
    unsubscribePromise = null;
    constructor(unsubscribeRoute) {
        this.unsubscribeRoute = unsubscribeRoute;
    }
    get baseline() {
        if (!this.baselineValue)
            throw new Error("carrier availability subscription not established");
        return this.baselineValue;
    }
    establish(baseline) {
        this.baselineValue = baseline;
        if (this.retained && this.retained.generation <= baseline.generation) {
            this.retained = null;
        }
        this.highestGeneration = Math.max(baseline.generation, this.highestGeneration ?? baseline.generation);
    }
    offer(availability) {
        if (this.closedReason !== null)
            return;
        if (this.highestGeneration !== null) {
            if (availability.generation < this.highestGeneration) {
                throw new Error("carrier availability generation regressed");
            }
            if (availability.generation === this.highestGeneration)
                return;
        }
        this.highestGeneration = availability.generation;
        const waiter = this.waiter;
        if (waiter) {
            this.waiter = null;
            waiter.resolve(availability);
        }
        else {
            this.retained = availability;
        }
    }
    next() {
        if (this.closedReason !== null)
            return Promise.reject(this.closedReason);
        if (this.retained) {
            const availability = this.retained;
            this.retained = null;
            return Promise.resolve(availability);
        }
        if (this.waiter)
            return Promise.reject(new Error("carrier availability receive already in flight"));
        return new Promise((resolve, reject) => {
            this.waiter = { resolve, reject };
        });
    }
    unsubscribe() {
        if (!this.unsubscribePromise) {
            this.unsubscribePromise = this.unsubscribeRoute(this).catch((error) => {
                this.unsubscribePromise = null;
                throw error;
            });
        }
        return this.unsubscribePromise;
    }
    close(reason) {
        if (this.closedReason !== null)
            return;
        this.closedReason = reason;
        this.retained = null;
        const waiter = this.waiter;
        this.waiter = null;
        waiter?.reject(reason);
    }
}
const maxCarrierReadPages = 1_024;
const maxCarrierHaveRequestBytes = 48_000;
const maxCarrierReadFrameBytes = 64_000;
// Row 716: a rate-limited read is sent again after 250 ms, doubling to 4 s. One read call sleeps at most
// 10 s in total, under the shells' 30 s per-method deadline.
const firstReadBackoffMs = 250;
const maxReadBackoffMs = 4_000;
const maxReadBackoffTotalMs = 10_000;
// Row 803: the log changed between two pages, so the relay refused the cursor. The read starts again from the
// first page at most twice. Three reads of 1,024 pages fit the relay's 4,096-read burst.
const maxCarrierReadAttempts = 3;
function scheduleWithTimer(wake, ms) {
    const timer = setTimeout(wake, ms);
    return () => clearTimeout(timer);
}
export class CarrierWebSocketClient {
    socket;
    pendingServerNonce = null;
    pendingRequest = null;
    pendingBackoff = null;
    availabilityRoute = null;
    closed = false;
    requestTimeoutMs;
    scheduleReadBackoff;
    constructor(socket, options = {}) {
        this.socket = socket;
        this.requestTimeoutMs = carrierTimeoutMs(options.requestTimeoutMs, carrierRequestTimeoutMs, "request");
        this.scheduleReadBackoff = options.scheduleReadBackoff ?? scheduleWithTimer;
        socket.addEventListener("message", (event) => this.receive(event.data));
        socket.addEventListener("error", (event) => this.failClient(event instanceof Error ? event : new Error("carrier websocket error")));
        socket.addEventListener("close", () => {
            this.closed = true;
            const error = new Error("carrier websocket closed");
            this.rejectServerNonce(error);
            this.rejectPending(error);
            this.closeAvailability(error);
        });
    }
    async advertise() {
        return await this.readPages("frontier", { type: "frontier" });
    }
    async pull(have) {
        let initial = { type: "pull", have: [...new Set(have)].sort() };
        if (textEncoder.encode(JSON.stringify(initial)).length > maxCarrierHaveRequestBytes) {
            initial = { type: "pull", have: [] };
        }
        return this.readPages("pull", initial);
    }
    async readPages(kind, initial) {
        const allowance = { waitedMs: 0 };
        for (let attempt = 1;; attempt++) {
            try {
                return await this.readPagesOnce(kind, initial, allowance);
            }
            catch (error) {
                // Only the relay's own reply restarts a read; a snapshot change this client detects still fails.
                const stale = error instanceof CarrierPeerError && error.reason === "stale_cursor";
                if (!stale || attempt >= maxCarrierReadAttempts)
                    throw error;
            }
        }
    }
    /** One read from the first page. Nothing it gathered survives a throw. */
    async readPagesOnce(kind, initial, allowance) {
        const entries = [];
        const seen = new Set();
        let cursor;
        for (let page = 0; page < maxCarrierReadPages; page++) {
            const response = await this.readRequest(cursor ? { ...initial, cursor } : initial, allowance);
            if (textEncoder.encode(JSON.stringify(response)).length > maxCarrierReadFrameBytes) {
                throw new Error("carrier page exceeds frame budget");
            }
            let values;
            if (kind === "frontier") {
                values = stringListField(response, "ids", "frontier_result");
            }
            else {
                if (!hasType(response, "ops") || !Array.isArray(response.ops)) {
                    throw new Error("malformed carrier ops response");
                }
                values = response.ops;
            }
            const envelope = response;
            const continues = Object.hasOwn(envelope, "next_cursor");
            if (!continues && !cursor)
                return values;
            const ids = values.map((value) => carrierReadEntryId(value, kind));
            if (new Set(ids).size !== ids.length || ids.some((id) => seen.has(id))) {
                throw new Error("carrier pagination made no progress");
            }
            if (kind === "frontier" && (ids.some((id, index) => index > 0 && id <= ids[index - 1]) ||
                (cursor && ids.length > 0 && ids[0] <= cursor.after)))
                throw new Error("carrier pagination made no progress");
            const next = continues
                ? decodeReadCursor(envelope.next_cursor, kind, ids, seen.size, cursor)
                : undefined;
            entries.push(...values);
            for (const id of ids)
                seen.add(id);
            if (!next)
                return entries;
            cursor = next;
        }
        throw new Error("carrier pagination page limit exceeded");
    }
    /**
     * A read refused with `rate_limited` is sent again unchanged, so the pages already held survive. Only
     * reads come through here: a relay or push refusal stays with its caller.
     */
    async readRequest(envelope, allowance) {
        for (let delayMs = firstReadBackoffMs;; delayMs = Math.min(delayMs * 2, maxReadBackoffMs)) {
            try {
                return await this.request(envelope);
            }
            catch (error) {
                if (!(error instanceof CarrierPeerError) || error.reason !== "rate_limited")
                    throw error;
                if (allowance.waitedMs + delayMs > maxReadBackoffTotalMs)
                    throw error;
                allowance.waitedMs += delayMs;
                await this.readBackoff(delayMs);
            }
        }
    }
    // While a delay is pending it holds the one request slot, so nothing interleaves with the read.
    readBackoff(delayMs) {
        if (this.closed)
            return Promise.reject(new Error("carrier websocket closed"));
        if (this.pendingBackoff)
            return Promise.reject(new Error("carrier request already in flight"));
        return new Promise((resolve, reject) => {
            const backoff = { cancel: () => { }, reject };
            this.pendingBackoff = backoff;
            backoff.cancel = this.scheduleReadBackoff(() => {
                if (this.pendingBackoff !== backoff)
                    return;
                this.pendingBackoff = null;
                resolve();
            }, delayMs);
        });
    }
    async push(ops) {
        const response = await this.request({ type: "push", ops });
        if (!hasType(response, "push_result"))
            throw new Error("malformed carrier push response");
        return decodePushReport(response);
    }
    async relay(op) {
        const response = await this.request({ type: "relay", op });
        if (!hasType(response, "relay_result"))
            throw new Error("malformed carrier relay response");
        return decodePushReport(response);
    }
    async status() {
        const response = await this.request({ type: "status" });
        if (!hasType(response, "status_result") || typeof response.phase !== "string") {
            throw new Error("malformed carrier status response");
        }
        return response.phase;
    }
    async stateReport() {
        const response = await this.readRequest({ type: "state" }, { waitedMs: 0 });
        if (!hasType(response, "state_result"))
            throw new Error("malformed carrier state response");
        return decodeStateReport(response);
    }
    async shutdown() {
        const response = await this.request({ type: "shutdown" });
        if (!hasType(response, "shutdown_result"))
            throw new Error("malformed carrier shutdown response");
    }
    async subscribeAvailability() {
        if (this.closed)
            throw new Error("carrier websocket closed");
        if (this.availabilityRoute)
            throw new Error("carrier availability subscription already active");
        const route = new CarrierAvailabilityRoute((activeRoute) => this.unsubscribeAvailability(activeRoute));
        this.availabilityRoute = route;
        try {
            const response = await this.request({ type: "subscribe" });
            let baseline;
            try {
                baseline = decodeAvailability(response, "subscribe_result");
            }
            catch (error) {
                this.failClient(error);
                throw error;
            }
            route.establish(baseline);
            return route;
        }
        catch (error) {
            if (this.availabilityRoute === route)
                this.availabilityRoute = null;
            route.close(error);
            throw error;
        }
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.rejectServerNonce(new Error("carrier websocket closed"));
        this.rejectPending(new Error("carrier websocket closed"));
        this.closeAvailability(new Error("carrier websocket closed"));
        this.socket.close();
    }
    receiveServerNonce(expectedWireVersion, expectedSessionVersion) {
        if (this.closed)
            return Promise.reject(new Error("carrier websocket closed"));
        if (this.pendingServerNonce)
            return Promise.reject(new Error("carrier nonce receive already in flight"));
        if (this.pendingRequest || this.pendingBackoff)
            return Promise.reject(new Error("carrier request already in flight"));
        return new Promise((resolve, reject) => {
            this.pendingServerNonce = {
                expectedWireVersion,
                expectedSessionVersion,
                resolve,
                reject,
            };
        });
    }
    async request(envelope) {
        if (this.closed)
            throw new Error("carrier websocket closed");
        if (this.pendingServerNonce)
            throw new Error("carrier session setup in flight");
        if (this.pendingRequest || this.pendingBackoff)
            throw new Error("carrier request already in flight");
        let pending;
        const response = new Promise((resolve, reject) => {
            pending = { resolve, reject };
            this.pendingRequest = pending;
            try {
                this.socket.send(JSON.stringify(envelope));
            }
            catch (error) {
                if (this.pendingRequest === pending) {
                    this.pendingRequest = null;
                    reject(error);
                }
            }
        });
        // One request is in flight at a time, so a reply that never comes would pin every later call. On
        // expiry the socket fails closed rather than merely rejecting: a reply arriving after the deadline
        // could otherwise be matched to the next request.
        const timer = setTimeout(() => {
            if (this.pendingRequest === pending)
                this.failClient(new Error("carrier request timeout"));
        }, this.requestTimeoutMs);
        let decoded;
        try {
            decoded = await response;
        }
        finally {
            clearTimeout(timer);
        }
        if (hasType(decoded, "error"))
            throw new CarrierPeerError(String(decoded.reason));
        return decoded;
    }
    receive(data) {
        let decoded;
        try {
            decoded = decodeEnvelope(data);
        }
        catch {
            this.failClient(new Error("malformed carrier envelope"));
            return;
        }
        if (hasType(decoded, "ops_available")) {
            const route = this.availabilityRoute;
            if (!route) {
                this.failClient(new Error("unexpected carrier notification"));
                return;
            }
            try {
                route.offer(decodeAvailability(decoded, "ops_available"));
            }
            catch (error) {
                this.failClient(error);
            }
            return;
        }
        const pendingServerNonce = this.pendingServerNonce;
        if (pendingServerNonce) {
            this.pendingServerNonce = null;
            try {
                pendingServerNonce.resolve(decodeCarrierNonce(decoded, pendingServerNonce.expectedWireVersion, pendingServerNonce.expectedSessionVersion));
            }
            catch (error) {
                pendingServerNonce.reject(error);
                this.failClient(error);
            }
            return;
        }
        const pending = this.pendingRequest;
        if (!pending) {
            this.failClient(new Error("unexpected carrier response"));
            return;
        }
        this.pendingRequest = null;
        pending.resolve(decoded);
    }
    rejectPending(reason) {
        const backoff = this.pendingBackoff;
        if (backoff) {
            this.pendingBackoff = null;
            backoff.cancel();
            backoff.reject(reason);
        }
        const pending = this.pendingRequest;
        if (!pending)
            return;
        this.pendingRequest = null;
        pending.reject(reason);
    }
    rejectServerNonce(reason) {
        const pending = this.pendingServerNonce;
        if (!pending)
            return;
        this.pendingServerNonce = null;
        pending.reject(reason);
    }
    failClient(reason) {
        this.rejectServerNonce(reason);
        this.rejectPending(reason);
        this.closeAvailability(reason);
        if (this.closed)
            return;
        this.closed = true;
        this.socket.close();
    }
    async unsubscribeAvailability(route) {
        if (this.availabilityRoute !== route)
            return;
        const response = await this.request({ type: "unsubscribe" });
        if (!hasType(response, "unsubscribe_result")) {
            const error = new Error("malformed carrier unsubscribe response");
            this.failClient(error);
            throw error;
        }
        if (this.availabilityRoute === route) {
            this.availabilityRoute = null;
            route.close(new Error("carrier availability subscription closed"));
        }
    }
    closeAvailability(reason) {
        const route = this.availabilityRoute;
        if (!route)
            return;
        this.availabilityRoute = null;
        route.close(reason);
    }
}
function carrierReadEntryId(value, kind) {
    const id = kind === "frontier" ? value
        : value !== null && typeof value === "object" ? value.id : null;
    if (typeof id !== "string" || id.length !== 43)
        throw new Error("malformed carrier page id");
    return id;
}
function decodeReadCursor(value, kind, ids, count, previous) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("malformed carrier pagination cursor");
    }
    const cursor = value;
    const keys = ["version", "offset", "after", "snapshot", ...(kind === "pull" ? ["have"] : [])];
    if (JSON.stringify(Object.keys(cursor).sort()) !== JSON.stringify(keys.sort()) ||
        textEncoder.encode(JSON.stringify(cursor)).length > 512 || cursor.version !== 1 ||
        !Number.isSafeInteger(cursor.offset) || cursor.offset <= 0 ||
        typeof cursor.after !== "string" || cursor.after.length !== 43 ||
        typeof cursor.snapshot !== "string" || cursor.snapshot.length !== 64 ||
        (kind === "pull" && (typeof cursor.have !== "string" || cursor.have.length !== 64)))
        throw new Error("malformed carrier pagination cursor");
    if (ids.length === 0 || cursor.offset !== count + ids.length || cursor.after !== ids.at(-1)) {
        throw new Error("carrier pagination made no progress");
    }
    if (previous && (cursor.snapshot !== previous.snapshot || cursor.have !== previous.have)) {
        throw new Error("carrier pagination snapshot changed");
    }
    return cursor;
}
export async function syncCarrierOnce(client, localOps, localCarrierFrames, realmByPubkey = {}, options) {
    const peerIds = new Set(await client.advertise());
    const pulledFrames = await client.pull(localOps.map((op) => op.id));
    const pulledCarrierFrames = pulledFrames.map(decodeCarrierOpFrame);
    for (const frame of pulledCarrierFrames) {
        if (frame.replica !== options.expectedReplica) {
            throw new Error(`carrier served foreign replica ${frame.replica}; expected ${options.expectedReplica}`);
        }
        const verification = await verifyCarrierOp(frame, options.verifier);
        if (!verification.valid)
            throw new Error(`carrier op verification failed: ${frame.id}`);
    }
    const pulledOps = carrierOpsToSemanticOps(pulledCarrierFrames, realmByPubkey, options.commandDecoders);
    const peerKnownFrameIds = [];
    const unverifiedCandidateFrames = localCarrierFrames.filter((frame) => {
        let op;
        try {
            op = carrierOpToSemanticOp(frame, realmByPubkey, options.commandDecoders);
        }
        catch {
            return true;
        }
        if (!peerIds.has(op.id))
            return true;
        peerKnownFrameIds.push(carrierFrameId(frame));
        return false;
    });
    const candidateVerification = await Promise.all(unverifiedCandidateFrames.map(async (candidate) => {
        try {
            const frame = decodeCarrierOpFrame(candidate);
            const verification = await verifyCarrierOp(frame, options.verifier);
            return { candidate, id: frame.id, valid: verification.valid };
        }
        catch {
            return { candidate, id: maybeCarrierFrameId(candidate), valid: false };
        }
    }));
    const candidateFrames = candidateVerification
        .filter(({ valid }) => valid)
        .map(({ candidate }) => candidate);
    const unverifiableFrameIds = candidateVerification.flatMap(({ id, valid }) => !valid && id !== null ? [id] : []);
    const submission = options.submission ?? "push";
    const submitted = await submitCarrierFrames(client, candidateFrames, submission, options.onRelayError ?? "throw");
    // A carrier response only ever confirms possession of frames submitted in
    // THIS call: an id it names without having received the frame (a foreign,
    // unbound, or locally unverifiable frame filtered from egress) must not
    // become compactable, or a malicious carrier could silently destroy the
    // frame's persistent retry/warning behavior.
    const submittedFrameIds = new Set(submitted.pushedFrames.flatMap((frame) => {
        const id = maybeCarrierFrameId(frame);
        return id === null ? [] : [id];
    }));
    const peerReportedFrameIds = [
        ...new Set([
            ...peerKnownFrameIds,
            ...[...submitted.pushReport.accepted, ...submitted.confirmedDuplicateIds].filter((id) => submittedFrameIds.has(id)),
        ]),
    ];
    return {
        ops: integrate(localOps, pulledOps),
        pulledFrames,
        pulledOps,
        pushedFrames: submitted.pushedFrames,
        pushReport: submitted.pushReport,
        peerReportedFrameIds,
        unverifiableFrameIds,
        ...(submitted.submitStop ? { submitStop: submitted.submitStop } : {}),
    };
}
async function submitCarrierFrames(client, frames, submission, onRelayError) {
    if (submission === "push") {
        return {
            pushedFrames: frames,
            pushReport: frames.length === 0 ? emptyPushReport() : await client.push(frames),
            confirmedDuplicateIds: [],
        };
    }
    if (!canRelay(client))
        throw new Error("carrier sync client does not support relay");
    const orderedFrames = stableCausalCarrierFrames(frames);
    const pushedFrames = [];
    const pushReport = emptyPushReport();
    const confirmedDuplicateIds = [];
    let submitStop;
    for (const frame of orderedFrames) {
        let report;
        try {
            report = await client.relay(frame);
        }
        catch (error) {
            // Only the relay's own error reply is classified; a transport failure carries no reason and throws.
            const reason = carrierPeerErrorReason(error);
            if (reason === null)
                throw error;
            if (reason !== "rate_limited" && onRelayError !== "stop")
                throw error;
            submitStop = { frameId: frame.id, reason };
            break;
        }
        pushedFrames.push(frame);
        appendPushReport(pushReport, report);
        if (pushReportEmpty(report)) {
            const advertisedIds = new Set(await client.advertise());
            if (advertisedIds.has(frame.id))
                confirmedDuplicateIds.push(frame.id);
        }
    }
    return { pushedFrames, pushReport, confirmedDuplicateIds, ...(submitStop ? { submitStop } : {}) };
}
/** An error reply from the carrier peer (`{type: "error", reason}`); the socket stays open. */
export class CarrierPeerError extends Error {
    reason;
    constructor(reason) {
        super(`carrier peer error: ${reason}`);
        this.reason = reason;
    }
}
const CARRIER_PEER_ERROR_PREFIX = "carrier peer error: ";
/**
 * The reason of a carrier peer error reply, or null for anything else (a transport failure, a timeout, a
 * decode error). A plain `Error` carrying the same message is accepted so scripted clients and fakes that
 * throw one keep working.
 */
export function carrierPeerErrorReason(error) {
    if (error instanceof CarrierPeerError)
        return error.reason;
    if (error instanceof Error && error.message.startsWith(CARRIER_PEER_ERROR_PREFIX))
        return error.message.slice(CARRIER_PEER_ERROR_PREFIX.length);
    return null;
}
function canRelay(client) {
    return typeof client.relay === "function";
}
function stableCausalCarrierFrames(frames) {
    const ops = frames.map((frame) => assertCarrierOpFrame(frame, false));
    const firstIndexById = new Map();
    for (const [index, op] of ops.entries()) {
        if (!firstIndexById.has(op.id))
            firstIndexById.set(op.id, index);
    }
    const indegree = ops.map(() => 0);
    const dependents = ops.map(() => []);
    for (const [index, op] of ops.entries()) {
        const localDependencies = new Set();
        for (const dependencyId of op.deps) {
            const dependencyIndex = firstIndexById.get(dependencyId);
            if (dependencyIndex !== undefined)
                localDependencies.add(dependencyIndex);
        }
        indegree[index] = localDependencies.size;
        for (const dependencyIndex of localDependencies)
            dependents[dependencyIndex]?.push(index);
    }
    const ready = indegree.flatMap((degree, index) => (degree === 0 ? [index] : []));
    const ordered = [];
    while (ready.length > 0) {
        ready.sort((left, right) => left - right);
        const index = ready.shift();
        if (index === undefined)
            break;
        ordered.push(ops[index]);
        for (const dependent of dependents[index] ?? []) {
            indegree[dependent] = (indegree[dependent] ?? 0) - 1;
            if (indegree[dependent] === 0)
                ready.push(dependent);
        }
    }
    if (ordered.length !== ops.length)
        throw new Error("carrier frame dependency cycle");
    return ordered;
}
function appendPushReport(target, report) {
    target.accepted.push(...report.accepted);
    target.quarantined.push(...report.quarantined);
    target.rejected.push(...report.rejected);
    target.pending.push(...report.pending);
}
function pushReportEmpty(report) {
    return (report.accepted.length === 0 &&
        report.quarantined.length === 0 &&
        report.rejected.length === 0 &&
        report.pending.length === 0);
}
function carrierFrameId(frame) {
    if (frame && typeof frame === "object" && typeof frame.id === "string") {
        return frame.id;
    }
    throw new Error("carrier frame missing id");
}
function maybeCarrierFrameId(frame) {
    if (frame && typeof frame === "object" && typeof frame.id === "string") {
        return frame.id;
    }
    return null;
}
export function carrierOpsToSemanticOps(frames, realmByPubkey = {}, commandDecoders) {
    // Row 213: one frame outside the grammar refuses the batch, so every frame is read before a
    // decoder of the caller runs.
    return frames.map(readCarrierFrame).map((read) => semanticOp(read, realmByPubkey, commandDecoders));
}
/**
 * Read one op frame, or throw. It admits what BEAM `Wire.decode_op/1` admits: an integer up to
 * 2^64-1 at any position is that operation's own evidence and never refuses the frame (row 769).
 */
export function decodeCarrierOpFrame(frame) {
    return assertCarrierOpFrame(frame, true);
}
/** The same reader. It differed while the generic one refused a high command argument (rows 336, 769). */
export const decodeCarrierCommandJudgeFrame = decodeCarrierOpFrame;
export function carrierOpToSemanticOp(frame, realmByPubkey = {}, commandDecoders) {
    return semanticOp(readCarrierFrame(frame), realmByPubkey, commandDecoders);
}
/**
 * Row 213: a term outside the grammar refuses the frame, as on BEAM. What is read later is copied
 * here, so a decoder that runs for one frame cannot change another. Only an authority body is read
 * again in its wire form.
 */
function readCarrierFrame(frame) {
    const op = assertCarrierOpFrame(frame, false);
    try {
        const body = decodeCarrierTerm(op.body);
        const capTerm = decodeCarrierTerm(op.cap);
        const wire = op.kind === "authority" ? copyTerm(op.body) : op.body;
        return { op: { ...op, deps: [...op.deps], body: wire }, body, capTerm };
    }
    catch {
        throw new Error("malformed carrier op");
    }
}
/**
 * A copy of the containers of a term that `decodeCarrierTerm` has read, so to its depth bound. A
 * delegation is not read in this form, and what it holds besides is not walked.
 */
function copyTerm(term) {
    switch (term[0]) {
        case "list":
        case "tuple":
        case "mapset":
            return [term[0], term[1].map(copyTerm)];
        case "map":
            return ["map", term[1].map(([key, value]) => [copyTerm(key), copyTerm(value)])];
        default:
            return [...term];
    }
}
function semanticOp({ op, body, capTerm }, realmByPubkey, commandDecoders) {
    let payload;
    let cap;
    let structuralError;
    let authorityInputReason;
    // This catch keeps only what the judge holds against one op.
    try {
        if (continuationOutsideSucceedShape(op.kind, op.body)) {
            const family = continuationFamily(op.replica);
            authorityInputReason = family === "legacy" ? "unauthorized_continuation" :
                family === "unsupported" ? "unsupported_authority_profile" : "malformed_term";
            payload = neutralPayload("succeed");
        }
        else {
            payload = payloadFromBody(op.kind, body, realmByPubkey, op.body, commandDecoders);
        }
        cap = capabilityId(capTerm);
    }
    catch {
        payload = neutralPayload("malformed_term");
        cap = null;
        structuralError = "malformed_term";
        authorityInputReason = undefined;
    }
    return {
        id: op.id,
        replica: op.replica,
        deps: op.deps,
        kind: op.kind,
        author: realmForPubkey(op.author, realmByPubkey),
        authorPubkey: op.author,
        field: payload.field,
        mutation: payload.mutation,
        value: payload.value,
        hash: op.id,
        command: payload.command,
        ...(commandDecoders?.product === undefined ? {} : { decodedProduct: commandDecoders.product }),
        ...(payload.effects === undefined ? {} : { effects: payload.effects }),
        ...(payload.commandArgs === undefined ? {} : { commandArgs: payload.commandArgs, authorPubkey: op.author }),
        ...(payload.commandError === undefined
            ? {}
            : { commandError: payload.commandError }),
        ...(structuralError === undefined ? {} : { structuralError }),
        ...(authorityInputReason === undefined ? {} : { authorityInputReason }),
        cap,
        ...(payload.authority === undefined ? {} : { authority: payload.authority.type === "beacon" && payload.authority.certificate !== undefined
                ? { ...payload.authority, authorPubkey: op.author } : payload.authority }),
        ...(payload.consent === undefined
            ? {}
            : { consent: { ...payload.consent, authorPub: op.author } }),
    };
}
/**
 * A `continuation_v1` proof whose body is not `{succeed, role, delegation, proof}`. BEAM refuses
 * it by name in every family and introduces no delegation from it.
 */
function continuationOutsideSucceedShape(kind, body) {
    if (kind !== "authority" || body[0] !== "tuple")
        return false;
    const [command, , delegation, proof] = body[1];
    if (command?.[0] !== "atom" || command[1] !== "succeed" || proof?.[0] !== "tuple" ||
        (body[1].length === 4 && delegation?.[0] === "delegation"))
        return false;
    const tag = proof[1][0];
    return tag?.[0] === "atom" && tag[1] === "continuation_v1";
}
/**
 * Deterministic `Lattice.Canonical` bytes for the JS value subset the client
 * signs over (nil/bool/uint/string/bytes/array). Strings and byte arrays both
 * encode as CBOR major-2, exactly like Elixir binaries.
 */
export function canonicalTerm(value) {
    if (value === null)
        return bytes(0xf6);
    if (value === false)
        return bytes(0xf4);
    if (value === true)
        return bytes(0xf5);
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0)
            throw new Error(`unsupported canonical integer: ${value}`);
        return major(0, BigInt(value));
    }
    if (typeof value === "string") {
        const encoded = textEncoder.encode(value);
        return concat(major(2, BigInt(encoded.length)), encoded);
    }
    if (value instanceof Uint8Array) {
        return concat(major(2, BigInt(value.length)), value);
    }
    if (Array.isArray(value)) {
        return concat(major(4, BigInt(value.length)), ...value.map(canonicalTerm));
    }
    throw new Error(`unsupported canonical term: ${String(value)}`);
}
function major(majorType, n) {
    if (n < 0n || n > uint64Max)
        throw new Error(`unsupported canonical integer: ${n}`);
    if (n < 24n)
        return bytes((majorType << 5) | Number(n));
    if (n < 256n)
        return bytes((majorType << 5) | 24, Number(n));
    if (n < 65536n)
        return bytes((majorType << 5) | 25, Number(n >> 8n), Number(n & 0xffn));
    if (n < 4294967296n) {
        return bytes((majorType << 5) | 26, Number((n >> 24n) & 0xffn), Number((n >> 16n) & 0xffn), Number((n >> 8n) & 0xffn), Number(n & 0xffn));
    }
    return bytes((majorType << 5) | 27, Number((n >> 56n) & 0xffn), Number((n >> 48n) & 0xffn), Number((n >> 40n) & 0xffn), Number((n >> 32n) & 0xffn), Number((n >> 24n) & 0xffn), Number((n >> 16n) & 0xffn), Number((n >> 8n) & 0xffn), Number(n & 0xffn));
}
function canonicalAtom(value) {
    return concat(major(6, BigInt(atomTag)), canonicalTerm(value));
}
function canonicalTuple(values) {
    return concat(major(6, BigInt(tupleTag)), canonicalTerm(values));
}
function decodeCarrierTerm(term, depth = maxTermDepth) {
    const [tag] = term;
    const expectedLength = tag === "nil" ? 1 : 2;
    if (term.length !== expectedLength) {
        throw new Error("malformed carrier term arity");
    }
    switch (tag) {
        case "nil":
            return null;
        case "bool":
            if (typeof term[1] !== "boolean")
                throw new Error("malformed bool term");
            return term[1];
        case "int":
            return parseCarrierInteger(term[1]);
        case "bin": {
            if (typeof term[1] !== "string")
                throw new Error("malformed binary term");
            const bytes = base64ToBytes(term[1]);
            return { type: "bin", bytes, text: termTextDecoder.decode(bytes) };
        }
        case "atom": {
            if (typeof term[1] !== "string")
                throw new Error("malformed atom term");
            return { type: "atom", value: term[1] };
        }
        case "list": {
            if (depth <= 0)
                throw new Error("malformed carrier term depth");
            if (!Array.isArray(term[1]))
                throw new Error("malformed list term");
            return { type: "list", values: term[1].map((value) => decodeCarrierTerm(value, depth - 1)) };
        }
        case "tuple": {
            if (depth <= 0)
                throw new Error("malformed carrier term depth");
            if (!Array.isArray(term[1]))
                throw new Error("malformed tuple term");
            return { type: "tuple", values: term[1].map((value) => decodeCarrierTerm(value, depth - 1)) };
        }
        case "map": {
            if (depth <= 0)
                throw new Error("malformed carrier term depth");
            if (!Array.isArray(term[1]))
                throw new Error("malformed map term");
            const pairs = term[1].map((pair) => {
                if (!Array.isArray(pair) || pair.length !== 2) {
                    throw new Error("malformed map pair");
                }
                return [decodeCarrierTerm(pair[0], depth - 1), decodeCarrierTerm(pair[1], depth - 1)];
            });
            refuseRepeated(term[1].map((pair) => pair[0]));
            return { type: "map", pairs };
        }
        case "mapset": {
            if (depth <= 0)
                throw new Error("malformed carrier term depth");
            if (!Array.isArray(term[1]))
                throw new Error("malformed mapset term");
            const values = term[1].map((value) => decodeCarrierTerm(value, depth - 1));
            refuseRepeated(term[1]);
            return { type: "mapset", values };
        }
        case "delegation": {
            if (!isCarrierDelegation(term[1])) {
                throw new Error("malformed delegation term");
            }
            base64ToBytes(term[1].issuer);
            base64ToBytes(term[1].audience);
            base64ToBytes(term[1].sig);
            // The name lists are read later, so the caller keeps no hold on them.
            return { ...term[1], ops: [...term[1].ops], roles: [...term[1].roles], type: "delegation" };
        }
    }
    throw new Error("malformed carrier term");
}
/** Row 807: one rule for repeated entries. */
function refuseRepeated(terms) {
    if (new Set(terms.map(termIdentity)).size !== terms.length)
        throw new Error("repeated map key or mapset element");
}
/**
 * One spelling per value, as `Lattice.Carrier.Wire` compares decoded terms: integers by value, map
 * pairs, mapset elements and delegation names in any order. Only for a term `decodeCarrierTerm` has
 * read. Each part delimits itself, so parts are joined as they are.
 */
function termIdentity(term) {
    switch (term[0]) {
        case "nil":
            return "n";
        case "bool":
            return term[1] ? "T" : "F";
        case "int":
            return `i${BigInt(term[1])};`;
        case "bin":
            return `b${JSON.stringify(term[1])}`;
        case "atom":
            return `a${JSON.stringify(term[1])}`;
        case "list":
            return `[${term[1].map(termIdentity).join("")}]`;
        case "tuple":
            return `(${term[1].map(termIdentity).join("")})`;
        case "map":
            return `{${term[1].map(([key, value]) => termIdentity(key) + termIdentity(value)).sort().join("")}}`;
        case "mapset":
            return `<${term[1].map(termIdentity).sort().join("")}>`;
        case "delegation": {
            const d = term[1];
            const names = (values) => [...new Set(values)].sort();
            return `d${JSON.stringify([d.id, d.replica, d.issuer, d.audience, d.parent_id,
                names(d.ops), names(d.roles), d.live, d.sig, d.expires_epoch ?? null])}`;
        }
    }
}
const authorityArity = new Map([
    ["genesis", 3], ["grant", 2], ["transfer", 4], ["succeed", 4], ["revoke", 2], ["heartbeat", 3],
]);
const delegationPosition = new Map([
    ["genesis", 1], ["grant", 1], ["transfer", 2], ["succeed", 2],
]);
function payloadFromBody(kind, body, realmByPubkey, rawBody, commandDecoders) {
    if (kind === "command") {
        if (!isTuple(body) || body.values.length !== 2) {
            return neutralPayload("command", "malformed_command");
        }
        const args = listValuesOrNull(body.values[1]);
        if (args === null) {
            return neutralPayload("command", "malformed_command");
        }
        const command = atomValue(body.values[0]);
        if (command === null) {
            return body.values[0] === null
                ? neutralPayload("malformed_command", "malformed_command")
                : neutralPayload(commandAuditLabel(body.values[0]), "unknown_command");
        }
        const decoder = commandDecoders === undefined
            ? townshipCommandDecoders.get(command) ?? toolshedCommandDecoders.get(command) ?? policyCommandDecoders.get(command)
            : commandDecoders.get(command);
        if (decoder === undefined) {
            return neutralPayload(command, "unknown_command");
        }
        if (args.length !== decoder.arity) {
            return neutralPayload(command, "bad_command_arity");
        }
        // The built-in tables hold no high integer. A new command cannot carry one (row 769), so this
        // is only an operation some log already stores.
        if (commandDecoders === undefined)
            refuseHighIntegers(args);
        try {
            return decoder.decode(args, realmByPubkey);
        }
        catch (error) {
            if (error instanceof HighIntegerRefusal)
                throw error;
            return neutralPayload(command, "malformed_command");
        }
    }
    if (kind === "authority" && isTuple(body)) {
        // BEAM matches no authority shape without an atom head, so `{}` is inert too.
        const command = atomValue(body.values[0]);
        if (command === null)
            return neutralPayload(kind);
        // Every family uses BEAM's exact authority tuple shapes; any other arity is retained as
        // inert signed history. `beacon` has two shapes and is checked in its own case.
        const arity = authorityArity.get(command);
        if (arity !== undefined && body.values.length !== arity)
            return neutralPayload(kind);
        // So is a shape that names a delegation and holds another term in its place.
        const introduced = delegationPosition.get(command);
        if (introduced !== undefined && !isDelegation(body.values[introduced]))
            return neutralPayload(kind);
        switch (command) {
            case "genesis": {
                const delegation = delegationTerm(body.values[1]);
                const beaconPolicy = witnessedBeaconPolicy(atomKeyedEntries(body.values[2])?.get("__beacon__"));
                const policies = successionPolicies(body.values[2], realmByPubkey);
                const rawPolicies = rawBody[0] === "tuple" ? rawBody[1][2] : undefined;
                const continuationTerm = rawMapValue(rawPolicies, "__continuation__");
                const continuationProfile = continuationTerm === undefined ? null : continuationProfileFromCarrierTerm(continuationTerm);
                // A Sim genesis self-grant carries exactly the replica's authority
                // roles (canonically sorted), so the first role names the authority
                // field this genesis writes — "clerk" for Township.Matter, "custody"
                // for Toolshed.Tool. The delegation evidence must be retained either
                // way, or the whole capability chain collapses to no_capability.
                const role = delegation.roles[0];
                const authority = {
                    type: "genesis",
                    delegation: delegationEvidence(delegation, realmByPubkey),
                    ...(policies === undefined ? {} : { policies }),
                    beaconPolicy,
                    continuationProfile,
                };
                if (role !== undefined) {
                    return {
                        field: role,
                        mutation: "write",
                        value: realmForPubkey(delegation.issuer, realmByPubkey),
                        command: `genesis ${role}`,
                        authority,
                        effects: [...new Set(delegation.roles)].map((field) => ({
                            field, mutation: "write", value: realmForPubkey(delegation.issuer, realmByPubkey),
                        })),
                    };
                }
                return { ...neutralPayload("genesis"), authority };
            }
            case "heartbeat": {
                const role = authorityRole(body.values[1]);
                return {
                    ...neutralPayload(`heartbeat ${role}`),
                    authority: { type: "heartbeat", role, atTick: tickValue(body.values[2]) },
                };
            }
            case "transfer": {
                const role = authorityRole(body.values[1]);
                const delegation = delegationTerm(body.values[2]);
                return {
                    ...holderPayload("transfer", role, realmForPubkey(delegation.audience, realmByPubkey)),
                    authority: {
                        type: "transfer",
                        role,
                        delegation: delegationEvidence(delegation, realmByPubkey),
                        atTick: tickValue(body.values[3]),
                    },
                };
            }
            case "succeed": {
                const rawProof = rawBody[0] === "tuple" ? rawBody[1][3] : undefined;
                const role = authorityRole(body.values[1]);
                const delegation = delegationTerm(body.values[2]);
                const proof = successionProof(body.values[3], rawProof);
                return {
                    ...holderPayload("succeed", role, realmForPubkey(delegation.audience, realmByPubkey)),
                    authority: {
                        type: "succeed",
                        role,
                        delegation: delegationEvidence(delegation, realmByPubkey),
                        proof,
                    },
                };
            }
            case "grant": {
                const delegation = delegationTerm(body.values[1]);
                return {
                    ...neutralPayload(`grant ${realmForPubkey(delegation.audience, realmByPubkey)}`),
                    authority: {
                        type: "grant",
                        delegation: delegationEvidence(delegation, realmByPubkey),
                    },
                };
            }
            case "revoke": {
                // An id that is not text names no delegation, and neither does "": every introduced id
                // is a content hash. Reduction then refuses the revoke like any other unknown id.
                const delegationId = binaryUtf8(body.values[1]) ?? "";
                return {
                    ...neutralPayload(`revoke ${delegationId}`),
                    authority: { type: "revoke", delegationId },
                };
            }
            case "beacon": {
                // R03's witnessed branch must precede R09's exact legacy-shape guard.
                if (body.values.length === 3) {
                    // The witnessed horizon is MAX_SAFE_INTEGER, for the body epoch and the claimed one:
                    // BEAM `malformed_tick_body?/1` makes the whole operation `malformed_term`.
                    const epochTerm = body.values[1];
                    if (isHighInteger(epochTerm) || isHighInteger(claimedEpoch(body.values[2]))) {
                        throw new Error("beacon epoch beyond the witnessed horizon");
                    }
                    const epoch = typeof epochTerm === "number" && Number.isSafeInteger(epochTerm) ? epochTerm : null;
                    return {
                        ...neutralPayload(`beacon ${epoch ?? "malformed"}`),
                        authority: { type: "beacon", epoch, certificate: witnessedBeaconCertificate(body.values[2]) },
                    };
                }
                // BEAM ignores unsupported tuple shapes; extra fields must not turn
                // retained evidence into an epoch that can lapse a delegation lease.
                if (body.values.length !== 2)
                    return neutralPayload(kind);
                // Plan 149: retain the epoch as evidence even when malformed — a
                // non-integer epoch quarantines :stale_beacon in the oracle, so the
                // decode must not throw before the reducer can reach that verdict.
                const epochTerm = body.values[1];
                const epoch = typeof epochTerm === "number" && Number.isSafeInteger(epochTerm) ? epochTerm :
                    isHighInteger(epochTerm) ? epochTerm.value.toString() : null;
                return {
                    ...neutralPayload(`beacon ${epoch ?? "malformed"}`),
                    authority: { type: "beacon", epoch },
                };
            }
        }
    }
    return neutralPayload(kind);
}
function claimedEpoch(certificate) {
    return atomKeyedEntries(atomKeyedEntries(certificate)?.get("claim"))?.get("epoch");
}
/** A role that is not an atom names no declared role; "" matches none in any schema. */
function authorityRole(term) {
    return atomValue(term) ?? "";
}
/** The holder write a role op requests; without a role it writes nothing but keeps its evidence. */
function holderPayload(command, role, value) {
    if (role === "")
        return neutralPayload(command);
    return { field: role, mutation: "write", value, command: `${command} ${role}` };
}
function neutralPayload(command, commandError) {
    return {
        field: "__authority",
        mutation: "write",
        value: null,
        command,
        ...(commandError === undefined ? {} : { commandError }),
    };
}
function assertCarrierOpFrame(frame, validateTerms) {
    if (!frame || typeof frame !== "object")
        throw new Error("malformed carrier op");
    const op = frame;
    if (op.v !== 1 ||
        typeof op.id !== "string" ||
        typeof op.replica !== "string" ||
        typeof op.author !== "string" ||
        !Array.isArray(op.deps) ||
        !op.deps.every((dep) => typeof dep === "string") ||
        !isOpKind(op.kind) ||
        !Array.isArray(op.body) ||
        !Array.isArray(op.cap) ||
        typeof op.sig !== "string") {
        throw new Error("malformed carrier op");
    }
    const carrierFrame = op;
    // Plan 190: an off-list name refuses the frame here, outside the term-decoding catch
    // below and the semantic catch-all, so no refused name is retained as an op. BEAM
    // refuses the same bytes, and a batch that holds one such frame yields no ops.
    assertWireVocabulary(carrierFrame);
    try {
        base64ToBytes(carrierFrame.author);
        base64ToBytes(carrierFrame.sig);
        if (validateTerms) {
            decodeCarrierTerm(carrierFrame.body);
            decodeCarrierTerm(carrierFrame.cap);
        }
    }
    catch {
        throw new Error("malformed carrier op");
    }
    return carrierFrame;
}
/**
 * Throw if a carrier frame's body, cap or any nested delegation names an atom outside
 * `WIRE_VOCABULARY`. Admission depends only on the frame bytes and that list, as on BEAM.
 */
export function assertWireVocabulary(frame) {
    if (typeof frame !== "object" || frame === null || Array.isArray(frame))
        return;
    assertWireVocabularyTerm(Reflect.get(frame, "body"));
    assertWireVocabularyTerm(Reflect.get(frame, "cap"));
}
function isOpKind(value) {
    return value === "command" || value === "authority" || value === "inbox" || value === "tombstone";
}
function isTuple(term) {
    return typeof term === "object" && term !== null && "type" in term && term.type === "tuple";
}
function listValues(term) {
    if (typeof term === "object" && term !== null && "type" in term && term.type === "list")
        return term.values;
    throw new Error("expected list term");
}
function commandValue(term) {
    if (term === undefined)
        throw new Error("missing command value");
    if (term === null || typeof term === "boolean" || typeof term === "number") {
        return term;
    }
    if (term.type === "bin")
        return term.text;
    if (term.type === "atom")
        return term.value;
    if (term.type === "list" || term.type === "tuple") {
        return term.values.map(commandValue);
    }
    if (term.type === "mapset") {
        return term.values.map(commandValue);
    }
    if (term.type === "map") {
        return Object.fromEntries(term.pairs.map(([key, value]) => [
            String(commandValue(key)),
            commandValue(value),
        ]));
    }
    if (term.type === "delegation") {
        const { type: _type, ...delegation } = term;
        return delegation;
    }
    throw new Error("unsupported integer precision");
}
function isHighInteger(term) {
    return typeof term === "object" && term !== null && term.type === "opaque_high_integer";
}
function containsHighInteger(term) {
    if (typeof term !== "object" || term === null)
        return false;
    if (term.type === "list" || term.type === "tuple" || term.type === "mapset")
        return term.values.some(containsHighInteger);
    if (term.type === "map")
        return term.pairs.some((pair) => pair.some(containsHighInteger));
    return isHighInteger(term);
}
function commandAuditLabel(term) {
    try {
        return String(commandValue(term));
    }
    catch {
        return "unknown_command";
    }
}
function binBytes(term) {
    if (typeof term === "object" && term !== null && "type" in term && term.type === "bin")
        return term.bytes;
    throw new Error("expected bin term");
}
/**
 * `cap` may hold any signable term. One that is not text cites no delegation: a command then has
 * no capability, and no other kind of op reads its `cap`.
 */
function capabilityId(term) {
    return binaryUtf8(term);
}
function delegationTerm(term) {
    if (isDelegation(term))
        return term;
    throw new Error("expected delegation term");
}
function isDelegation(term) {
    return typeof term === "object" && term !== null && term.type === "delegation";
}
/** A logical tick, BEAM `Authority.valid_tick?/1`: any integer from 0 to 2^64-1. */
function tickOrNull(term) {
    if (isHighInteger(term))
        return term.value;
    const value = nonNegativeInteger(term);
    return value === null ? null : BigInt(value);
}
function tickValue(term) {
    const tick = tickOrNull(term);
    if (tick === null)
        throw new Error("expected integer term");
    return tick;
}
function delegationEvidence(delegation, realmByPubkey) {
    return {
        id: delegation.id,
        replica: delegation.replica,
        issuer: delegation.issuer,
        audience: delegation.audience,
        issuerRealm: realmForPubkey(delegation.issuer, realmByPubkey),
        audienceRealm: realmForPubkey(delegation.audience, realmByPubkey),
        parentId: delegation.parent_id,
        ops: [...delegation.ops],
        roles: [...delegation.roles],
        live: delegation.live,
        sig: delegation.sig,
        ...(delegation.expires_epoch === undefined
            ? {}
            : { expiresEpoch: delegation.expires_epoch }),
    };
}
function witnessedBeaconPolicy(term) {
    const policy = exactAtomMap(term, [
        "mode",
        "version",
        "witnesses",
        "threshold",
        "max_epoch_step",
    ]);
    const version = nonNegativeInteger(policy?.get("version"));
    const threshold = nonNegativeInteger(policy?.get("threshold"));
    const maxEpochStep = nonNegativeInteger(policy?.get("max_epoch_step"));
    const witnesses = listValuesOrNull(policy?.get("witnesses"))?.map((entry) => binaryBytes(entry, 32));
    if (atomValue(policy?.get("mode")) !== "witnessed" ||
        version === null ||
        threshold === null ||
        maxEpochStep === null ||
        witnesses === undefined ||
        witnesses.some((entry) => entry === null))
        return null;
    return {
        mode: "witnessed",
        version,
        threshold,
        maxEpochStep,
        witnesses: witnesses.map(bytesToBase64),
    };
}
function witnessedBeaconCertificate(term) {
    const certificate = exactAtomMap(term, ["claim", "signatures"]);
    const claim = exactAtomMap(certificate?.get("claim"), [
        "version",
        "replica",
        "epoch",
        "author",
        "deps",
    ]);
    const version = nonNegativeInteger(claim?.get("version"));
    const replica = binaryUtf8(claim?.get("replica"));
    const epoch = nonNegativeInteger(claim?.get("epoch"));
    const author = binaryBytes(claim?.get("author"), 32);
    const deps = listValuesOrNull(claim?.get("deps"))?.map(binaryUtf8);
    const signatures = listValuesOrNull(certificate?.get("signatures"))?.map(witnessedSignature);
    if (version === null ||
        replica === null ||
        epoch === null ||
        author === null ||
        deps === undefined ||
        deps.some((entry) => entry === null) ||
        signatures === undefined ||
        signatures.some((entry) => entry === null))
        return null;
    return {
        claim: {
            version,
            replica,
            epoch,
            author: bytesToBase64(author),
            deps: deps,
        },
        signatures: signatures,
    };
}
function successionPolicies(term, realmByPubkey) {
    if (typeof term !== "object" || term === null || !("type" in term) || term.type !== "map") {
        return undefined;
    }
    const policies = {};
    for (const [roleTerm, policyTerm] of term.pairs) {
        const role = atomValue(roleTerm);
        // `__beacon__` and `__continuation__` are read by their own decoders, not as role policies.
        if (role === null || role === "__beacon__" || role === "__continuation__")
            continue;
        const policy = atomKeyedEntries(policyTerm);
        const successorBytes = binaryBytes(policy?.get("successor"), 32);
        // The last valid genesis decides a role's policy even when the value names no usable
        // successor, so retain it: skipping it would leave an earlier genesis's policy in force.
        if (policy === null || successorBytes === null) {
            policies[role] = { mode: "invalid", successorRealm: "", successor: "", shape: "successorless" };
            continue;
        }
        const successor = bytesToBase64(successorBytes);
        const successorRealm = realmForPubkey(successor, realmByPubkey);
        const hasDormantTicks = policy.has("dormant_ticks");
        const hasRecovery = policy.has("recovery");
        if (hasDormantTicks && hasRecovery) {
            policies[role] = { mode: "invalid", successorRealm, successor, shape: "conflicting" };
            continue;
        }
        if (!hasDormantTicks && !hasRecovery) {
            policies[role] = { mode: "invalid", successorRealm, successor, shape: "unarmed" };
            continue;
        }
        if (hasDormantTicks) {
            const dormantTicks = tickOrNull(policy.get("dormant_ticks"));
            policies[role] =
                dormantTicks === null
                    ? { mode: "invalid", successorRealm, successor, shape: "malformed_dormant" }
                    : { mode: "legacy", successorRealm, successor, dormantTicks };
            continue;
        }
        const recovery = witnessedRecoveryPolicy(policy.get("recovery"));
        policies[role] =
            recovery === null
                ? { mode: "invalid", successorRealm, successor, shape: "malformed_recovery" }
                : { mode: "witnessed", successorRealm, successor, recovery };
    }
    return Object.keys(policies).length > 0 ? policies : undefined;
}
function rawMapValue(term, key) {
    if (term?.[0] !== "map")
        return undefined;
    const entries = term[1].filter(([k]) => k[0] === "atom" && k[1] === key);
    return entries.length === 1 ? entries[0][1] : undefined;
}
function successionProof(term, raw) {
    if (raw?.[0] === "tuple" && raw[1][0]?.[0] === "atom" && raw[1][0][1] === "continuation_v1") {
        return { mode: "continuation", certificate: raw[1].length === 2 ? continuationCertificateFromCarrierTerm(raw[1][1]) : null };
    }
    const atTick = tickOrNull(term);
    if (atTick !== null)
        return { mode: "legacy", atTick };
    if (term !== undefined &&
        isTuple(term) &&
        term.values.length === 2 &&
        atomValue(term.values[0]) === "witnessed") {
        return { mode: "witnessed", certificate: witnessedCertificate(term.values[1]) };
    }
    return { mode: "invalid" };
}
function witnessedRecoveryPolicy(term) {
    const policy = exactAtomMap(term, ["mode", "version", "witnesses", "threshold"]);
    const mode = atomValue(policy?.get("mode"));
    const version = nonNegativeInteger(policy?.get("version"));
    const threshold = nonNegativeInteger(policy?.get("threshold"));
    const witnessTerms = listValuesOrNull(policy?.get("witnesses"));
    const witnessBytes = witnessTerms?.map((witness) => binaryBytes(witness, 32));
    if (mode !== "witnessed" ||
        version === null ||
        threshold === null ||
        witnessBytes === undefined ||
        witnessBytes.some((witness) => witness === null)) {
        return null;
    }
    return {
        mode: "witnessed",
        version,
        witnesses: witnessBytes.map(bytesToBase64),
        threshold,
    };
}
function witnessedCertificate(term) {
    const certificate = exactAtomMap(term, ["claim", "signatures"]);
    const claim = witnessedClaim(certificate?.get("claim"));
    const signatureTerms = listValuesOrNull(certificate?.get("signatures"));
    const signatures = signatureTerms?.map(witnessedSignature);
    if (claim === null ||
        signatures === undefined ||
        signatures.some((signature) => signature === null)) {
        return null;
    }
    return { claim, signatures: signatures };
}
function witnessedClaim(term) {
    const claim = exactAtomMap(term, [
        "version",
        "replica",
        "role",
        "holder",
        "holder_epoch",
        "successor",
        "policy_id",
    ]);
    // Any version but 1 is unsupported, so the exact value of a high one decides nothing.
    const claimed = claim?.get("version");
    const version = isHighInteger(claimed) ? Number.MAX_SAFE_INTEGER : nonNegativeInteger(claimed);
    const replica = binaryUtf8(claim?.get("replica"));
    const role = atomValue(claim?.get("role"));
    const holderBytes = binaryBytes(claim?.get("holder"), 32);
    const holderEpoch = binaryUtf8(claim?.get("holder_epoch"));
    const successorBytes = binaryBytes(claim?.get("successor"), 32);
    const policyId = binaryUtf8(claim?.get("policy_id"));
    if (version === null ||
        replica === null ||
        role === null ||
        holderBytes === null ||
        holderEpoch === null ||
        successorBytes === null ||
        policyId === null) {
        return null;
    }
    return {
        version,
        replica,
        role,
        holder: bytesToBase64(holderBytes),
        holderEpoch,
        successor: bytesToBase64(successorBytes),
        policyId,
    };
}
function witnessedSignature(term) {
    const entry = exactAtomMap(term, ["witness", "signature"]);
    const witness = binaryBytes(entry?.get("witness"), 32);
    const signature = binaryBytes(entry?.get("signature"));
    return witness === null || signature === null
        ? null
        : { witness: bytesToBase64(witness), signature: bytesToBase64(signature) };
}
function exactAtomMap(term, expectedKeys) {
    const map = atomMap(term);
    if (map === null || map.size !== expectedKeys.length)
        return null;
    return expectedKeys.every((key) => map.has(key)) ? map : null;
}
function atomMap(term) {
    if (typeof term !== "object" ||
        term === null ||
        !("type" in term) ||
        term.type !== "map") {
        return null;
    }
    const entries = new Map();
    for (const [keyTerm, valueTerm] of term.pairs) {
        const key = atomValue(keyTerm);
        if (key === null || entries.has(key))
            return null;
        entries.set(key, valueTerm);
    }
    return entries;
}
/** The atom-keyed entries of a map, for readers that look keys up and ignore the others. */
function atomKeyedEntries(term) {
    if (typeof term !== "object" || term === null || !("type" in term) || term.type !== "map")
        return null;
    return atomMap({ type: "map", pairs: term.pairs.filter(([key]) => atomValue(key) !== null) });
}
function atomValue(term) {
    return typeof term === "object" &&
        term !== null &&
        "type" in term &&
        term.type === "atom" &&
        typeof term.value === "string"
        ? term.value
        : null;
}
function listValuesOrNull(term) {
    return typeof term === "object" && term !== null && "type" in term && term.type === "list"
        ? term.values
        : null;
}
function nonNegativeInteger(term) {
    return typeof term === "number" && Number.isSafeInteger(term) && term >= 0 ? term : null;
}
function binaryBytes(term, length) {
    if (typeof term !== "object" ||
        term === null ||
        !("type" in term) ||
        term.type !== "bin" ||
        (length !== undefined && term.bytes.length !== length)) {
        return null;
    }
    return new Uint8Array(term.bytes);
}
function binaryUtf8(term) {
    const value = binaryBytes(term);
    if (value === null)
        return null;
    try {
        return strictTextDecoder.decode(value);
    }
    catch {
        return null;
    }
}
function binBase64(term) {
    if (typeof term !== "object" || term === null || !("type" in term) || term.type !== "bin") {
        throw new Error("expected binary term");
    }
    if (typeof Buffer !== "undefined")
        return Buffer.from(term.bytes).toString("base64");
    const btoaFn = globalThis.btoa;
    if (!btoaFn)
        throw new Error("base64 encoding unavailable");
    return btoaFn(String.fromCharCode(...term.bytes));
}
function realmForPubkey(pubkeyBase64, realmByPubkey) {
    const mapped = Object.hasOwn(realmByPubkey, pubkeyBase64)
        ? realmByPubkey[pubkeyBase64]
        : undefined;
    return mapped ?? pubkeyBase64;
}
function defaultWebSocket() {
    const WebSocketImpl = globalThis.WebSocket;
    if (!WebSocketImpl)
        throw new Error("WebSocket unavailable; pass a WebSocket implementation");
    return WebSocketImpl;
}
function waitForOpen(socket) {
    return new Promise((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", (event) => reject(event), { once: true });
    });
}
function decodeEnvelope(data) {
    if (typeof data === "string")
        return parseCarrierMessage(data);
    if (data instanceof Uint8Array)
        return parseCarrierMessage(envelopeDecoder.decode(data));
    if (data instanceof ArrayBuffer)
        return parseCarrierMessage(envelopeDecoder.decode(new Uint8Array(data)));
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(data))
        return parseCarrierMessage(data.toString("utf8"));
    throw new Error("unsupported carrier frame data");
}
function decodeCarrierNonce(value, expectedWireVersion, expectedSessionVersion) {
    if (!hasType(value, "carrier_nonce"))
        throw new Error("malformed carrier nonce");
    if (value.wire_version !== expectedWireVersion) {
        throw new Error("unsupported carrier operation wire version");
    }
    if (value.session_version !== expectedSessionVersion) {
        throw new Error("unsupported carrier session version");
    }
    const nonce = value.nonce;
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) {
        throw new Error("malformed carrier nonce");
    }
    const decoded = base64UrlToBytes(nonce);
    if (decoded.length !== 32 || bytesToBase64Url(decoded) !== nonce) {
        throw new Error("malformed carrier nonce");
    }
    return nonce;
}
function hasType(value, type) {
    return !!value && typeof value === "object" && value.type === type;
}
function stringListField(value, field, type) {
    if (!hasType(value, type))
        throw new Error(`malformed carrier ${type} response`);
    const list = value[field];
    if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) {
        throw new Error(`malformed carrier ${field} list`);
    }
    return list;
}
function decodeAvailability(value, type) {
    if (!hasType(value, type))
        throw new Error(`malformed carrier ${type} response`);
    if (!Number.isSafeInteger(value.generation) || value.generation < 0) {
        throw new Error(`malformed carrier ${type} generation`);
    }
    if (!Array.isArray(value.frontier) ||
        value.frontier.length > 64 ||
        !value.frontier.every((id) => typeof id === "string")) {
        throw new Error(`malformed carrier ${type} frontier`);
    }
    if (typeof value.frontier_truncated !== "boolean") {
        throw new Error(`malformed carrier ${type} frontier_truncated`);
    }
    return {
        generation: value.generation,
        frontier: [...value.frontier],
        frontierTruncated: value.frontier_truncated,
    };
}
function decodePushReport(value) {
    return {
        accepted: stringList(value.accepted, "accepted"),
        quarantined: reasonPairs(value.quarantined, "quarantined", WIRE_REPORT_REASONS),
        rejected: reasonPairs(value.rejected, "rejected", WIRE_REPORT_REASONS),
        pending: stringList(value.pending, "pending"),
    };
}
function emptyPushReport() {
    return { accepted: [], quarantined: [], rejected: [], pending: [] };
}
function decodeStateReport(value) {
    if (typeof value.state_b64 !== "string" ||
        !Array.isArray(value.op_ids) ||
        !value.op_ids.every((id) => typeof id === "string") ||
        !Array.isArray(value.frontier) ||
        !value.frontier.every((id) => typeof id === "string") ||
        typeof value.log_size !== "number") {
        throw new Error("malformed carrier state response");
    }
    const report = {
        state_b64: value.state_b64,
        op_ids: value.op_ids,
        frontier: value.frontier,
        structural_quarantine: reasonPairs(value.structural_quarantine, "structural_quarantine"),
        authority_quarantine: reasonPairs(value.authority_quarantine, "authority_quarantine"),
        log_size: value.log_size,
    };
    if (plainRecord(value.state))
        report.state = value.state;
    return report;
}
function plainRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringList(value, field) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        throw new Error(`malformed carrier ${field} list`);
    }
    return value;
}
/** `reasons` restricts push reports to `WIRE_REPORT_REASONS`; state reports keep their own domain. */
function reasonPairs(value, field, reasons) {
    if (!Array.isArray(value) ||
        !value.every((item) => Array.isArray(item) &&
            item.length === 2 &&
            typeof item[0] === "string" &&
            typeof item[1] === "string" &&
            (reasons === undefined || reasons.includes(item[1])))) {
        throw new Error(`malformed carrier ${field} pairs`);
    }
    return value;
}
function randomNonce() {
    const cryptoObj = globalThis.crypto;
    if (!cryptoObj?.getRandomValues)
        throw new Error("crypto.getRandomValues unavailable");
    const nonce = cryptoObj.getRandomValues(new Uint8Array(32));
    return bytesToBase64Url(nonce);
}
function bytesEqual(a, b) {
    if (a.length !== b.length)
        return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++)
        diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
    return diff === 0;
}
function bytes(...values) {
    return new Uint8Array(values);
}
function concat(...chunks) {
    const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}
export function base64ToBytes(value) {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
        throw new Error("malformed base64");
    }
    const decoded = typeof Buffer !== "undefined"
        ? new Uint8Array(Buffer.from(value, "base64"))
        : decodeBase64WithAtob(value);
    if (bytesToBase64(decoded) !== value) {
        throw new Error("non-canonical base64");
    }
    return decoded;
}
function decodeBase64WithAtob(value) {
    const atobFn = globalThis.atob;
    if (!atobFn)
        throw new Error("base64 decoding unavailable");
    return Uint8Array.from(atobFn(value), (char) => char.charCodeAt(0));
}
function parseCarrierInteger(value) {
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new Error("malformed integer term");
        }
        return value;
    }
    if (typeof value !== "string") {
        throw new Error("malformed integer term");
    }
    if (!canonicalUint64Text(value)) {
        throw new Error("malformed integer term");
    }
    const parsed = BigInt(value);
    if (parsed > BigInt(Number.MAX_SAFE_INTEGER))
        return { type: "opaque_high_integer", value: parsed };
    return Number(parsed);
}
function base64UrlToBytes(value) {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    return base64ToBytes(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
}
function bytesToBase64(value) {
    if (typeof Buffer !== "undefined")
        return Buffer.from(value).toString("base64");
    const btoaFn = globalThis.btoa;
    if (!btoaFn)
        throw new Error("base64 encoding unavailable");
    return btoaFn(String.fromCharCode(...value));
}
function bytesToBase64Url(value) {
    return bytesToBase64(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
// Keep these helpers typechecked against the Elixir tag constants; they are used
// by future carrier-session tests for authority payloads.
void canonicalAtom;
void canonicalTuple;
