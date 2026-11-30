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
/** An admin ceremony's record id: one open ceremony per recipient key. */
export const adminCeremonyId = (recipient: string): string => `admin:${recipient}`;

export const atOrAfter = <S extends string>(steps: readonly S[], step: S | null | undefined, target: S): boolean =>
  step !== null && step !== undefined && steps.indexOf(step) >= steps.indexOf(target);
