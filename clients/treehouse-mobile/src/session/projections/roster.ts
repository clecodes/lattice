import type { RouteFeedState } from "@treetopdevs/lattice-shell-kit/sync";
import { groupMemberKeys, spaceRoot } from "./group_summary";
import { relayAccess } from "./link_status";
import type { RelayAccess } from "./link_status";
import { authorOf, honoredCommands } from "./replica_view";
import type { ReplicaView } from "./replica_view";
import { missingThreads, planRemoval } from "../commands/remove_member";
import type { RemovalTargetRefusal } from "../commands/remove_member";

// Roster (03): per member, contact, Space roles, is-root, relay access if known, removal pending. Relay
// access is known only for this phone's own key (from the Space route); nothing reports it for other keys.
// A member whose removal this phone authored but has not yet had acknowledged stays listed as pending.

export type RosterRole = "admin" | "moderator";

export interface RosterEntry {
  pubkey: string;
  /** Device-local name (LocalStore), or null. */
  petname: string | null;
  roles: RosterRole[];
  isRoot: boolean;
  isMe: boolean;
  /** Only for this phone's own key; null when unknown. */
  relayAccess: RelayAccess | null;
  removalPending: boolean;
  /**
   * Review round 1: why removeMember's target checks (planRemoval, the same function the command runs) would refuse
   * removing this member now, or null when they pass. Computed only while this key holds the Space admin role;
   * otherwise null and the Ability decides.
   */
  removeRefusal: RemovalTargetRefusal | null;
}

export interface Roster {
  members: RosterEntry[];
  /** True when the Space's moderator holder differs from some held Thread's (03: one Group moderator). */
  moderatorMismatch: boolean;
  /** Row 638: the judge's moderator holder of each held Thread with frames (null when none). */
  threadModerators: Readonly<Record<string, string | null>>;
  /** Review round 1: Threads the Space references that this phone does not hold with frames yet. */
  missingThreads: readonly string[];
}

export interface RosterInputs {
  space: ReplicaView | null;
  threads: readonly ReplicaView[];
  myKey: string | null;
  petname(pubkey: string): string | null;
  spaceRoute: RouteFeedState | null;
  /** Space ids this phone authored that are not yet acknowledged (outbox minus acked). */
  waitingIds: ReadonlySet<string>;
}

export function projectRoster(inputs: RosterInputs): Roster {
  const { space } = inputs;
  if (space === null) return { members: [], moderatorMismatch: false, threadModerators: {}, missingThreads: [] };
  const root = spaceRoot(space);
  const admin = space.state.admin;
  const moderator = space.state.moderator;
  const keys = groupMemberKeys(space);
  const pending = honoredCommands(space, "remove_member")
    .filter((op) => inputs.waitingIds.has(op.id) && authorOf(op) === inputs.myKey)
    .map((op) => String(op.commandArgs?.[0]));
  const pendingSet = new Set(pending);
  for (const key of pending) if (!keys.includes(key)) keys.push(key);

  // An adopted Thread holding no frames yet (before its first pull, which verify_held permits) has no
  // moderator to compare; only Threads with history count.
  const withHistory = inputs.threads.filter((thread) => thread.frames.length > 0);
  const missing = missingThreads(space, withHistory);
  const myKey = inputs.myKey;
  const removeRefusal = (pubkey: string): RemovalTargetRefusal | null => {
    if (myKey === null || admin !== myKey) return null;
    const plan = planRemoval({ space, threads: withHistory, missing }, myKey, pubkey);
    return plan.ok ? null : plan.reason;
  };

  const access =
    inputs.spaceRoute === null ? null : relayAccess({ configured: true, routes: [inputs.spaceRoute] }, space.replica);
  const members = keys.map((pubkey): RosterEntry => {
    const roles: RosterRole[] = [];
    if (admin === pubkey) roles.push("admin");
    if (moderator === pubkey) roles.push("moderator");
    const isMe = pubkey === inputs.myKey;
    return {
      pubkey,
      petname: inputs.petname(pubkey),
      roles,
      isRoot: pubkey === root,
      isMe,
      relayAccess: isMe ? access : null,
      removalPending: pendingSet.has(pubkey),
      removeRefusal: isMe ? "self" : removeRefusal(pubkey),
    };
  });
  const moderatorMismatch = withHistory.some((thread) => thread.state.moderator !== moderator);
  const threadModerators = Object.fromEntries(
    withHistory.map((thread) => [thread.replica, typeof thread.state.moderator === "string" && thread.state.moderator !== "" ? thread.state.moderator : null]),
  );
  return { members, moderatorMismatch, threadModerators, missingThreads: missing };
}
