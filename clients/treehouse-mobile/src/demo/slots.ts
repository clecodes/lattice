import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import type { SavedRoute } from "../local/local_store";
import { sessionRouteValidators } from "../session/route_validators";
import { boundedText, MAX_RETRY_AFTER_S } from "./admission";
import type { FetchLike } from "./admission";
import { routesOnOrigin } from "./own_key";

// Demo only (row 641, phone side of row 623): claim one demo slot on the demo relay for a bounded Space or Thread
// genesis. The relay (scripts/demo_relay_node.exs --slots-dir) serves `POST /demo/slots/claim` with
// `{"genesis": <frame>}` on its admit listener, checks the genesis, its signature and the root's demo admission,
// and answers with one carrier route for the new slot. The relay judges nothing in the slot: whether any op there
// counts is decided by readers. Its operator can read every slot and can withhold any of it, and every key let onto
// the relay (anyone can let a key on) can read every slot. Reached only from the composition root behind the demo
// fence.

export const CLAIM_PATH = "/demo/slots/claim";

const CLAIM_TIMEOUT_MS = 10_000;
const SLOT_REALM = /^relay-demo-slot-\d{2}$/;
const STD_BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

export type DemoClaimFailure = "no_slots" | "full" | "unavailable" | "rate_limited" | "not_admitted" | "key_claimed" | "refused" | "unreachable";

export type DemoClaimResult =
  | { ok: true; route: SavedRoute; slot: number }
  | { ok: false; reason: DemoClaimFailure; retryAfterS?: number; maybeClaimed?: true };

export type ClaimProduct = "Treehouse.Space" | "Treehouse.Thread";

/**
 * The claim reply, checked before anything is saved: the demo scaffolding's answer for this product and this
 * genesis's replica, a route URL the session accepts on the same host as the demo origin, a slot peer realm and a
 * 32-byte peer key. Anything else is refused, never dialed.
 */
export function claimRoute(origin: string, genesis: Pick<CarrierOpFrame, "replica">, product: ClaimProduct, json: Record<string, unknown>): DemoClaimResult {
  const refused = { ok: false as const, reason: "refused" as const };
  const wanted = product === "Treehouse.Space" ? "space" : "thread";
  if (json.scaffolding !== "demo" || json.product !== wanted || json.replica !== genesis.replica) return refused;
  const slot = json.slot;
  if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 1 || slot > 99) return refused;
  const url = json.url;
  const realm = json.peer_realm;
  const pubkey = json.peer_pubkey;
  if (typeof url !== "string" || typeof realm !== "string" || typeof pubkey !== "string") return refused;
  if (!SLOT_REALM.test(realm) || !STD_BASE64_KEY.test(pubkey)) return refused;
  let validUrl = false;
  try {
    validUrl = sessionRouteValidators().validRouteUrl(url);
  } catch {
    validUrl = false;
  }
  if (!validUrl || !routesOnOrigin(origin, [{ url }])) return refused;
  return { ok: true, slot, route: { replica: genesis.replica, url, expectedPeerRealm: realm, expectedPeerPubkey: pubkey, product } };
}

/**
 * One claim. 404, 405, and a non-JSON or over-bound reply below 500 mean this relay offers no slots. 429 is
 * rate_limited with its retry-after (capped at an hour); 503 `full` and `unavailable` are themselves; 403 is
 * not_admitted (the caller admits again once); 409 `key_claimed` is this key's earlier claim; 409
 * `replica_claimed`, every 400 and 413, and a reply that fails its checks are refused. A timeout, a network
 * failure or another 5xx is unreachable. A 2xx that fails its checks also carries `maybeClaimed`: the relay said
 * yes, so the claim may be committed there although this reply is refused (review round 3).
 */
export async function requestDemoSlotClaim(
  origin: string,
  genesis: CarrierOpFrame,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  signal?: AbortSignal,
): Promise<DemoClaimResult> {
  const product: ClaimProduct = genesis.replica.startsWith("replica:treehouse:space:") ? "Treehouse.Space" : "Treehouse.Thread";
  const url = `${origin.replace(/\/$/, "")}${CLAIM_PATH}`;
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => abort.abort(), CLAIM_TIMEOUT_MS);
  let status: number;
  let retryAfter: string | null;
  let text: string | null = null;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ genesis }),
      signal: abort.signal,
      cache: "no-store",
    });
    status = res.status;
    retryAfter = res.headers.get("retry-after");
    if (status === 404 || status === 405 || status === 429) await res.body?.getReader?.().cancel().catch(() => undefined);
    else text = await boundedText(res);
  } catch {
    return { ok: false, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  const result = claimAnswer(origin, genesis, product, status, retryAfter, text);
  return !result.ok && status >= 200 && status <= 299 ? { ...result, maybeClaimed: true } : result;
}

function claimAnswer(origin: string, genesis: CarrierOpFrame, product: ClaimProduct, status: number, retryAfter: string | null, text: string | null): DemoClaimResult {
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text === null ? null : JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  if (status === 404 || status === 405) return { ok: false, reason: "no_slots" };
  if (status === 429) {
    const seconds = Number.parseInt(retryAfter ?? "", 10);
    return { ok: false, reason: "rate_limited", retryAfterS: Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_S) : 60 };
  }
  if (status >= 500) {
    if (status === 503 && json?.error === "full") return { ok: false, reason: "full" };
    if (status === 503 && json?.error === "unavailable") return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "unreachable" };
  }
  if (json === null) return { ok: false, reason: "no_slots" };
  if (status === 200) {
    // A JSON 200 that is not the demo scaffolding's answer is not a slot.
    if (json.scaffolding !== "demo") return { ok: false, reason: "no_slots" };
    return claimRoute(origin, genesis, product, json);
  }
  if (status === 403 && json.error === "not_admitted") return { ok: false, reason: "not_admitted" };
  if (status === 409 && json.error === "key_claimed") return { ok: false, reason: "key_claimed" };
  return { ok: false, reason: "refused" };
}
