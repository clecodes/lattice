import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { base64ToBytes } from "@treetopdevs/lattice-client";
import type { TreehouseOfferRoute } from "@treetopdevs/lattice-client";
import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import { sessionRouteValidators, SPACE_PREFIX, THREAD_PREFIX } from "../route_validators";

// Offer routes (M2.2): the shell owns route validation, so this is the app's small copy of the Tauri shell's
// routesForOffer and offerRoute (clients/treehouse-tauri-shell/src/treehouse_routes.ts), over the session's
// own validators. No codec or capability logic lives here; the artifact codecs are lattice-client's.

const validators = sessionRouteValidators();

/**
 * The routes an offer carries, in scope order (the Space, then each Thread). Exactly one route per scoped
 * replica and none for any other replica, so the signed scope is fully routable; anything else refuses
 * `route_replica_mismatch`. Each route passes the session's validators (ws only on loopback).
 */
export function routesForOffer(routes: readonly TreehouseOfferRoute[], scope: { space: string; threads: readonly string[] }): CarrierRoute[] {
  let valid: CarrierRoute[];
  try {
    valid = validators.validateRoutes([...routes]);
  } catch (error) {
    // A malformed route (a bad URL, ws off loopback, a bad key) is `invalid_route`; a set that is empty, too
    // large or repeats a replica cannot match the scope, so it is `route_replica_mismatch`.
    throw new Error(error instanceof Error && error.message === "invalid_route" ? "invalid_route" : "route_replica_mismatch");
  }
  const expected = [scope.space, ...scope.threads];
  if (
    !scope.space.startsWith(SPACE_PREFIX) ||
    scope.threads.some((replica) => !replica.startsWith(THREAD_PREFIX)) ||
    valid.length !== expected.length ||
    expected.some((replica) => !valid.some((route) => route.replica === replica))
  )
    throw new Error("route_replica_mismatch");
  return expected.map((replica) => valid.find((route) => route.replica === replica)!);
}

/** The offer-side opaque record for a route (only the four route fields travel). */
export function offerRoute(route: CarrierRoute): TreehouseOfferRoute {
  return {
    replica: route.replica,
    url: route.url,
    expectedPeerRealm: route.expectedPeerRealm,
    expectedPeerPubkey: route.expectedPeerPubkey,
  };
}

/** Checks an admin-assigned transport realm with the session's validators. Throws `invalid_local_realm`. */
export function validateJoinerRealm(realm: string): string {
  return validators.validateLocalRealm(realm);
}

/**
 * The admin's default transport realm for a joiner: "m-" plus the first 12 hex characters of the SHA-256 of
 * the key bytes. Shown to the relay operator (who writes it into the relay manifest), never in app copy.
 */
export function defaultJoinerRealm(pubkeyB64: string): string {
  return `m-${bytesToHex(sha256(base64ToBytes(pubkeyB64))).slice(0, 12)}`;
}
