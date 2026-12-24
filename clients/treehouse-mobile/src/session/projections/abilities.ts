import { authorityRole, treehouseCommandDecoders, treehouseCommandOpStatus, treehouseCommandRoles, treehouseSpaceSchema, treehouseThreadSchema } from "@treetopdevs/lattice-client";
import type { CarrierDelegation, Op, ReplicaSchema } from "@treetopdevs/lattice-client";
import type { ReplicaView } from "./replica_view";
import type { EndedRefusal } from "../outcomes";

// Abilities (03): per held replica, per command, whether this key could author it now. Composed only from
// synchronous lattice-client outputs, the way the Tauri shell's snapshot composes them:
//   - a live delegation (view.live: liveTreehouseDelegations' subset of treehouseDelegationStates) whose audience is this key, whose ops include the
//     command and whose roles carry every role the command's fields are gated by (treehouseCommandRoles);
//   - for each such role, the judge's materialized holder field naming this key (a role transferred away
//     leaves the old delegation live, but the judge then refuses it as not_holder);
//   - the judge's own application policy (lattice-client's treehouseCommandOpStatus), asked about a probe op
//     of this command by this key whose target is a probe post of this key's own, so that only a
//     target-independent refusal (the archive rule) can come back. The app holds no list of which commands an
//     archive blocks; the judge answers.
// The delegation match (audience, ops, roles over liveTreehouseDelegations) is the same filter
// memberCapability applies, as the Tauri shell's snapshot does (treehouse_workflow.ts); a Core test pins it
// to memberCapability for every key and command over the vectors. Target-dependent checks (wrong author,
// already tombstoned, invitation scope) are not per-command; the pipeline's pre-judge still runs.

export type AbilityRefusal = "identity_unavailable" | "no_capability" | "not_holder" | "archived thread" | "removed" | EndedRefusal;

export type Ability = { allowed: true } | { allowed: false; reason: AbilityRefusal };

export interface Abilities {
  /** replica -> command name -> ability, for every command the replica's product decodes. */
  replicas: Readonly<Record<string, Readonly<Record<string, Ability>>>>;
}

export interface AbilitiesInputs {
  views: readonly ReplicaView[];
  myKey: string | null;
}

const ALLOWED: Ability = { allowed: true };
const refused = (reason: AbilityRefusal): Ability => ({ allowed: false, reason });

const PROBE_POST = "ability-probe:post";
const PROBE_OP = "ability-probe:op";

const probeContexts = new WeakMap<ReplicaView, { visibleOps: Map<string, Op>; verdicts: Map<string, string>; visible: Set<string> }>();

/** The judge's causal context for a probe at the current frontier, built once per judged view. */
function probeContext(view: ReplicaView, myKey: string) {
  const cached = probeContexts.get(view);
  const post: Op = { ...probeBase(view, myKey), id: PROBE_POST, command: "post", commandArgs: ["probe"] };
  if (cached) {
    cached.visibleOps.set(PROBE_POST, post);
    return cached;
  }
  const visibleOps = new Map(view.byId);
  visibleOps.set(PROBE_POST, post);
  const verdicts = new Map<string, string>();
  for (const id of view.byId.keys()) verdicts.set(id, view.quarantine.get(id) ?? "honored");
  verdicts.set(PROBE_POST, "honored");
  const context = { visibleOps, verdicts, visible: new Set(visibleOps.keys()) };
  probeContexts.set(view, context);
  return context;
}

function probeBase(view: ReplicaView, myKey: string) {
  return { replica: view.replica, deps: [] as string[], kind: "command" as const, author: myKey, authorPubkey: myKey, field: "", mutation: "write" as const, value: null, hash: "", decodedProduct: view.product };
}

/**
 * The judge's target-independent application verdict for `command` by `myKey`, now. The probe op cites a
 * probe post of `myKey`'s own (honored, visible), so a target check passes and only a replica-wide rule
 * such as the archive can refuse it. Only that refusal is reported; anything else is the pre-judge's.
 */
function policyRefusal(view: ReplicaView, myKey: string, command: string): AbilityRefusal | null {
  const { visibleOps, verdicts, visible } = probeContext(view, myKey);
  const probe: Op = { ...probeBase(view, myKey), id: PROBE_OP, command, commandArgs: [PROBE_POST, PROBE_POST] };
  let status: ReturnType<typeof treehouseCommandOpStatus>;
  try {
    status = treehouseCommandOpStatus(schemaOf(view), probe, visible, { visibleOps, verdicts, validBeacons: [] });
  } catch {
    // A probe whose arguments the command's policy cannot read says nothing target-independent.
    return null;
  }
  return !status.ok && status.reason === "application_archived_thread" ? "archived thread" : null;
}

const schemaOf = (view: ReplicaView): ReplicaSchema => (view.product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema);

/** The schema field that holds `role` (the field declared `authority: role`). */
function holderField(schema: ReplicaSchema, role: string): string | null {
  return Object.keys(schema.fields).find((field) => authorityRole(schema, field) === role) ?? null;
}

/**
 * Row 805: the commands an ended log still takes, since the judge goes on honoring what a log held when it ended. Ending
 * one stops writing, inviting and admitting; it never stops taking access away. A role transfer (below) is the same: it
 * takes the role from the key that holds it, and a role holder cannot be removed.
 */
export const TAKES_ACCESS_AWAY: ReadonlySet<string> = new Set(["remove_member", "revoke_invitation"]);

export function abilityOf(view: ReplicaView, myKey: string | null, command: string): Ability {
  // Row 805: said before anything about the key, since no key can do this in an ended log.
  if (view.ended !== null && !TAKES_ACCESS_AWAY.has(command)) return refused(view.ended);
  if (myKey === null) return refused("identity_unavailable");
  const roles = treehouseCommandRoles(view.product, command);
  const permits = view.live.some(
    (d) => d.audience === myKey && d.ops.includes(command) && roles.every((role) => d.roles.includes(role)),
  );
  if (!permits) return refused("no_capability");
  const schema = schemaOf(view);
  for (const role of roles) {
    const field = holderField(schema, role);
    if (field === null || view.state[field] !== myKey) return refused("not_holder");
  }
  const policy = policyRefusal(view, myKey, command);
  if (policy !== null) return refused(policy);
  return ALLOWED;
}

/**
 * M1b.5: why this key's grants for `command` cannot be cited now, when no live grant permits it. The
 * candidates are the delegations the judge honors in this replica (lattice-client's treehouseDelegationStates,
 * the same query liveTreehouseDelegations filters) whose audience is this key and which carry the command and
 * its roles; each carries lattice-client's frontier verdict (revoked or lapsed). A revoke anywhere wins over a
 * lapse. Null when no such grant exists (never given, or never honored) or none is refused (the Ability's own
 * reason stands). Kept apart from `Ability`, whose `no_capability` a Core test pins to memberCapability.
 */
export function grantRefusal(view: ReplicaView, myKey: string | null, command: string): "revoked_capability" | "lease_expired" | null {
  if (myKey === null) return null;
  const roles = treehouseCommandRoles(view.product, command);
  let lapsed = false;
  for (const { delegation: d, refusal } of view.delegationStates.values()) {
    if (d.audience !== myKey || !d.ops.includes(command) || !roles.every((role) => d.roles.includes(role))) continue;
    if (refusal === "revoked_capability") return refusal;
    if (refusal === "lease_expired") lapsed = true;
  }
  return lapsed ? "lease_expired" : null;
}

/**
 * Row 638: the role-transfer actions, which are authority ops rather than commands, keyed beside the commands.
 * The Space has both, a Thread has `change_moderator` only.
 */
export const ROLE_TRANSFERS = { transfer_admin: "admin", change_moderator: "moderator" } as const;
export type RoleTransferAction = keyof typeof ROLE_TRANSFERS;

/**
 * The delegation `myKey` acquired `role` with, the one a transfer from it hands on (it keeps that delegation's ops,
 * lattice-client authorTreehouseRoleTransfer), or null. It is the delegation of the last honored role acquisition
 * (a genesis, transfer or succeed authority op writing the role's holder field) in the judge's canonical order
 * (`view.order`), so the same history picks the same parent whatever order its frames arrived in, and a plain
 * grant that merely carries the role (a narrower self-delegation, say) is never chosen (review round 1, row 638).
 * Null unless that acquisition names this key, the judge's holder field names this key, and the delegation is live.
 */
export function roleParent(view: ReplicaView, myKey: string | null, role: string): CarrierDelegation | null {
  if (myKey === null) return null;
  const field = holderField(schemaOf(view), role);
  if (field === null || view.state[field] !== myKey) return null;
  let acquired: string | null = null;
  for (const id of view.order) {
    const op = view.byId.get(id);
    if (op === undefined || op.kind !== "authority" || view.quarantine.has(id)) continue;
    const evidence = op.authority;
    if (evidence?.type !== "genesis" && evidence?.type !== "transfer" && evidence?.type !== "succeed") continue;
    const effects = op.effects ?? [{ field: op.field, mutation: op.mutation, value: op.value }];
    if (effects.some((e) => e.field === field && e.mutation === "write")) acquired = evidence.delegation.audience === myKey ? evidence.delegation.id : null;
  }
  if (acquired === null) return null;
  return view.live.find((d) => d.id === acquired && d.audience === myKey && d.roles.includes(role)) ?? null;
}

/**
 * Row 638: whether this key could transfer `role` now: the judge's materialized holder field names this key and a
 * live delegation of this key carries the role. No delegation is `no_capability`; one that is not the holder's
 * is `not_holder`; a holder with no live acquisition delegation (roleParent null) is `no_capability`. Who receives
 * it is the command's own check.
 */
export function roleTransferAbility(view: ReplicaView, myKey: string | null, action: RoleTransferAction): Ability {
  if (myKey === null) return refused("identity_unavailable");
  const role = ROLE_TRANSFERS[action];
  if (!view.live.some((d) => d.audience === myKey && d.roles.includes(role))) return refused("no_capability");
  const field = holderField(schemaOf(view), role);
  if (field === null || view.state[field] !== myKey) return refused("not_holder");
  return roleParent(view, myKey, role) === null ? refused("no_capability") : ALLOWED;
}

export function projectAbilities(inputs: AbilitiesInputs): Abilities {
  const replicas: Record<string, Record<string, Ability>> = {};
  for (const view of inputs.views) {
    const entry: Record<string, Ability> = {};
    for (const command of treehouseCommandDecoders(view.product).keys()) entry[command] = abilityOf(view, inputs.myKey, command);
    if (view.product === "Treehouse.Space") entry.transfer_admin = roleTransferAbility(view, inputs.myKey, "transfer_admin");
    entry.change_moderator = roleTransferAbility(view, inputs.myKey, "change_moderator");
    replicas[view.replica] = entry;
  }
  return { replicas };
}

/** Every command of every replica refused with `reason` (a session phase in which nothing is signed). */
export function withoutCommands(abilities: Abilities, reason: AbilityRefusal): Abilities {
  const replicas: Record<string, Record<string, Ability>> = {};
  for (const [replica, commands] of Object.entries(abilities.replicas))
    replicas[replica] = Object.fromEntries(Object.keys(commands).map((command) => [command, refused(reason)]));
  return { replicas };
}
