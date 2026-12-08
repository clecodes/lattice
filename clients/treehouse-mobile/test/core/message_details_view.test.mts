import assert from "node:assert/strict";
import test from "node:test";
import type { MessageView, ThreadTimeline } from "../../src/session/projections/thread_timeline";

// Row 702: the Message details view model, the route's parameters, the per-replica lookup, the held-late store
// and the sheet's non-confirming Details branch. The screen file itself (src/app/thread/details.tsx) is not render-tested:
// the package has no render harness.

const base: MessageView = {
  id: "op-1",
  ref: { root: "op-1", latest: "op-1" },
  author: "AAAAbbbbCCCCddddEEEE",
  text: "hello",
  edited: false,
  removed: null,
  mine: false,
  delivery: null,
  standing: "honored",
  notCountedReason: null,
  firstSeenMs: 1_700_000_000_000,
  unread: false,
  arrivedLate: false,
};
const roster = [{ pubkey: base.author, petname: "Robin" }];
const name = (pubkey: string, petname: string | null) => petname ?? `key ${pubkey.slice(0, 4)}`;
const row = (d: { rows: { key: string; value: string }[] }, key: string) => d.rows.find((r) => r.key === key)?.value;
const tl = (messages: MessageView[], replica = "r1") =>
  ({ replica, messages, unreadCount: messages.filter((m) => m.unread).length }) as unknown as ThreadTimeline;

test("an honored post: author, key check, id, counted, not edited, and the default ordering sentence", async () => {
  const { messageDetailsView } = await import("../../src/ui/message_details_view");
  const { messageDetails } = await import("../../src/ui/strings");
  const d = messageDetailsView(base, roster, false, name);
  assert.equal(row(d, "author"), "Robin");
  assert.equal(row(d, "keyCheck"), "AAAAbbbbCC");
  assert.equal(row(d, "id"), "op-1");
  assert.equal(row(d, "standing"), messageDetails.counted);
  assert.equal(row(d, "edited"), messageDetails.no);
  assert.equal(row(d, "removed"), undefined);
  assert.equal(d.why, messageDetails.whyDefault);
  assert.deepEqual(d.rows.map((r) => r.key), ["author", "keyCheck", "id", "standing", "edited"], "exactly these rows, no time row");
  // No timestamp in any form: the output does not depend on the device-local first-seen time at all.
  for (const firstSeenMs of [null, 0, 1_234_567_890_123]) {
    assert.deepEqual(messageDetailsView({ ...base, firstSeenMs }, roster, false, name), d, `firstSeenMs ${firstSeenMs} changes nothing`);
  }
});

test("a late post (merged flag true) says it sorted above an already-marked post, never that it arrived after", async () => {
  const { messageDetailsView } = await import("../../src/ui/message_details_view");
  const { messageDetails } = await import("../../src/ui/strings");
  // The projection's own flag is false after the thread was marked read; the screen's merged flag is what counts.
  const d = messageDetailsView({ ...base, arrivedLate: false }, roster, true, name);
  assert.equal(d.why, messageDetails.whyArrivedLate);
  assert.notEqual(d.why, messageDetails.whyDefault);
  assert.notEqual(messageDetailsView({ ...base, arrivedLate: true }, roster, false, name).why, messageDetails.whyArrivedLate, "the caller's flag decides, not the projection's");
});

test("an edited post says so; a deleted and a moderator-removed post say by whom, by role only", async () => {
  const { messageDetailsView } = await import("../../src/ui/message_details_view");
  const { messageDetails } = await import("../../src/ui/strings");
  assert.equal(row(messageDetailsView({ ...base, edited: true }, roster, false, name), "edited"), messageDetails.yes);
  const byAuthor = messageDetailsView({ ...base, text: "", removed: "by_author" }, roster, false, name);
  assert.equal(row(byAuthor, "removed"), messageDetails.removedByAuthor);
  const byMod = messageDetailsView({ ...base, text: "", removed: "by_moderator" }, roster, false, name);
  assert.equal(row(byMod, "removed"), messageDetails.removedByModerator);
  assert.equal(row(byMod, "edited"), messageDetails.no);
});

test("a post edited and then deleted still says it was edited (the lineage, not the bubble's badge)", async () => {
  const { messageDetailsView } = await import("../../src/ui/message_details_view");
  const { messageDetails } = await import("../../src/ui/strings");
  const { openPhone } = await import("../support/command_session");
  const phone = await openPhone({ as: (g) => g.members[0]! });
  try {
    const thread = phone.group.thread.replica;
    const posted = await phone.session.postMessage(thread, "hello");
    assert.ok(posted.ok);
    const root = posted.value.id;
    const edited = await phone.session.editMessage(thread, { root, latest: root }, "hello again");
    assert.ok(edited.ok);
    const deleted = await phone.session.deleteMessage(thread, { root, latest: edited.value.id });
    assert.ok(deleted.ok);
    const timeline = phone.session.read().timelines[thread]!;
    // The thread screen holds captions under its route replica and Details looks them up by the timeline's own.
    assert.equal(timeline.replica, thread, "a timeline is keyed by its own replica");
    const m = timeline.messages.find((x) => x.id === root)!;
    assert.equal(m.removed, "by_author");
    const d = messageDetailsView(m, roster, false, name);
    assert.equal(row(d, "edited"), messageDetails.yes);
    assert.equal(row(d, "removed"), messageDetails.removedByAuthor);
  } finally {
    await phone.close();
  }
});

test("a refused post of mine shows the judge's reason in words, and an unknown author falls back to the key check", async () => {
  const { messageDetailsView } = await import("../../src/ui/message_details_view");
  const { messageDetails, refusalCopy } = await import("../../src/ui/strings");
  const refused: MessageView = { ...base, mine: true, standing: "not_counted", notCountedReason: "revoked_capability" };
  assert.equal(row(messageDetailsView(refused, roster, false, name), "standing"), messageDetails.notCountedWhy(refusalCopy.revoked_capability));
  const unknown = messageDetailsView({ ...base, standing: "not_counted", notCountedReason: null }, [], false, name);
  assert.equal(row(unknown, "author"), "key AAAA");
  assert.equal(row(unknown, "standing"), messageDetails.notCountedWhy(refusalCopy.quarantined));
});

test("the route reads its replica, id and late flag from its own parameters, and only that replica's timeline", async () => {
  const { detailsParams, readDetailsParams, messageIn } = await import("../../src/ui/message_details_view");
  assert.deepEqual(readDetailsParams(detailsParams("r1", "op-1", true)), { replica: "r1", id: "op-1", arrivedLate: true });
  assert.deepEqual(readDetailsParams(detailsParams("r1", "op-1", false)), { replica: "r1", id: "op-1", arrivedLate: false });
  assert.deepEqual(readDetailsParams({ replica: ["a", "b"] }), { replica: "", id: "", arrivedLate: false }, "a malformed parameter reads as absent");
  const timelines = { r1: tl([base]), r2: tl([{ ...base, id: "op-2" }]) };
  assert.equal(messageIn(timelines, "r1", "op-1")?.id, "op-1");
  assert.equal(messageIn(timelines, "r1", "op-2"), null, "never scans another thread");
  assert.equal(messageIn(timelines, "nope", "op-1"), null);
  for (const key of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
    assert.equal(messageIn(timelines, key, "op-1"), null, `an inherited key "${key}" is not a thread`);
    assert.equal(messageIn({}, key, "op-1"), null);
  }
});

test("Details keeps a held 'Arrived later' after the posts below it stop counting, as the bubble does", async () => {
  const { createHeldLate, messageDetailsFor } = await import("../../src/ui/message_details_view");
  const { createOpenMarks } = await import("../../src/ui/thread_view");
  const { messageDetails } = await import("../../src/ui/strings");
  const mine = { ...base, mine: true, author: "me" };
  // Bob had marked his posts B and C; Alice's A arrives unread and sorts above C, so the thread captions it.
  const before = tl([{ ...base, id: "a", unread: true, arrivedLate: true }, { ...mine, id: "b" }, { ...mine, id: "c" }]);
  // A concurrent revocation: B and C stop counting and follow the counted timeline; the projection drops A's flag.
  const after = tl([
    { ...base, id: "a" },
    { ...mine, id: "b", standing: "not_counted", notCountedReason: "revoked_capability" },
    { ...mine, id: "c", standing: "not_counted", notCountedReason: "revoked_capability" },
  ]);
  const marks = createOpenMarks();
  marks.take(before);
  const held = createHeldLate();
  const release = held.hold("r1", marks.take(after).arrivedLate);
  assert.equal(messageDetailsFor(after, "a", true, held, roster, name)?.why, messageDetails.whyArrivedLate);
  release();
  assert.equal(messageDetailsFor(after, "a", true, held, roster, name)?.why, messageDetails.whyDefault, "no open screen, no claim");
});

test("a route flag alone never claims a late arrival: two counted posts and an empty read marker give the default", async () => {
  const { createHeldLate, detailsRoute, messageDetailsFor, readDetailsParams, threadIn } = await import("../../src/ui/message_details_view");
  const { messageDetails } = await import("../../src/ui/strings");
  const held = createHeldLate();
  const route = readDetailsParams(detailsRoute("r1", "a", true).params);
  const open = (timelines: Record<string, ThreadTimeline>) =>
    messageDetailsFor(threadIn(timelines, route.replica), route.id, route.arrivedLate, held, roster, name);
  const fresh = { r1: tl([{ ...base, id: "a", unread: true }, { ...base, id: "b", unread: true }]) };
  assert.equal(open(fresh)?.why, messageDetails.whyDefault, "late=1 with nothing held and no projection flag");
  assert.equal(open({ r1: tl([{ ...base, id: "a" }]) })?.why, messageDetails.whyDefault);
  // The projection's own flag confirms it; so does another screen's hold on the same replica, but not on another.
  assert.equal(open({ r1: tl([{ ...base, id: "a", arrivedLate: true }, { ...base, id: "b" }]) })?.why, messageDetails.whyArrivedLate);
  const other = held.hold("r2", new Set(["a"]));
  assert.equal(open(fresh)?.why, messageDetails.whyDefault, "a hold on another thread does not count");
  const first = held.hold("r1", new Set(["a"]));
  const second = held.hold("r1", new Set<string>());
  second();
  assert.equal(open(fresh)?.why, messageDetails.whyArrivedLate, "a second screen's release leaves the first one's hold");
  first();
  other();
  assert.equal(open(fresh)?.why, messageDetails.whyDefault);
  // The flag must come from the route too: a held caption with late=0 gives the default.
  const again = held.hold("r1", new Set(["a"]));
  assert.equal(messageDetailsFor(fresh.r1, "a", false, held, roster, name)?.why, messageDetails.whyDefault);
  again();
  assert.equal(open({ r2: tl([{ ...base, id: "a" }]) }), null, "another thread's post is not found");
  assert.equal(messageDetailsFor(threadIn({}, "constructor"), "a", true, held, roster, name), null);
});

test("a refused post of mine says it is listed after the counted posts, not the shared rule alone", async () => {
  const { createHeldLate, messageDetailsFor } = await import("../../src/ui/message_details_view");
  const { messageDetails } = await import("../../src/ui/strings");
  const refused: MessageView = { ...base, id: "r", mine: true, standing: "not_counted", notCountedReason: "revoked_capability" };
  const held = createHeldLate();
  held.hold("r1", new Set(["r"]));
  const d = messageDetailsFor(tl([{ ...base, id: "a" }, { ...base, id: "b" }, refused]), "r", true, held, roster, name);
  assert.equal(d?.why, messageDetails.whyNotCounted);
  assert.notEqual(messageDetails.whyNotCounted, messageDetails.whyDefault);
});

test("the thread screen's Details target is the details route for that message, not another screen", async () => {
  const { detailsRoute, messageIn, readDetailsParams } = await import("../../src/ui/message_details_view");
  const target = detailsRoute("r1", "op-1", false);
  assert.equal(target.pathname, "/thread/details");
  const read = readDetailsParams(target.params);
  assert.deepEqual(read, { replica: "r1", id: "op-1", arrivedLate: false });
  assert.equal(messageIn({ r1: tl([base]) }, read.replica, read.id)?.id, "op-1");
});

test("picking Details calls its own callback and never enters a confirmation", async () => {
  const { pickKind, runPick, confirmationFor, sheetItemLabel } = await import("../../src/ui/message_sheet");
  const { actions } = await import("../../src/ui/strings");
  const calls: string[] = [];
  const handlers = {
    onCopy: (m: MessageView) => calls.push(`copy:${m.id}`),
    onEdit: (m: MessageView) => calls.push(`edit:${m.id}`),
    onDetails: (m: MessageView) => calls.push(`details:${m.id}`),
    onClose: () => calls.push("close"),
  };
  assert.equal(runPick("details", base, handlers), null, "Details enters no confirmation");
  assert.deepEqual(calls, ["details:op-1", "close"]);
  calls.length = 0;
  assert.equal(runPick("copy", base, handlers), null);
  assert.equal(runPick("edit", base, handlers), null);
  assert.deepEqual(calls, ["copy:op-1", "close", "edit:op-1", "close"]);
  calls.length = 0;
  assert.equal(runPick("delete", base, handlers), "delete");
  assert.equal(runPick("remove", base, handlers), "remove");
  assert.deepEqual(calls, [], "the irreversible items only ask to confirm");
  assert.equal(pickKind("details"), "details");
  assert.equal(pickKind("copy"), "copy");
  assert.equal(pickKind("edit"), "edit");
  assert.equal(pickKind("delete"), "confirm");
  assert.equal(pickKind("remove"), "confirm");
  assert.equal(confirmationFor("details"), null);
  assert.equal(sheetItemLabel.details, actions.details);
});
