// Judging a Treehouse Thread or Space grows about linearly in entries built, not quadratically,
// also with a moderator transfer or an epoch beacon at the tip of a long Thread.
//
// Counted: Set.prototype.add and Map.prototype.set calls during one `materialize` (and, for the
// authority ops, one `authoritySecurity`), which covers the ancestor closure sets and the per-command
// causal context. Not counted: the word ORs of the judge's bitset ancestry and edit-lineage indexes
// (each about n^2/64 on a chain) or CPU time. Not covered: heartbeats and succession claims.
import assert from "node:assert/strict";
import { authoritySecurity, materialize, treehouseSpaceSchema, treehouseThreadSchema } from "../src/index";
import { spaceHistory, threadHistory } from "./support/treehouse_thread_history";
function entriesBuilt(run) {
    const add = Set.prototype.add;
    const set = Map.prototype.set;
    let count = 0;
    try {
        Set.prototype.add = function (value) {
            count++;
            return add.call(this, value);
        };
        Map.prototype.set = function (key, value) {
            count++;
            return set.call(this, key, value);
        };
        const result = run();
        return { count, result };
    }
    finally {
        Set.prototype.add = add;
        Map.prototype.set = set;
    }
}
const sizes = [200, 400, 800];
/** One chain; `mixed` adds edits, tombstones and a refused archive among the posts. */
async function chain(mixed) {
    const history = await threadHistory();
    const tip = () => history.frames.at(-1).id;
    const posts = [];
    let edited;
    while (history.frames.length < sizes.at(-1)) {
        const at = history.frames.length;
        if (mixed && at === 20)
            await history.add({ command: "archive_thread" }, [tip()], "intruder");
        else if (mixed && at % 10 === 0 && edited !== undefined && at % 20 === 0) {
            await history.add({ command: "author_edit", postId: edited.post, targetId: edited.edit, text: "again" }, [tip()]);
            edited = undefined;
        }
        else if (mixed && at % 10 === 0) {
            const post = posts.pop();
            edited = { post, edit: await history.add({ command: "author_edit", postId: post, targetId: post, text: "edit" }, [tip()]) };
        }
        else if (mixed && at % 17 === 0) {
            const post = posts.shift();
            const command = at % 2 === 0 ? "author_tombstone" : "moderator_tombstone";
            await history.add({ command, postId: post, targetId: post }, [tip()]);
        }
        else
            posts.push(await history.add({ command: "post", text: `p ${at}` }, [tip()]));
    }
    return history;
}
/** One post, then edits that each name the one before; the member may not edit that post. */
async function edits(by) {
    const history = await threadHistory();
    await history.admit();
    const postId = await history.add({ command: "post", text: "p" }, [history.frames.at(-1).id]);
    let targetId = postId;
    while (history.frames.length < sizes.at(-1)) {
        targetId = await history.add({ command: "author_edit", postId, targetId, text: "e" }, [targetId], by);
    }
    return history;
}
/** One Thread, then invitations that are each accepted. */
async function admissions() {
    const history = await spaceHistory();
    await history.admit();
    const { recipient } = history;
    let tip = await history.add({ command: "create_thread", title: "t", threadReplica: "thread:a" }, [history.frames.at(-1).id]);
    while (history.frames.length < sizes.at(-1)) {
        const invitationId = await history.add({ command: "issue_invitation", recipient, threads: ["thread:a"] }, [tip]);
        const acceptance = await history.accept(invitationId);
        tip = await history.add({ command: "admit_member", invitationId, recipient, level: "member", acceptance }, [invitationId]);
    }
    return history;
}
/** For each size, a chain of posts whose last op is one the moderator signs. */
async function tipped(last) {
    const bySize = new Map();
    for (const n of sizes) {
        const history = await threadHistory();
        await history.admit();
        const tip = () => history.frames.at(-1).id;
        while (history.frames.length < n - 1)
            await history.add({ command: "post", text: "p" }, [tip()]);
        if (last === "transfer")
            await history.transfer([tip()]);
        else
            await history.beacon(1, [tip()]);
        bySize.set(n, history.ops());
    }
    return { ops: (n) => bySize.get(n) };
}
const tips = [["transfer at the tip", await tipped("transfer")], ["beacon at the tip", await tipped("beacon")]];
const cases = [
    ["posts", await chain(false), () => 0, treehouseThreadSchema],
    // Only the intruder's archive is refused.
    ["mixed", await chain(true), () => 1, treehouseThreadSchema],
    ["edits", await edits("founder"), () => 0, treehouseThreadSchema],
    // All but the genesis, the grant and the post.
    ["refused edits", await edits("member"), (n) => n - 3, treehouseThreadSchema],
    ["admissions", await admissions(), () => 0, treehouseSpaceSchema],
    ...tips.map(([name, history]) => [name, history, () => 0, treehouseThreadSchema]),
];
function assertLinear(name, counts) {
    console.log(`${name}: entries built at n=${sizes.join("/")}: ${counts.join("/")}`);
    for (let i = 1; i < counts.length; i++) {
        const growth = counts[i] / counts[i - 1];
        assert.ok(growth < 2.5, `${name}: doubling to n=${sizes[i]} multiplied entries built by ${growth.toFixed(2)}`);
    }
}
for (const [name, history, refused, schema] of cases) {
    const counts = sizes.map((n) => {
        const ops = history.ops(n);
        const { count, result } = entriesBuilt(() => materialize(schema, ops));
        assert.equal(result.order.length, n);
        assert.equal(result.quarantine.length, refused(n), name);
        return count;
    });
    assertLinear(name, counts);
}
for (const [name, history] of tips) {
    assertLinear(`${name}, authoritySecurity`, sizes.map((n) => {
        const ops = history.ops(n);
        return entriesBuilt(() => authoritySecurity(treehouseThreadSchema, ops)).count;
    }));
}
console.log("treehouse_judge_scaling ok");
