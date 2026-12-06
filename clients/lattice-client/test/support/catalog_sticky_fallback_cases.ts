// Row 614 sticky-fallback requests. A blocked fallback that would save completing
// union history next to the original catalogs must not issue a checkpoint that
// the evaluator would refuse on reopen: such a step rejects with the candidate
// refusal, and its original installed state still reopens (":original"). A
// fallback whose checkpoint replays is issued and reopened as before (":reopen").
import assert from "node:assert/strict";
import { trustFixture, fixtureId, fixtureSigner, signedCatalog } from "./export_treehouse_catalog_trust";
import { authorTreehouseRoleTransfer } from "../../src/treehouse";
import { transportCatalogId } from "../../src/treehouse_catalog_codec";
import type { CatalogEntry, TransportCatalog } from "../../src/treehouse_catalog_codec";
import { prepareTreehouseCatalogInstallation, evaluateTreehouseCatalogTrust } from "../../src/treehouse_catalog_trust";
import type { InstalledTreehouseCatalogTrustV1, TreehouseCatalogEvidencePage } from "../../src/treehouse_catalog_trust";

export type StickyFallbackCase = {
  name: string;
  installed: InstalledTreehouseCatalogTrustV1;
  incoming: TreehouseCatalogEvidencePage;
  expectedKind: string;
  expectedReason: string | null;
  role: "step" | "reopen" | "original" | "control";
  /** Step only: the replica whose history the step page completes. */
  completingReplica?: string;
  /** Control only: the two fork siblings, one of which the route conflict names. */
  siblingIds?: string[];
};

export const stickyFallbackExpected = {trustRevision: 0, historyGeneration: 0};
const empty = (): TreehouseCatalogEvidencePage => ({catalogs: [], rotations: [], histories: [], cutoffProofs: []});
const evaluate = (installed: InstalledTreehouseCatalogTrustV1, incoming: Partial<TreehouseCatalogEvidencePage> = {}) =>
  evaluateTreehouseCatalogTrust({installed, expected: stickyFallbackExpected, incoming: {...empty(), ...incoming}});
const sortEntries = (entries: CatalogEntry[]) => [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.replica), Buffer.from(b.replica)));

export async function stickyFallbackCases(): Promise<StickyFallbackCase[]> {
  const cases: StickyFallbackCase[] = [];
  // Sticky: the fallback checkpoint replays, so the step is issued and its next reopens.
  const sticky = async (name: string, installed: InstalledTreehouseCatalogTrustV1, incoming: TreehouseCatalogEvidencePage,
    expectedReason: string, completingReplica: string) => {
    const decision = await evaluate(installed, incoming);
    assert.equal(decision.kind, "retain_blocked", `${name}: ${JSON.stringify(decision.detail)}`);
    cases.push({name: `${name}:step`, installed: structuredClone(installed), incoming: structuredClone(incoming),
      expectedKind: "retain_blocked", expectedReason, role: "step", completingReplica});
    cases.push({name: `${name}:reopen`, installed: structuredClone(decision.next), incoming: empty(),
      expectedKind: "retain_blocked", expectedReason, role: "reopen"});
  };
  // Refused: the checkpoint would not replay, so the step rejects with the
  // candidate refusal and the unchanged original state reopens.
  const refused = async (name: string, installed: InstalledTreehouseCatalogTrustV1, incoming: TreehouseCatalogEvidencePage,
    expectedReason: string, originalReason: string, completingReplica: string) => {
    cases.push({name: `${name}:step`, installed: structuredClone(installed), incoming: structuredClone(incoming),
      expectedKind: "reject", expectedReason, role: "step", completingReplica});
    cases.push({name: `${name}:original`, installed: structuredClone(installed), incoming: empty(),
      expectedKind: "retain_blocked", expectedReason: originalReason, role: "original"});
  };

  // R1/R2/N1 share one fork: `right` reuses left's Space route for a Thread
  // whose history is withheld, so `right` is pending and reserves no route.
  const f = await trustFixture(2), t1 = f.threads[1]!;
  const baseCatalog = {...f.catalog, entries: f.catalog.entries.filter((e) => e.replica !== t1.replica)};
  const baseHistories = f.histories.filter((h) => h.replica !== t1.replica);
  const prepared = await prepareTreehouseCatalogInstallation({review: f.review, history: baseHistories[0]!,
    store: {kind: "verified_fresh", expected: stickyFallbackExpected}});
  assert.equal(prepared.kind, "propose");
  const first = await evaluate(prepared.next, {catalogs: [await signedCatalog(baseCatalog, f.catalogSigner)], histories: baseHistories});
  assert.equal(first.kind, "propose");
  const revision = (entries: CatalogEntry[]): TransportCatalog =>
    ({...baseCatalog, entries, previous: transportCatalogId(baseCatalog), revision: 1});
  const left = revision(baseCatalog.entries.map((e) => ({...e, route: `/r/${fixtureId(`row614-left-${e.replica}`)}`})));
  const right = revision(f.catalog.entries.map((e) => e.replica === t1.replica ?
    {...e, route: left.entries.find((x) => x.kind === "space")!.route} : e));
  const catalogs = [await signedCatalog(left, f.catalogSigner), await signedCatalog(right, f.catalogSigner)];
  const fork = await evaluate(first.next, {catalogs});
  assert.equal(fork.kind, "retain_blocked"); assert.equal(fork.reason, "catalog_fork");
  assert.deepEqual(fork.detail.pendingProofIds, [transportCatalogId(right)]);
  const child = f.histories.find((h) => h.replica === t1.replica)!;

  await refused("row614-r1-fork-route-conflict", fork.next, {...empty(), histories: [child]},
    "invalid_catalog_transition", "catalog_fork", t1.replica);
  await refused("row614-r2-unrelated-candidate-failure", fork.next, {...empty(), catalogs: ["malformed"], histories: [child]},
    "malformed_catalog", "catalog_fork", t1.replica);

  // R3: a fork whose pending sibling would reuse the other sibling's route,
  // frozen further by a Thread moderator change that refuses an accepted entry.
  const g = await trustFixture(2), t0 = g.threads[0]!, t1b = g.threads[1]!;
  const space = g.catalog.entries.filter((e) => e.kind === "space");
  const base0 = {...g.catalog, entries: space};
  const history = (replica: string) => g.histories.find((h) => h.replica === replica)!;
  const prepared0 = await prepareTreehouseCatalogInstallation({review: g.review, history: history(g.space.replica),
    store: {kind: "verified_fresh", expected: stickyFallbackExpected}});
  assert.equal(prepared0.kind, "propose");
  const install0 = await evaluate(prepared0.next, {catalogs: [await signedCatalog(base0, g.catalogSigner)],
    histories: [history(g.space.replica), history(t0.replica)]});
  assert.equal(install0.kind, "propose");
  const rev0 = (entries: CatalogEntry[]): TransportCatalog =>
    ({...base0, entries: sortEntries(entries), previous: transportCatalogId(base0), revision: 1});
  const e0 = g.catalog.entries.find((e) => e.replica === t0.replica)!, e1 = g.catalog.entries.find((e) => e.replica === t1b.replica)!;
  const accepted = await evaluate(install0.next, {catalogs: [await signedCatalog(rev0([...space, e0]), g.catalogSigner)]});
  assert.equal(accepted.kind, "propose");
  const moved = `/r/${fixtureId("row614-b-space")}`;
  const b = rev0(space.map((e) => ({...e, route: moved})));
  const c = rev0([...space, {...e1, route: moved}]);
  const fork0 = await evaluate(accepted.next, {catalogs: [await signedCatalog(b, g.catalogSigner), await signedCatalog(c, g.catalogSigner)]});
  assert.equal(fork0.kind, "retain_blocked"); assert.equal(fork0.reason, "catalog_fork");
  let authority: InstalledTreehouseCatalogTrustV1 | undefined;
  for (let n = 0; n < 32 && !authority; n++) {
    const {frame} = await authorTreehouseRoleTransfer({replica: t0.replica, deps: [t0.genesis.id], signer: t0.signer, parent: t0.delegation,
      recipient: fixtureSigner(`row614-r3-successor-${n}`).publicKey, action: "change_moderator"});
    const d = await evaluate(fork0.next, {histories: [{replica: t0.replica, frames: [...t0.frames, frame], rejected: []}]});
    if (d.kind === "retain_blocked" && d.reason === "authority_changed" && d.next.blocked!.opIds.includes(t0.creation.id)) authority = d.next;
  }
  assert.ok(authority, "a disposable moderator transfer must refuse the accepted Thread creation");
  const reopened = await evaluate(authority);
  assert.equal(reopened.kind, "retain_blocked", "the authority freeze itself reopens");
  await refused("row614-r3-authority-after-fork", authority, {...empty(), histories: [history(t1b.replica)]},
    "invalid_catalog_transition", "authority_changed", t1b.replica);

  // N1: a Space admin transfer refuses an entry both siblings share, so every
  // sibling stays pending-diagnostic and no route is reserved on reopen.
  const {frame: spaceTransfer} = await authorTreehouseRoleTransfer({replica: f.space.replica, deps: [f.space.creation.id], signer: f.root,
    recipient: fixtureSigner("row614-n1-space-successor").publicKey, parent: f.space.delegation, action: "transfer_admin"});
  const shared = await evaluate(fork.next, {histories: [{...f.histories[0]!, frames: [...f.space.frames, spaceTransfer]}]});
  assert.equal(shared.kind, "retain_blocked"); assert.equal(shared.reason, "authority_changed");
  await sticky("row614-n1-shared-refusal", shared.next, {...empty(), histories: [child]},
    "authority_changed", t1.replica);

  // Control: the same evidence without a freeze names the candidate failure.
  cases.push({name: "row614-r1-unblocked-control", installed: structuredClone(first.next),
    incoming: {...empty(), catalogs, histories: [child]}, expectedKind: "reject", expectedReason: "invalid_catalog_transition",
    role: "control", siblingIds: [transportCatalogId(left), transportCatalogId(right)]});
  return cases;
}

type OrderedInput = {installed: InstalledTreehouseCatalogTrustV1; incoming: TreehouseCatalogEvidencePage};
/** The delivery-order reversal used by native_catalog_resolver_peer.ts, on a copy. */
export function reverseOrder<T extends OrderedInput>(value: T): T {
  const input = structuredClone(value);
  input.installed.catalogs.reverse(); input.installed.rotations.reverse(); input.installed.histories.reverse(); input.installed.cutoffProofs.reverse();
  input.incoming.catalogs = [...input.incoming.catalogs].reverse(); input.incoming.rotations = [...input.incoming.rotations].reverse();
  input.incoming.histories = [...input.incoming.histories].reverse(); input.incoming.cutoffProofs = [...input.incoming.cutoffProofs].reverse();
  for (const h of [...input.installed.histories, ...input.incoming.histories]) { h.frames = [...h.frames].reverse(); h.rejected = [...h.rejected].reverse(); }
  return input;
}
