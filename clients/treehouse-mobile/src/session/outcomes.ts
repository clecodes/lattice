// Typed command outcomes (03). Nothing throws for an expected refusal.

export type Outcome<T, R extends string> = { ok: true; value: T } | { ok: false; reason: R };

export const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
export const refuse = <R extends string>(reason: R): { ok: false; reason: R } => ({ ok: false, reason });

/** The six pinned application denials, keyed by the judge's reason string, in the wording of 03. */
export const APPLICATION_DENIALS = {
  application_target_not_visible: "missing or not-causal target",
  application_target_quarantined: "quarantined target",
  application_wrong_target: "wrong target kind or thread",
  application_wrong_author: "wrong author",
  application_already_tombstoned: "already tombstoned",
  application_archived_thread: "archived thread",
} as const;

export type ApplicationDenial = (typeof APPLICATION_DENIALS)[keyof typeof APPLICATION_DENIALS];

/**
 * Row 805: the log an op would go into has been ended by its root (a verified tombstone), so nothing new is signed
 * for it or saved. An ended Space refuses every Group action; a Thread command looks only at its Thread.
 */
export type EndedRefusal = "group ended" | "thread ended";

/**
 * Capability and authority reasons the lattice-client judge gives a command op. Upstream exports no
 * closed type for them; this list is the app's, read from lattice-client's capability and quarantine
 * modules (2026-11-25). Any other judge reason maps to `quarantined`, so the union stays closed.
 */
export const JUDGE_REASONS = [
  "capability_not_visible",
  "capability_wrong_audience",
  "invalid_capability",
  "lease_expired",
  "malformed_command",
  "no_capability",
  "not_holder",
  "operation_not_granted",
  "revoked_capability",
  "role_not_granted",
  "stale_holder",
  "wrong_replica",
  // Row 638: the judge's authority reasons for a role transfer and a grant revocation (lattice-client authority.ts).
  "transfer_not_holder",
  "double_transfer",
  "invalid_transfer",
  "unauthorized_revoke",
] as const;

export type JudgeReason = (typeof JUDGE_REASONS)[number];

/** Why the local judge would not count an op: a pinned denial, a judge reason, or the closed fallback. */
export type QuarantineReason = ApplicationDenial | JudgeReason | "quarantined";

export function quarantineReason(raw: string): QuarantineReason {
  if (Object.prototype.hasOwnProperty.call(APPLICATION_DENIALS, raw)) return APPLICATION_DENIALS[raw as keyof typeof APPLICATION_DENIALS];
  if ((JUDGE_REASONS as readonly string[]).includes(raw)) return raw as JudgeReason;
  return "quarantined";
}

export type PostRefusal =
  | "identity_unavailable"
  | "no_capability"
  | "op_too_large"
  | "empty_text"
  | "text_too_long"
  | "malformed_text"
  | "archived thread"
  | "storage_failed"
  | "history_invalid"
  | "identity_mismatch"
  | "removed"
  | EndedRefusal
  | QuarantineReason;

/** Text checks shared by post and edit, made before anything is signed. */
export type TextRefusal = "empty_text" | "text_too_long" | "malformed_text";

/**
 * Every signed Thread command: the pipeline's reasons plus a session whose held history failed its check, or
 * whose key does not match the held history (02 Invariant 8: stop and say so).
 */
export type ThreadCommandRefusal =
  | "identity_unavailable"
  | "no_capability"
  | "storage_failed"
  | "op_too_large"
  | "history_invalid"
  | "identity_mismatch"
  /** Row 638: this key was removed from the group (SessionStatus phase removed); nothing is signed. */
  | "removed"
  | EndedRefusal
  | QuarantineReason;

export type EditRefusal = ThreadCommandRefusal | TextRefusal;
export type DeleteRefusal = ThreadCommandRefusal;
export type RemoveRefusal = ThreadCommandRefusal;
export type ArchiveRefusal = ThreadCommandRefusal;
/**
 * revokeInvitation (M2.4, admin): the signed-command reasons, `already_revoked` when the held Space already counts a
 * revoke of that invitation and `already_admitted` when it counts an honored admit of it (row 672; nothing is signed
 * for either), and `no_space` when no Space is held.
 */
export type RevokeRefusal = ThreadCommandRefusal | "already_revoked" | "already_admitted" | "no_space";

/**
 * removeMember (M2.5, admin holder): the signed-command reasons, and refusals decided before any signature:
 * `no_space`; `self`; `not_a_member` (not in the roster and never removed by this key); `is_root` (the Space root);
 * `holds_role` (admin or moderator in the Space or a held Thread); `grant_not_revocable` (a live grant of theirs
 * that this key neither issued nor roots); `grant_has_dependents` (a live grant of theirs is the parent of another
 * key's live grant, which a revocation would take away too).
 */
export type RemoveMemberRefusal =
  | ThreadCommandRefusal
  | "no_space"
  | "self"
  | "not_a_member"
  | "is_root"
  | "holds_role"
  | "grant_not_revocable"
  | "grant_has_dependents"
  /** Review round 1: a Thread the Space references is not held with frames, so its grants can't be seen. */
  | "thread_not_available"
  /** Review round 1: held history kept changing while custody signed; nothing was saved. */
  | "history_changed"
  /**
   * Review round 2: part of the removal was saved, then held history changed again (a grant of theirs merged while
   * the frames were saved) and the rest could not be finished. The Person screen offers nothing for a pending
   * removal, so finishing it is a follow-up (PROGRESS Known gaps).
   */
  | "removal_incomplete";

/**
 * changeModerator and transferAdmin (M2.5): the signed-command reasons and the target checks made before signing.
 * Review round 2: the checks run again after signing; `history_changed` when the replicas to move kept changing.
 */
export type RoleTransferRefusal =
  | ThreadCommandRefusal
  | "no_space"
  | "self"
  | "not_a_member"
  | "already_holds_role"
  | "thread_not_available"
  | "history_changed"
  /**
   * Review round 3: part of the handover was saved, then held history changed again (a Thread merged while the
   * frames were saved, say) and the rest could not be finished within the signing rounds.
   */
  | "transfer_incomplete";

/** Device-local commands (petname, draft, read marker). `not_open` before the session has opened. */
export type LocalRefusal = "storage_failed" | "not_open";

/** goOnline, goOffline, syncNow. `link_failed` when the relay link itself throws (not a route state). */
export type LinkRefusal = "history_invalid" | "identity_mismatch" | "storage_failed" | "link_failed" | "not_open";

/** Space frames export (04). `no_space` when no Space frame is held; `export_failed` when lattice-client refuses. */
export type ExportRefusal = "no_space" | "export_failed" | "not_open";

export type AnyCommandRefusal =
  | PostRefusal
  | EditRefusal
  | DeleteRefusal
  | RemoveRefusal
  | ArchiveRefusal
  | RevokeRefusal
  | RemoveMemberRefusal
  | RoleTransferRefusal
  | LocalRefusal
  | LinkRefusal
  | ExportRefusal;

/**
 * Row 625 (demo relay-loss beat): why checkRelayCopy or sendHeldCopyToRelay did not run, or ran and sent nothing.
 * Kept out of AnyCommandRefusal on purpose: its copy lives in src/demo/copy.ts, never in src/ui/strings.ts.
 */
export type SendCopyRefusal =
  | "not_open"
  | "history_invalid"
  | "identity_mismatch"
  | "no_space"
  | "sync_paused"
  | "backgrounded"
  | "no_relay_access"
  | "relay_differs"
  | "nothing_to_send"
  | "busy"
  | "link_failed";

/** App rule O-10: 4,000 characters (code points), well under the relay's 64,000-byte socket frame. */
export const MESSAGE_MAX_CHARS = 4_000;

/** lattice-client's artifact codec errors (treehouse_enrollment.ts `TreehouseArtifactError`). */
export const ARTIFACT_ERRORS = [
  "wrong_product",
  "invalid_artifact_format",
  "unsupported_artifact_version",
  "invalid_artifact_payload",
  "artifact_too_large",
  "secret_field",
] as const;

export type ArtifactError = (typeof ARTIFACT_ERRORS)[number];

/**
 * Every way an enrollment ceremony step can stop (03, Enrollment ceremony). The review reasons and the
 * admit-and-grant reasons are lattice-client's thrown strings; the rest are the app's. `invalid_route` and
 * `invalid_local_realm` come from the shell's route validators, `thread_not_available` from a scoped Thread this
 * phone does not hold. Any other string becomes `quarantined`, so the union stays closed.
 */
export const CEREMONY_REFUSALS = [
  "wrong_recipient",
  "revoked",
  "stale_scope",
  "offer_scope_mismatch",
  "invitation_not_found",
  "invitation_not_honored",
  "member_removed",
  "already_admitted",
  // Row 669: Cancel while the admit is saved but a Thread grant is not.
  "admission_incomplete",
  "grant_revoked",
  "grant_expired",
  "invalid_acceptance",
  "thread_key_unavailable",
  "thread_scope_exceeds_routes",
  "thread_not_available",
  "route_replica_mismatch",
  "routes_not_configured",
  "invalid_route",
  "invalid_local_realm",
  "wrong_replica",
  "no_capability",
  // Row 638: a former role holder is refused before anything is signed; a removed key signs nothing.
  "not_holder",
  "removed",
  "group ended",
  "thread ended",
  "identity_unavailable",
  "identity_mismatch",
  "history_invalid",
  "storage_failed",
  // Row 787: lattice-client refuses to author a frame the relay would not take.
  "op_too_large",
  "relay_refused",
  "not_open",
  "quarantined",
  ...ARTIFACT_ERRORS,
] as const;

export type CeremonyRefusal = (typeof CEREMONY_REFUSALS)[number];

/** A thrown lattice-client or validator string, as a CeremonyRefusal. Unknown strings are `quarantined`. */
export function ceremonyRefusal(raw: unknown): CeremonyRefusal {
  const text = raw instanceof Error ? raw.message : String(raw);
  if (text === "invalid_recipient") return "invalid_artifact_payload";
  return (CEREMONY_REFUSALS as readonly string[]).includes(text) ? (text as CeremonyRefusal) : "quarantined";
}
