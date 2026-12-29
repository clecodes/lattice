import assert from "node:assert/strict";
import { register } from "node:module";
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
const ctx = { keyCheck: "cmVjaXBpZW", online: true, offer: "offer-text", canInvite: true, canAdmit: true, canRevoke: true };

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
  for (const abilities of [{}, { canInvite: false, canAdmit: false, canRevoke: false }]) {
    for (const extra of states) {
      const screen = inviteScreen(view("acceptance_scanned", { ...extra, refusal: null }), { ...ctx, ...abilities });
      assert.ok(screen.actions.some((a) => a.id === "cancel"), JSON.stringify([extra, abilities]));
    }
  }
});

// Row 668: each action needs its own ability, not issue_invitation.
test("each invite action follows the ability it signs with", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { ADMIN_STEPS } = await import("../../src/session/ceremony/types");
  type Abilities = { canInvite?: boolean; canAdmit?: boolean; canRevoke?: boolean };
  const ids = (v: AdminCeremonyView | null, abilities: Abilities, extra: { next?: boolean } = {}) =>
    inviteScreen(v, { ...ctx, ...abilities, ...extra }).actions.map((a) => a.id);
  // Issue lost: an open ceremony is finished or ended; nothing new is created, and no name is asked for.
  const noIssue = { canInvite: false };
  assert.deepEqual(ids(null, noIssue), []);
  assert.deepEqual(ids(view("request_scanned"), noIssue), ["cancel"]);
  assert.equal(inviteScreen(view("request_scanned"), { ...ctx, ...noIssue }).nameField, false);
  assert.deepEqual(ids(view("invitation_saved"), noIssue), ["sync", "revoke"]);
  assert.deepEqual(ids(view("offer_shown"), noIssue), ["share", "copy", "next", "revoke"]);
  assert.deepEqual(ids(view("offer_shown"), noIssue, { next: true }), ["paste_acceptance", "revoke"]);
  assert.deepEqual(ids(view("acceptance_scanned"), noIssue), ["admit", "paste_acceptance", "revoke", "cancel"]);
  assert.equal(inviteScreen(view("invitation_saved"), { ...ctx, ...noIssue }).poll, "invitation");
  // Admit lost: no Admit.
  assert.deepEqual(ids(view("acceptance_scanned"), { canAdmit: false }), ["paste_acceptance", "revoke", "cancel"]);
  assert.deepEqual(ids(view("request_scanned"), { canAdmit: false }), ["create", "cancel"]);
  // Revoke lost: Cancel ends the ceremony at every step that offered Revoke.
  const noRevoke = { canRevoke: false };
  for (const step of ADMIN_STEPS.slice(1, 5)) {
    const offered = ids(view(step), noRevoke);
    assert.ok(offered.includes("cancel") && !offered.includes("revoke"), step);
  }
  assert.deepEqual(ids(view("offer_shown"), noRevoke, { next: true }), ["paste_acceptance", "cancel"]);
  // Issue and admit lost: no progress action before the saved admit step, and the saga is asked for nothing.
  const neither = { canInvite: false, canAdmit: false };
  for (const step of ["invitation_saved", "invitation_on_relay", "offer_shown"] as const) assert.deepEqual(ids(view(step), neither), ["revoke"], step);
  assert.deepEqual(ids(view("offer_shown"), neither, { next: true }), ["revoke"]);
  for (const step of ADMIN_STEPS) assert.equal(inviteScreen(view(step), { ...ctx, offer: null, ...neither }).poll, null, step);
  // At acceptance_scanned the correction and end actions still show: pasting signs nothing (row 669).
  assert.deepEqual(ids(view("acceptance_scanned"), neither), ["paste_acceptance", "revoke", "cancel"]);
  assert.deepEqual(ids(view("acceptance_scanned"), { ...neither, canRevoke: false }), ["paste_acceptance", "cancel"]);
});

test("a saved ceremony is never replaced by the capability line; only the start needs issue (row 668)", async () => {
  const { inviteCapability } = await import("../../src/ui/invite_view");
  const { GROUP_ENDED, refusalCopy } = await import("../../src/ui/strings");
  const issue = { canInvite: true, canAdmit: false };
  const admit = { canInvite: false, canAdmit: true };
  const neither = { canInvite: false, canAdmit: false };
  const saved = view("acceptance_scanned");
  assert.deepEqual(inviteCapability(saved, issue, false), { blocked: false, line: null });
  assert.deepEqual(inviteCapability(saved, admit, false), { blocked: false, line: null });
  assert.deepEqual(inviteCapability(saved, neither, false), { blocked: false, line: refusalCopy.no_capability });
  assert.deepEqual(inviteCapability(saved, neither, true), { blocked: false, line: GROUP_ENDED });
  assert.deepEqual(inviteCapability(null, issue, false), { blocked: false, line: null });
  assert.deepEqual(inviteCapability(null, admit, false), { blocked: true, line: refusalCopy.no_capability });
  assert.deepEqual(inviteCapability(null, neither, true), { blocked: true, line: GROUP_ENDED });
});

test("the offer text shows only on the offer panel while the key can still finish (row 668)", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const artifact = (v: AdminCeremonyView, extra: { canInvite?: boolean; canAdmit?: boolean; next?: boolean } = {}) =>
    inviteScreen(v, { ...ctx, ...extra }).artifact;
  assert.equal(artifact(view("offer_shown")), "offer-text");
  assert.equal(artifact(view("offer_shown"), { canInvite: false }), "offer-text");
  assert.equal(artifact(view("offer_shown"), { canAdmit: false }), "offer-text");
  assert.equal(artifact(view("offer_shown"), { canInvite: false, canAdmit: false }), null, "an offer already fetched is taken away");
  assert.equal(artifact(view("offer_shown"), { next: true }), null);
  assert.equal(artifact(view("offer_shown", { invitationRevoked: true })), null);
});

test("an omitted ability is not permission", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  // The type requires all three; a caller that gets round it is still offered nothing that needs one.
  const bare = { keyCheck: "k", online: true, offer: null } as unknown as Parameters<typeof inviteScreen>[1];
  assert.deepEqual(inviteScreen(view("acceptance_scanned"), bare).actions.map((a) => a.id), ["paste_acceptance", "cancel"]);
  assert.deepEqual(inviteScreen(null, bare).actions, []);
});

// The route (src/app/invite.tsx) loaded over stubs: React and the native modules are replaced for that one file, so
// calling it returns the element tree it would render.
type Element = { type: unknown; props: { testID?: string; children?: unknown } };
const ROUTE_STUBS: Record<string, string> = {
  // The route starts `recipient` and `held` from a function and a bare null: `seed` can stand in for the latter.
  react: `export default {}; export const useState = (v) => [v === null ? (globalThis.inviteRoute.seed?.shift() ?? null) : typeof v === "function" ? v() : v, () => {}];
    export const useEffect = () => {}; export const useCallback = (f) => f; export const useSyncExternalStore = (_s, get) => get();`,
  "react/jsx-runtime": `export const Fragment = "Fragment"; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`,
  "../ui/useNotice": "export const useNotice = () => [null, () => {}];",
  "react-native": `export const Text = "Text", TextInput = "TextInput", Alert = {}, AppState = {}, AccessibilityInfo = {};
    export const StyleSheet = { create: (s) => s };`,
  "expo-router": `export const router = {}; export const useLocalSearchParams = () => globalThis.inviteRoute.params;`,
  "../ui/handoff": `export const copyText = 0, pasteText = 0, shareText = 0;`,
  "../ui/OnboardingParts": `export const ArtifactBox = "ArtifactBox", Body = "Body", Button = "Button", ErrorLine = "ErrorLine", Page = "Page";`,
  "../ui/SessionProvider": `export const useSession = () => globalThis.inviteRoute.context;`,
  "../ui/theme": `export const usePalette = () => ({});`,
  "../ui/useReadModel": `export const useReadModel = (select) => select(globalThis.inviteRoute.models);`,
};

const elements = (node: unknown): Element[] => {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== "object" || node === null) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
};

test("the Invite route keeps a saved ceremony and gives each action its own ability (rows 668, 669)", async () => {
  // `register`, not `registerHooks`: the latter needs Node 22.15, and the Core tests run from 22.13.
  const loader = `const stubs = ${JSON.stringify(ROUTE_STUBS)};
    export const resolve = (specifier, context, next) => {
      const stub = context.parentURL?.endsWith("/src/app/invite.tsx") ? stubs[specifier] : undefined;
      return stub === undefined ? next(specifier, context) : { url: "data:text/javascript," + encodeURIComponent(stub), shortCircuit: true };
    };`;
  register(`data:text/javascript,${encodeURIComponent(loader)}`);
  const { default: Invite } = await import("../../src/app/invite");
  const { keyToParam } = await import("../../src/ui/route_param");
  const { GROUP_ENDED, refusalCopy } = await import("../../src/ui/strings");
  const saved = view("acceptance_scanned");
  const render = (commands: string[], records: AdminCeremonyView[], ended = false, offer?: string) => {
    const admin = { subscribe: () => () => {}, state: () => records };
    Object.assign(globalThis, {
      inviteRoute: {
        params: { recipient: keyToParam(saved.recipient) },
        context: { admin, session: null, displayName: () => "" },
        // The first state started from null is the offer the saga handed out.
        seed: offer === undefined ? [] : [{ admin, invitationId: records[0]?.invitationId, text: offer }],
        models: {
          linkStatus: { pill: "live" },
          group: { replica: "space", ended },
          abilities: { replicas: { space: Object.fromEntries(commands.map((c) => [c, { allowed: true }])) } },
        },
      },
    });
    const tree = elements((Invite as () => unknown)());
    return {
      ids: tree.flatMap((e) => (e.props.testID ? [e.props.testID] : [])),
      text: tree.flatMap((e) => (e.type === "Body" ? [e.props.children] : [])),
    };
  };
  // Every ability combination on each kind of screen: the route renders what inviteScreen gives for those same
  // abilities, so an ability read from the wrong command, or dropped, shows.
  const { inviteScreen, inviteCapability } = await import("../../src/ui/invite_view");
  const views = [null, view("request_scanned"), view("offer_shown"), saved];
  for (const bits of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const abilities = { canInvite: (bits & 1) !== 0, canAdmit: (bits & 2) !== 0, canRevoke: (bits & 4) !== 0 };
    const commands = [
      ...(abilities.canInvite ? ["issue_invitation"] : []),
      ...(abilities.canAdmit ? ["admit_member"] : []),
      ...(abilities.canRevoke ? ["revoke_invitation"] : []),
    ];
    for (const v of views) {
      const offer = v?.step === "offer_shown" ? "offer-text" : null;
      const screen = inviteScreen(v, { ...ctx, offer, ...abilities });
      const expected = inviteCapability(v, abilities, false).blocked
        ? []
        : [
            `invite-${screen.panel}`,
            ...(screen.nameField ? ["invite-name"] : []),
            ...(screen.artifact ? ["invite-artifact"] : []),
            ...screen.actions.map((a) => `invite-${a.id}`),
          ];
      assert.deepEqual(render(commands, v ? [v] : [], false, offer ?? undefined).ids, expected, `${v?.step ?? "start"} with ${commands.join()}`);
    }
  }
  const ended = render([], [saved], true);
  assert.deepEqual(ended.ids, ["invite-admit", "invite-paste_acceptance", "invite-cancel"]);
  assert.ok(ended.text.includes(GROUP_ENDED));
  assert.deepEqual(render(["admit_member"], []).text, [refusalCopy.no_capability], "only the start needs issue_invitation");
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
