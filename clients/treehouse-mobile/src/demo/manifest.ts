import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import { boundedText, releaseBody } from "./admission";
import type { FetchLike } from "./admission";
import { routesOnOrigin } from "./own_key";
import { sessionRouteValidators, SPACE_PREFIX, THREAD_PREFIX } from "../session/route_validators";

// Demo only (M1a.6): the public demo relay's endpoint manifest. Reached only from the composition root
// behind __DEV__ or EXPO_PUBLIC_TREEHOUSE_DEMO=1; session and ui never import this directory.

export const DEFAULT_DEMO_WSS_ORIGIN = "https://lattice-demo-wss.fly.dev";

const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;

/**
 * The dev-build pointer (M1a.7): `pointer` is EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN, set on the Metro command line to
 * the loopback demo server (test/support/loopback_demo_server.mts) so a simulator run posts to a local relay
 * only. Unset means the public demo relay. A set pointer must be loopback; anything else is refused, never
 * replaced by the public origin.
 */
export function demoOrigin(pointer: string | undefined): string {
  if (pointer === undefined || pointer === "") return DEFAULT_DEMO_WSS_ORIGIN;
  const origin = pointer.trim().replace(/\/$/, "");
  if (!LOOPBACK_ORIGIN.test(origin)) throw new Error("demo_origin_not_loopback");
  return origin;
}

/** Read by dot notation so Metro inlines it, and only here, so only a bundle that requires src/demo holds it. */
export const DEMO_ORIGIN_POINTER: string | undefined = process.env.EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN;

/** One demo route; structurally the M0 host's HostEndpoint, declared here so the demo outlives that host. */
export interface DemoEndpoint {
  name: string;
  product: string;
  replica: string;
  ws_url: string;
  peer_realm: string;
  peer_pubkey: string;
  relay_realms: string[];
  initial_ops: number;
}

export interface DemoParticipantInfo {
  realm: string;
  pubkey: string;
  /** Absent from a fixture that no longer writes filesystem paths (row 763). */
  seed_file?: string;
}

export interface DemoEndpointsManifest {
  mode: string;
  notice: string;
  manifest_path?: string;
  health: {
    livez: string;
    readyz: string;
  };
  participants: Record<string, DemoParticipantInfo>;
  endpoints: DemoEndpoint[];
  treehouse_routes: CarrierRoute[];
}

/** A demo fetch gives up after this long (the admit request's own bound). */
export const DEMO_FETCH_TIMEOUT_MS = 10_000;
/** The manifest lists every route of the demo group, so its bound is larger than the admit reply's. */
export const MAX_MANIFEST_BYTES = 262_144;
/** A seed reply is a realm and 64 hex characters. */
export const MAX_SEED_BYTES = 4_096;

/**
 * GET `url` and parse its JSON, with a timeout, a size bound and no cache. Resolves to `{ status }` for a
 * non-2xx reply; throws `Error(reason)` with reason `timeout`, `network`, `too_large` or `invalid_json`.
 */
export async function fetchBoundedJson(
  url: string,
  maxBytes: number,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<{ status: number } | { value: unknown }> {
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, DEMO_FETCH_TIMEOUT_MS);
  // The race makes the timeout hold even for a fetch that ignores its abort signal.
  const expired = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
  const read = async (): Promise<{ status: number } | { value: unknown }> => {
    const res = await fetchImpl(url, { cache: "no-store", signal: abort.signal });
    if (res.status < 200 || res.status > 299) {
      // The body is not read: release a stream, without waiting on it (the abort in `finally` ends the request too).
      releaseBody(res);
      return { status: res.status };
    }
    const text = await boundedText(res, maxBytes, true);
    if (text === null) throw new Error("too_large");
    try {
      return { value: JSON.parse(text) as unknown };
    } catch {
      throw new Error("invalid_json");
    }
  };
  try {
    return await Promise.race([read(), expired]);
  } catch (error) {
    if (timedOut) throw new Error("timeout");
    if (error instanceof Error && (error.message === "too_large" || error.message === "invalid_json")) throw error;
    throw new Error("network");
  } finally {
    clearTimeout(timer);
    // Settled either way: end the request, so a body left unread (an early rejection) is not left open.
    abort.abort();
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The endpoint products the app dials (a Treehouse Space or Thread); the composition root's routes use only these. */
export function isTreehouseRouteProduct(product: string): product is "Treehouse.Space" | "Treehouse.Thread" {
  return product === "Treehouse.Space" || product === "Treehouse.Thread";
}

/** A written port is canonical decimal from 1 to 65535 (the route validator's rule); no port is fine. */
function portInRange(url: string): boolean {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)(:[^/?#]*)?/i.exec(url.trim());
  if (!authority) return false;
  const port = authority[2];
  if (port === undefined || port === ":") return true;
  return /^:[1-9]\d{0,4}$/.test(port) && Number(port.slice(1)) <= 65_535;
}

/**
 * No `@` or `\` in the authority (from `scheme://` to the first `/`, `?` or `#`): a parser that reads either as
 * userinfo, or `\` as a path start, would see another host. Past the authority both are plain characters.
 */
function authorityPlain(url: string, scheme: string): boolean {
  const rest = url.slice(scheme.length + 2);
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  return !/[@\\]/.test(authority);
}

/** The replica name prefix each dialled product's replica must carry (the held-history check's rule). */
const PRODUCT_PREFIX: Record<"Treehouse.Space" | "Treehouse.Thread", string> = { "Treehouse.Space": SPACE_PREFIX, "Treehouse.Thread": THREAD_PREFIX };

/**
 * The manifest's shape, as far as the app reads it: a string mode, and endpoints, each with string replica, product,
 * ws_url, peer_realm and peer_pubkey, and every ws_url on the demo origin's host (wss, or ws or wss when the origin is http)
 * with a port, if written, in range, and no `@` or `\` in its authority (authorityPlain). Ports are not compared, and `localhost` equals `127.0.0.1` (routesOnOrigin). The endpoints the app dials
 * (a Treehouse Space or Thread) must be a route set the session accepts (the same validators: exactly one Space, no
 * duplicate replica, valid URLs and peer keys), each replica named for its product, so nothing an open would refuse,
 * or adopt under the wrong product, is accepted here. An empty list, or only other products, leaves no route.
 */
function validManifest(value: unknown, origin: string): value is DemoEndpointsManifest {
  if (!isObject(value) || typeof value.mode !== "string" || !Array.isArray(value.endpoints)) return false;
  const schemes = /^http:/i.test(origin) ? ["ws:", "wss:"] : ["wss:"];
  const shaped = value.endpoints.every((ep: unknown) => {
    if (!isObject(ep)) return false;
    for (const key of ["replica", "product", "ws_url", "peer_realm", "peer_pubkey"]) if (typeof ep[key] !== "string") return false;
    const url = ep.ws_url as string;
    const scheme = schemes.find((candidate) => url.toLowerCase().startsWith(`${candidate}//`));
    return scheme !== undefined && authorityPlain(url, scheme) && portInRange(url) && routesOnOrigin(origin, [{ url }]);
  });
  if (!shaped) return false;
  const dialled = (value.endpoints as DemoEndpoint[]).filter((ep) => isTreehouseRouteProduct(ep.product));
  if (dialled.some((ep) => !ep.replica.startsWith(PRODUCT_PREFIX[ep.product as keyof typeof PRODUCT_PREFIX]))) return false;
  try {
    sessionRouteValidators().validateRoutes(
      dialled.map((ep) => ({ replica: ep.replica, url: ep.ws_url, expectedPeerRealm: ep.peer_realm, expectedPeerPubkey: ep.peer_pubkey })),
    );
    return true;
  } catch {
    return false;
  }
}

export async function fetchDemoEndpoints(origin = DEFAULT_DEMO_WSS_ORIGIN, fetchImpl?: FetchLike): Promise<DemoEndpointsManifest> {
  const base = origin.replace(/\/$/, "");
  let reply: Awaited<ReturnType<typeof fetchBoundedJson>>;
  try {
    reply = await fetchBoundedJson(`${base}/demo-endpoints.json`, MAX_MANIFEST_BYTES, fetchImpl);
  } catch (error) {
    throw new Error(`demo_endpoints_fetch_failed:${error instanceof Error ? error.message : "network"}`);
  }
  if ("status" in reply) throw new Error(`demo_endpoints_fetch_failed:${reply.status}`);
  if (!validManifest(reply.value, base)) throw new Error("demo_endpoints_fetch_failed:invalid_shape");
  return reply.value;
}

/** Realm labels for the manifest's public participants, keyed by public key. */
export function demoRealmByPubkey(manifest: DemoEndpointsManifest): Record<string, string> {
  const realmByPubkey: Record<string, string> = {};
  for (const info of Object.values(manifest.participants)) realmByPubkey[info.pubkey] = info.realm;
  return realmByPubkey;
}
