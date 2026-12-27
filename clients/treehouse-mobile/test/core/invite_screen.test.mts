import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdminCeremonyView } from "../../src/session/ceremony/admin_saga";
import type { AdminStep } from "../../src/session/ceremony/types";

// M2.4: the admin's Invite screen as a pure function of the saved step (04 Invite ceremony). Panels and action
// ids are compared, and copy is compared with the strings module the screen renders.

const view = (step: AdminStep, extra: Partial<AdminCeremonyView> = {}): AdminCeremonyView => ({
  recipient: "cmVjaXBpZW50LWtleS1mb3ItdGVzdHM=",
  step,
  petname: null,
  joinerRealm: "m-test",
  invitationId: step === "request_scanned" ? null : "inv-1",
  refusal: null,
  busy: false,
  invitationRevoked: false,
  invitationAdmitted: false,
  recipientRemoved: false,
  invitationStale: false,
  ...extra,
});
const ctx = { keyCheck: "cmVjaXBpZW", online: true, offer: "offer-text" };

test("every AdminStep maps to its 04 panel and actions", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { ADMIN_STEPS } = await import("../../src/session/ceremony/types");
  const expected: Record<AdminStep, [string, string[]]> = {
    request_scanned: ["confirm", ["create", "cancel"]],
    invitation_saved: ["on_relay_wait", ["sync", "revoke"]],
    invitation_on_relay: ["offer", ["share", "copy", "next", "revoke"]],
    offer_shown: ["offer", ["share", "copy", "next", "revoke"]],
    acceptance_scanned: ["admit", ["admit", "paste_acceptance", "revoke", "cancel"]],
    admission_saved: ["done", ["close"]],
    admission_on_relay: ["done", ["close"]],
  };
  for (const step of ADMIN_STEPS) {
    const screen = inviteScreen(view(step), ctx);
    assert.deepEqual([screen.panel, screen.actions.map((a) => a.id)], expected[step], step);
  }
  const none = inviteScreen(null, ctx);
  assert.deepEqual([none.panel, none.actions.map((a) => a.id)], ["paste_request", ["paste_request"]]);
  const next = inviteScreen(view("offer_shown"), { ...ctx, next: true });
  assert.deepEqual([next.panel, next.actions.map((a) => a.id)], ["paste_acceptance", ["paste_acceptance", "revoke"]]);
  const { inviteFlow } = await import("../../src/ui/strings");
  assert.equal(inviteScreen(view("request_scanned"), ctx).title, inviteFlow.confirmTitle);
  assert.ok(inviteScreen(view("request_scanned"), ctx).body.includes("cmVjaXBpZW"), "Is this them? shows the key check");
  assert.equal(inviteScreen(view("request_scanned"), ctx).nameField, true);
  const admit = inviteScreen(view("acceptance_scanned", { petname: "Sim joiner" }), ctx);
  assert.ok(admit.body.includes("Sim joiner") && admit.body.includes(inviteFlow.levelMember), "the admit summary names them and the level");
  const busy = inviteScreen(view("offer_shown", { busy: true }), ctx);
  assert.ok(busy.actions.every((a) => a.disabled), "every action waits while a step runs");
});

test("Create invitation is replaced by Revoke once an invitation exists", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { ADMIN_STEPS } = await import("../../src/session/ceremony/types");
  const before = inviteScreen(view("request_scanned"), ctx).actions.map((a) => a.id);
  assert.ok(before.includes("create") && !before.includes("revoke"));
  for (const step of ADMIN_STEPS.slice(1, 4)) {
    const ids = inviteScreen(view(step), ctx).actions.map((a) => a.id);
    assert.ok(ids.includes("revoke") && !ids.includes("create") && !ids.includes("cancel"), step);
  }
});

test("a revoked invitation shows the revoked line and only Cancel", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { inviteFlow } = await import("../../src/ui/strings");
  for (const step of ["invitation_saved", "invitation_on_relay", "offer_shown"] as const) {
    const screen = inviteScreen(view(step, { invitationRevoked: true }), ctx);
    assert.equal(screen.panel, "revoked");
    assert.equal(screen.body, inviteFlow.revokedBody);
    assert.deepEqual(screen.actions.map((a) => a.id), ["cancel"]);
  }
});

test("the on-relay wait says so when the link is not live", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { inviteFlow } = await import("../../src/ui/strings");
  assert.ok(!inviteScreen(view("invitation_saved"), ctx).body.includes(inviteFlow.offlineLine));
  assert.ok(inviteScreen(view("invitation_saved"), { ...ctx, online: false }).body.includes(inviteFlow.offlineLine));
});

// Row 669: the admin saga keeps a refusal in memory only, so the ways forward come from the saved step.
test("the admit step keeps a corrected paste, Revoke and Cancel with no refusal to show", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const ids = (extra: Partial<AdminCeremonyView>) => inviteScreen(view("acceptance_scanned", extra), ctx).actions.map((a) => a.id);
  assert.deepEqual(ids({}), ["admit", "paste_acceptance", "revoke", "cancel"]);
  assert.deepEqual(ids({ invitationAdmitted: true }), ["admit", "paste_acceptance", "cancel"], "a spent invitation is never revoked");
});

test("a ceremony saved at acceptance_scanned always offers Cancel (row 669)", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const states: Partial<AdminCeremonyView>[] = [
    {},
    { invitationAdmitted: true },
    { invitationRevoked: true },
    { recipientRemoved: true },
    { invitationStale: true },
  ];
  for (const extra of states) {
    const screen = inviteScreen(view("acceptance_scanned", { ...extra, refusal: null }), ctx);
    assert.ok(screen.actions.some((a) => a.id === "cancel"), JSON.stringify(extra));
  }
});

test("done shows Saved on this phone until the relay acknowledges, then On relay", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { inviteFlow, deliveryLabel } = await import("../../src/ui/strings");
  const saved = inviteScreen(view("admission_saved"), ctx);
  const onRelay = inviteScreen(view("admission_on_relay"), ctx);
  assert.equal(saved.body, inviteFlow.doneSaved);
  assert.ok(saved.body.startsWith(deliveryLabel.saved));
  assert.equal(onRelay.body, inviteFlow.doneOnRelay);
  assert.ok(onRelay.body.startsWith(deliveryLabel.on_relay));
});

test("paste refusals reach the screen", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { ceremonyRefusalCopy } = await import("../../src/ui/strings");
  // Text that never decoded has no record: the screen passes the refusal in.
  assert.equal(inviteScreen(null, { ...ctx, pasteRefusal: "invalid_artifact_format" }).refusal, ceremonyRefusalCopy.invalid_artifact_format);
  // A refusal kept on the record (scanAcceptance names its recipient once decoded) shows on that step.
  assert.equal(inviteScreen(view("offer_shown", { refusal: "invalid_acceptance" }), { ...ctx, next: true }).refusal, ceremonyRefusalCopy.invalid_acceptance);
  // A damaged acceptance refused at Admit: a corrected one can be pasted over it, or the unspent invitation revoked.
  const damaged = inviteScreen(view("acceptance_scanned", { refusal: "invalid_acceptance" }), ctx);
  assert.deepEqual(damaged.actions.map((a) => a.id), ["admit", "paste_acceptance", "revoke", "cancel"]);
  // 04: more than three threads is refused on Is this them?, with the reason.
  const scope = inviteScreen(view("request_scanned", { refusal: "thread_scope_exceeds_routes" }), ctx);
  assert.equal(scope.panel, "confirm");
  assert.equal(scope.refusal, ceremonyRefusalCopy.thread_scope_exceeds_routes);
});

test("the screen polls only what is left to wait for (row 624 PR review)", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const noOffer = { ...ctx, offer: null };
  // This phone's own admit: the invitation is admitted in the held Space, and the relay is still awaited.
  assert.equal(inviteScreen(view("admission_saved", { invitationAdmitted: true }), ctx).poll, "admission");
  assert.equal(inviteScreen(view("admission_saved", { invitationAdmitted: true, recipientRemoved: true }), ctx).poll, null);
  assert.equal(inviteScreen(view("admission_on_relay", { invitationAdmitted: true }), ctx).poll, null);
  assert.equal(inviteScreen(view("invitation_saved"), ctx).poll, "invitation");
  assert.equal(inviteScreen(view("invitation_saved", { invitationRevoked: true }), ctx).poll, null);
  assert.equal(inviteScreen(view("offer_shown"), noOffer).poll, "offer");
  assert.equal(inviteScreen(view("offer_shown"), ctx).poll, null, "an offer already handed out is not fetched again");
  // Admitted on another admin phone before this one had the acceptance: no offer fetch and no poll.
  const elsewhere = inviteScreen(view("offer_shown", { invitationAdmitted: true }), noOffer);
  assert.equal(elsewhere.panel, "admitted");
  assert.equal(elsewhere.poll, null);
  assert.equal(inviteScreen(view("acceptance_scanned", { invitationAdmitted: true }), ctx).panel, "admit", "this phone's own admit resumes");
});
