import assert from "node:assert/strict";
import test from "node:test";
import type { MessageView, ThreadTimeline } from "../../src/session/projections/thread_timeline";

// Row 702: the Message details view model, the route's parameters, the per-replica lookup and the sheet's
// non-confirming Details branch. The screen file itself (src/app/thread/details.tsx) is not render-tested:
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
  assert.ok(!d.rows.some((r) => r.value.includes(String(base.firstSeenMs))), "no timestamp is shown");
});

test("a late post (merged flag true) says it sorted above an already-shown post, never that it arrived after", async () => {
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
  const tl = (messages: MessageView[]) => ({ messages }) as unknown as ThreadTimeline;
  const timelines = { r1: tl([base]), r2: tl([{ ...base, id: "op-2" }]) };
  assert.equal(messageIn(timelines, "r1", "op-1")?.id, "op-1");
  assert.equal(messageIn(timelines, "r1", "op-2"), null, "never scans another thread");
  assert.equal(messageIn(timelines, "nope", "op-1"), null);
});

test("picking Details calls its own callback and never enters a confirmation", async () => {
  const { pickKind, confirmationFor, sheetItemLabel } = await import("../../src/ui/message_sheet");
  const { actions } = await import("../../src/ui/strings");
  assert.equal(pickKind("details"), "details");
  assert.equal(pickKind("copy"), "copy");
  assert.equal(pickKind("edit"), "edit");
  assert.equal(pickKind("delete"), "confirm");
  assert.equal(pickKind("remove"), "confirm");
  assert.equal(confirmationFor("details"), null);
  assert.equal(sheetItemLabel.details, actions.details);
});
