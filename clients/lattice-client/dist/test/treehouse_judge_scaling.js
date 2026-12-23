// Judging a Treehouse Thread grows about linearly in entries built, not quadratically.
//
// Counted: Set.prototype.add and Map.prototype.set calls during one `materialize`, which covers the
// ancestor closure sets and the per-command causal context. Not counted: the word ORs of the judge's
// bitset ancestry index (about n^2/64 on a chain) or CPU time. Not covered: beacons, transfers and
// other authority ops, whose checks still build ancestor sets.
import assert from "node:assert/strict";
import { materialize, treehouseThreadSchema } from "../src/index";
import { threadHistory } from "./support/treehouse_thread_history";
function entriesBuilt(ops) {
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
        const result = materialize(treehouseThreadSchema, ops);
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
for (const mixed of [false, true]) {
    const history = await chain(mixed);
    const counts = sizes.map((n) => {
        const { count, result } = entriesBuilt(history.ops(n));
        assert.equal(result.order.length, n);
        assert.equal(result.quarantine.length, mixed ? 1 : 0, "only the intruder's archive is refused");
        return count;
    });
    const name = mixed ? "mixed" : "posts";
    console.log(`${name}: entries built at n=${sizes.join("/")}: ${counts.join("/")}`);
    for (let i = 1; i < counts.length; i++) {
        const growth = counts[i] / counts[i - 1];
        assert.ok(growth < 2.5, `${name}: doubling to n=${sizes[i]} multiplied entries built by ${growth.toFixed(2)}`);
    }
}
console.log("treehouse_judge_scaling ok");
