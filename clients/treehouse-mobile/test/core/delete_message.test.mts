import assert from "node:assert/strict";
import { test } from "node:test";

// M1a.5 deleteMessage (author_tombstone). The reference is lattice-client's judge through the session's
// timeline and audit view; refusal reasons are 03's wording of the judge's pinned denials.

test("delete is irreversible: a later edit is refused already tombstoned", async () => {
  const { openPhone, heldFrame, decoded } = await import("../support/command_session");
  const phone = await openPhone({ as: (g) => g.members[0]! });
  try {
    const thread = phone.group.thread.replica;
    const posted = await phone.session.postMessage(thread, "regret");
    assert.ok(posted.ok);
    const root = posted.value.id;
    const edited = await phone.session.editMessage(thread, { root, latest: root }, "more regret");
    assert.ok(edited.ok);

    const deleted = await phone.session.deleteMessage(thread, { root, latest: root });
    assert.ok(deleted.ok, `delete refused: ${JSON.stringify(deleted)}`);
    // The tombstone targets the lineage's latest edit, read from the held frames, not the caller's ref.
    assert.deepEqual(decoded(heldFrame(phone, deleted.value.id)), { command: "author_tombstone", args: [root, edited.value.id] });
    const message = phone.session.read().timelines[thread]!.messages.find((m) => m.id === root)!;
    assert.equal(message.removed, "by_author");
    assert.equal(message.text, "");

    const before = phone.threadProfile();
    assert.deepEqual(await phone.session.editMessage(thread, { root, latest: edited.value.id }, "undo"), {
      ok: false,
      reason: "already tombstoned",
    });
    assert.deepEqual(await phone.session.deleteMessage(thread, { root, latest: root }), { ok: false, reason: "already tombstoned" });
    assert.deepEqual(phone.threadProfile(), before, "refusals wrote nothing");
  } finally {
    await phone.close();
  }
});

test("delete by a non-author is refused wrong author", async () => {
  const { openPhone } = await import("../support/command_session");
  const { buildGroup } = await import("../support/group_fixture");
  const group = await buildGroup({ members: 2 });
  const post = await group.members[0]!.post(group.thread.frames, "mine");
  const phone = await openPhone({ group, as: (g) => g.members[1]! });
  try {
    await phone.deliver(group.thread.replica, [post]);
    const before = phone.threadProfile();
    assert.deepEqual(await phone.session.deleteMessage(group.thread.replica, { root: post.id, latest: post.id }), {
      ok: false,
      reason: "wrong author",
    });
    assert.deepEqual(phone.threadProfile(), before);
  } finally {
    await phone.close();
  }
});

test("an edit and a delete of one message that overlap are judged in turn: the second is refused, not saved", async () => {
  // Fourth review (Codex): both commands read the held frames before either was saved, both passed the
  // pre-judge, and the loser was saved to the outbox although the judge quarantines it.
  const { openPhone } = await import("../support/command_session");
  for (const first of ["delete", "edit"] as const) {
    const phone = await openPhone({ as: (g) => g.members[0]! });
    try {
      const thread = phone.group.thread.replica;
      const posted = await phone.session.postMessage(thread, "regret");
      assert.ok(posted.ok);
      const ref = { root: posted.value.id, latest: posted.value.id };
      const edit = () => phone.session.editMessage(thread, ref, "more regret");
      const del = () => phone.session.deleteMessage(thread, ref);
      const [a, b] = await Promise.all(first === "delete" ? [del(), edit()] : [edit(), del()]);
      assert.ok(a.ok, `the first command was refused: ${JSON.stringify(a)}`);
      if (first === "delete") {
        assert.deepEqual(b, { ok: false, reason: "already tombstoned" });
      } else {
        // The delete ran second, read the saved edit and tombstones it: both count.
        assert.ok(b.ok, `the delete after the edit was refused: ${JSON.stringify(b)}`);
      }
      const view = phone.session.read();
      assert.equal(view.timelines[thread]!.messages.find((m) => m.id === ref.root)!.removed, "by_author");
      const saved = phone.threadProfile()!;
      const expected = first === "delete" ? [posted.value.id, a.value.id] : [posted.value.id, a.value.id, (b as { value: { id: string } }).value.id];
      assert.deepEqual(saved.outbox, expected, "only commands the judge counts are saved");
    } finally {
      await phone.close();
    }
  }
});
