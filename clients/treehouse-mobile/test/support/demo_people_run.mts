import { pubkeyFingerprint } from "../../src/session/key_check";
import { timelineItems } from "../../src/ui/thread_view";
import { message as messageCopy } from "../../src/ui/strings";
import { PeopleScenario } from "./people_scenario";

// Row 638 (M2.5, Core tier, loopback only): the scripted member-management demo. A local BEAM relay
// (`pilot_node.exs`) admits the admin, an observer and a pool of joiner keys; robin and sam join through the real
// ceremony and post; sam goes offline with two unsent posts; the admin removes sam, makes robin the moderator and
// then the admin. Every claim is checked against the observer's own pull, judged by lattice-client. Nothing is sent
// to a public relay, no simulator or device is used, and no seed is printed: keys show only as key checks.
// From the repo root, once: `MIX_ENV=test ~/.asdf/shims/mix compile`, then
// `npm --prefix clients/treehouse-mobile run demo:people`.

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
}

async function main(): Promise<void> {
  let s: PeopleScenario | null = null;
  try {
    s = await PeopleScenario.start();
    const sc = s;
    const names = new Map([
      [sc.env.group.admin.pubkey, "admin"],
      [sc.robin.id.pubkey, "robin"],
      [sc.sam.id.pubkey, "sam"],
    ]);
    const nameOf = (key: string | null) => (key === null ? "none" : (names.get(key) ?? pubkeyFingerprint(key)));
    console.log(`PEOPLE_DEMO_READY admin ${pubkeyFingerprint(sc.env.group.admin.pubkey)}`);
    console.log(`JOINED robin ${pubkeyFingerprint(sc.robin.id.pubkey)}, JOINED sam ${pubkeyFingerprint(sc.sam.id.pubkey)}`);
    const earlier = await sc.bothPost();
    const first = await sc.observe();
    check(first.postsBy(sc.robin.id.pubkey).includes(earlier.robin) && first.postsBy(sc.sam.id.pubkey).includes(earlier.sam), "both posts on the relay");
    console.log("POSTED robin 1, sam 1 (each on the relay, counted by the observer)");
    check((await sc.session("robin").setPetname(sc.sam.id.pubkey, "Sam")).ok, "robin names sam");

    const offline = await sc.samOfflinePosts(2);
    const pending = sc.session("sam").read().timelines[sc.thread]!.messages.filter((m) => offline.includes(m.id) && m.delivery !== "on_relay").length;
    console.log(`SAM_OFFLINE ${pending} saved on phone`);

    const removed = await sc.removeSam();
    const afterRemoval = await sc.observe();
    const samGrants = [...afterRemoval.threadGrants.values(), ...afterRemoval.spaceGrants.values()].filter((g) => g.audience === sc.sam.id.pubkey);
    const revoked = samGrants.filter((g) => g.refusal === "revoked_capability").length;
    check(removed.removal !== null && afterRemoval.spaceFrames.some((f) => f.id === removed.removal), "remove_member on the relay");
    check(!afterRemoval.members.includes(sc.sam.id.pubkey) && revoked === samGrants.length, "the observer agrees");
    console.log(
      `REMOVED sam: revocations ${removed.revocations.length}, remove_member on relay; observer members [${afterRemoval.members.map(nameOf).join(", ")}], sam grants revoked ${revoked}/${samGrants.length}`,
    );

    const models = await sc.samOnline(offline);
    const mine = models.timelines[sc.thread]!.messages.filter((m) => offline.includes(m.id));
    const reasons = [...new Set(mine.map((m) => m.notCountedReason))].join(", ");
    const items = timelineItems(models.timelines[sc.thread]!, () => "You", () => ({ key: "d", label: "Today" }), undefined, models.status.phase);
    const lines = items.filter((i) => i.kind === "message" && offline.includes(i.message.id) && i.reasonLine === messageCopy.notCountedRemoved).length;
    check(lines === offline.length, "the removal line under each");
    const seen = await sc.observe();
    const counted = offline.filter((id) => seen.postsBy(sc.sam.id.pubkey).includes(id)).length;
    const refused = await sc.session("sam").postMessage(sc.thread, "after the removal");
    check(!refused.ok, "sam's post is refused");
    console.log(
      `SAM_ONLINE phase ${models.status.phase}; ${mine.length} unsent → not counted (${reasons}) on sam, observer counts ${counted}; sam post refused ${refused.ok ? "-" : refused.reason}`,
    );
    check(models.status.phase === "removed" && counted === 0, "removed and uncounted");

    await sc.pullUntil("robin", (m) => !m.roster.members.some((e) => e.pubkey === sc.sam.id.pubkey));
    const robin = sc.session("robin").read();
    const robinItems = timelineItems(robin.timelines[sc.thread]!, (k) => robin.petnames[k] ?? pubkeyFingerprint(k), () => ({ key: "d", label: "Today" }));
    const samPost = robinItems.find((i) => i.kind === "message" && i.message.id === earlier.sam);
    check(samPost?.kind === "message" && samPost.message.standing === "honored", "sam's earlier post still counts on robin");
    console.log(`ROBIN sees sam's earlier post as "${samPost?.kind === "message" ? samPost.authorName : "?"}"`);

    await sc.moderatorToRobin();
    const moderated = await sc.observe();
    const signsBefore = sc.admin.signs.count;
    const archive = await sc.admin.session.archiveThread(sc.thread);
    console.log(
      `MODERATOR robin: space and thread; observer moderator ${nameOf(moderated.spaceModerator)}/${nameOf(moderated.threadModerator)}; admin archive refused ${archive.ok ? "-" : archive.reason}, signs +${sc.admin.signs.count - signsBefore}`,
    );
    check(moderated.spaceModerator === sc.robin.id.pubkey && moderated.threadModerator === sc.robin.id.pubkey && !archive.ok, "moderator moved");

    await sc.adminToRobin();
    const adminSeen = await sc.observe();
    const invite = await sc.admin.session.issueInvitation(sc.env.observer.pubkey, [sc.space, sc.thread]);
    const robinCan = sc.session("robin").read().abilities.replicas[sc.space]?.issue_invitation?.allowed === true;
    console.log(`ADMIN robin: observer admin ${nameOf(adminSeen.admin)}; admin invite refused ${invite.ok ? "-" : invite.reason}; robin can invite ${robinCan ? "yes" : "no"}`);
    check(adminSeen.admin === sc.robin.id.pubkey && !invite.ok && robinCan, "admin moved");
    console.log(
      "CLAIM: Core tier, one local relay on loopback; relay admission is unchanged, so the relay still lets sam's key connect, and its operator can read everything sent. Nothing here ran on a simulator or a device.",
    );
    console.log("PEOPLE_DEMO OK");
  } finally {
    await s?.stop().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.log(`PEOPLE_DEMO FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
