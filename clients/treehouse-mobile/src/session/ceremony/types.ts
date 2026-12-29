import type { CeremonyRefusal } from "../outcomes";

// The enrollment ceremony's saved steps (03, Enrollment ceremony). Each step's record is durable in the
// LocalStore before the artifact it guards is returned. offer_reviewed lives in memory only.

export type JoinerStep =
  | "key_ready"
  | "request_shown"
  | "offer_reviewed"
  | "routes_saved"
  | "invitation_verified"
  | "acceptance_shown"
  | "admitted"
  | "ready";

export type AdminStep =
  | "request_scanned"
  | "invitation_saved"
  | "invitation_on_relay"
  | "offer_shown"
  | "acceptance_scanned"
  | "admission_saved"
  | "admission_on_relay";

export const JOINER_STEPS: readonly JoinerStep[] = [
  "key_ready",
  "request_shown",
  "offer_reviewed",
  "routes_saved",
  "invitation_verified",
  "acceptance_shown",
  "admitted",
  "ready",
];

export const ADMIN_STEPS: readonly AdminStep[] = [
  "request_scanned",
  "invitation_saved",
  "invitation_on_relay",
  "offer_shown",
  "acceptance_scanned",
  "admission_saved",
  "admission_on_relay",
];

export type { CeremonyRefusal };

/** The joiner's own ceremony record id. One joiner ceremony per install (one Group, O-2). */
export const JOINER_CEREMONY_ID = "joiner";
/** A removed member's confirmed offer for the same Group (row 636), beside the finished join and never in its place. */
export const REJOIN_CEREMONY_ID = "joiner_rejoin";
/** The Space and the admin key an admin ceremony belongs to (row 624 review: never shared across either). */
export interface AdminScope {
  space: string;
  admin: string;
}
/** An admin ceremony's record id: one open ceremony per recipient key, per Space and admin key. */
export const adminCeremonyId = (scope: AdminScope, recipient: string): string => `admin:${scope.space}:${scope.admin}:${recipient}`;

export const atOrAfter = <S extends string>(steps: readonly S[], step: S | null | undefined, target: S): boolean =>
  step !== null && step !== undefined && steps.indexOf(step) >= steps.indexOf(target);
