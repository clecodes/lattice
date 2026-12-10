import { createRouteValidators } from "@treetopdevs/lattice-shell-kit";
import type { RouteAlphabet, RouteValidators } from "@treetopdevs/lattice-shell-kit";
import alphabet from "../../route_alphabet.json";

// The session's one set of route validators (shell-kit's factory over this app's route alphabet). Shared by the
// session's RelayLink and the enrollment ceremony's offer routes (M2.2), so both judge a route the same way.

export const MAX_ROUTES = 16;
export const SPACE_PREFIX = "replica:treehouse:space:";
export const THREAD_PREFIX = "replica:treehouse:thread:";

export function sessionRouteValidators(): RouteValidators {
  return createRouteValidators(alphabet as RouteAlphabet, {
    maxRoutes: MAX_ROUTES,
    isReplica: (replica) => replica.startsWith("replica:"),
    isSpace: (replica) => replica.startsWith(SPACE_PREFIX),
  });
}
