// `materialize`'s Thread and Space shortcuts (ancestry bitsets, narrowed command context) decide what the
// exported `isQuarantined` decides over its own `ancestors` Sets and the full causal past.
import assert from "node:assert/strict";
import { analyzeAuthority, ancestors, authoritySecurity, canonicalOrder, DagCycleError, index, isQuarantined, materialize, treehouseSpaceSchema, treehouseThreadSchema, } from "../src/index";
import { indexAncestors, pastOf } from "../src/reach";
import { spaceHistory, threadHistory } from "./support/treehouse_thread_history";
let seed = 7;
const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
};
function outcome(run) {
    try {
        return { ok: run() };
    }
    catch (error) {
        assert.ok(error instanceof Error);
        return { threw: error.constructor.name, ...(error instanceof DagCycleError ? { at: error.id } : {}) };
    }
}
/** `materialize`'s judging walk over plain caches: no index, no context candidates. */
function reference(ops, included = new Set(ops.map((op) => op.id)), schema = treehouseThreadSchema) {
    const byId = index(ops);
    const order = canonicalOrder(ops.filter((op) => included.has(op.id)), byId);
    const malformed = ops.filter((op) => included.has(op.id) && op.structuralError !== undefined).map((op) => op.id);
    const authorityIncluded = new Set([...included].filter((id) => !malformed.includes(id)));
    const cache = new Map();
    const authority = analyzeAuthority(schema, ops, authorityIncluded, order.filter((id) => authorityIncluded.has(id)), byId, undefined, cache);
    const reasons = new Map(authority.quarantineReasons);
    for (const id of malformed)
        reasons.set(id, "malformed_term");
    const refused = new Set([...authority.quarantinedWrites, ...malformed]);
    const quarantine = [];
    for (const id of order) {
        if (!refused.has(id)) {
            const verdict = isQuarantined(byId.get(id), schema, byId, authority, cache, { included: authorityIncluded, reasonsSoFar: reasons });
            if (!verdict.quarantined)
                continue;
            refused.add(id);
            if (verdict.reason !== undefined)
                reasons.set(id, verdict.reason);
        }
        quarantine.push(id);
    }
    return { order, quarantine, reasons: [...reasons] };
}
function judged(ops, included, schema = treehouseThreadSchema) {
    const { order, quarantine, quarantineReasons } = materialize(schema, ops, included);
    return { order, quarantine, reasons: [...quarantineReasons] };
}
const tally = new Map();
function compare(label, ops, included, schema) {
    const want = outcome(() => reference(ops, included, schema));
    assert.deepEqual(outcome(() => judged(ops, included, schema)), want, label);
    const reasons = "ok" in want ? want.ok.reasons.map(([, reason]) => reason) : [want.threw];
    for (const reason of reasons)
        tally.set(reason, (tally.get(reason) ?? 0) + 1);
}
// Random signed histories: archives by the moderator and an intruder, concurrent with and before
// posts; edits of earlier edits and of other posts; tombstones of posts and of edits; a revoke, epoch
// beacons past the member's lease and a moderator hand-over; partial and dangling included sets.
for (let round = 0; round < 60; round++) {
    const history = await threadHistory();
    const { frames } = history;
    await history.admit(2);
    const posts = [];
    const edits = [];
    const tips = () => {
        const picked = new Set();
        for (let k = 1 + rnd(2); k > 0; k--)
            picked.add(frames[Math.max(0, frames.length - 1 - rnd(5))].id);
        return [...picked].sort();
    };
    for (let i = 8 + rnd(30); i > 0; i--) {
        const who = rnd(8);
        const by = who === 0 ? "intruder" : who <= 2 ? "member" : "founder";
        const roll = rnd(16);
        const post = posts[rnd(posts.length || 1)];
        if (rnd(12) === 0) {
            const authority = rnd(4);
            if (authority === 0)
                await history.revoke(tips());
            else if (authority === 1)
                await history.transfer(tips());
            else
                await history.beacon(1 + rnd(4), tips());
            continue;
        }
        if (roll === 0)
            await history.add({ command: "archive_thread" }, tips(), by);
        else if (roll <= 3 && post !== undefined) {
            const prior = edits.filter((edit) => edit.post === post);
            const targetId = rnd(8) === 0 ? posts[rnd(posts.length)] : prior.length && rnd(2) ? prior[rnd(prior.length)].edit : post;
            edits.push({ post, edit: await history.add({ command: "author_edit", postId: post, targetId, text: "e" }, tips(), by) });
        }
        else if (roll <= 5 && post !== undefined) {
            const command = rnd(2) ? "author_tombstone" : "moderator_tombstone";
            const prior = edits.filter((edit) => edit.post === post);
            const targetId = prior.length && rnd(2) ? prior[rnd(prior.length)].edit : post;
            await history.add({ command, postId: post, targetId }, tips(), by);
        }
        else
            posts.push(await history.add({ command: "post", text: `p ${i}` }, tips(), by));
    }
    const ops = history.ops();
    const closed = new Set();
    for (const op of frames)
        if (rnd(6) !== 0 && op.deps.every((dep) => closed.has(dep)))
            closed.add(op.id);
    compare(`round ${round}`, ops);
    compare(`round ${round}: closed subset`, ops, closed);
    compare(`round ${round}: any subset`, ops, new Set(ops.filter(() => rnd(8) !== 0).map((op) => op.id)));
    const archive = ops.find((op) => op.command === "archive_thread");
    if (archive !== undefined) {
        compare(`round ${round}: malformed archive`, ops.map((op) => op === archive ? { ...op, structuralError: "malformed_term" } : op));
    }
    // An included id with no op, named as a dependency: the full-context path and its TypeError.
    const victim = ops.filter((op) => op.kind === "command" && op.command !== "create_thread").at(rnd(3) - 3);
    if (victim !== undefined) {
        const dangling = ops.map((op) => op === victim ? { ...op, deps: [...op.deps, "absent-op"] } : op);
        compare(`round ${round}: dangling`, dangling, new Set([...ops.map((op) => op.id), "absent-op"]));
        compare(`round ${round}: absent dependency`, dangling);
    }
}
// A tombstone that names the last of a chain of edits is judged on the whole chain.
for (const [first, refusal] of [["founder", undefined], ["intruder", "application_target_quarantined"]]) {
    for (const command of ["author_tombstone", "moderator_tombstone"]) {
        const history = await threadHistory();
        const post = await history.add({ command: "post", text: "p" }, [history.frames[0].id]);
        const one = await history.add({ command: "author_edit", postId: post, targetId: post, text: "a" }, [post], first);
        const two = await history.add({ command: "author_edit", postId: post, targetId: one, text: "b" }, [one]);
        const three = await history.add({ command: "author_edit", postId: post, targetId: two, text: "c" }, [two]);
        const tombstone = await history.add({ command, postId: post, targetId: three }, [three]);
        const ops = history.ops();
        assert.equal(new Map(judged(ops).reasons).get(tombstone), refusal, `${command} after an edit by ${first}`);
        compare(`${command} after an edit by ${first}`, ops);
    }
}
// Heartbeats, succession claims and hand-backs on forked histories: the role checks `materialize`
// answers from its index, against the Sets.
const roles = new Map();
for (let round = 0; round < 40; round++) {
    const history = await threadHistory(5);
    const { frames } = history;
    await history.admit();
    const tips = () => [...new Set([rnd(4), rnd(4)].map((back) => frames[Math.max(1, frames.length - 1 - back)].id))].sort();
    let claimed = false;
    for (let i = 0; i < 25; i++) {
        const roll = rnd(10);
        if (roll < 2)
            await history.heartbeat(rnd(8), tips(), rnd(4) === 0 ? "member" : "founder");
        else if (roll === 2) {
            await history.succeed(rnd(16), tips());
            claimed = true;
        }
        else if (roll === 3 && claimed)
            await history.handBack(tips());
        else if (roll === 4)
            await history.transfer(tips());
        else
            await history.add({ command: "archive_thread" }, tips(), rnd(2) ? "member" : "founder");
    }
    // Each op once: an op given twice keeps the Sets, and this would compare them with themselves.
    const ops = [...index(history.ops()).values()];
    const subset = new Set(ops.filter(() => rnd(10) !== 0).map((op) => op.id));
    compare(`role ${round}`, ops);
    compare(`role ${round}: any subset`, ops, subset);
    const byId = index(ops);
    assert.deepEqual(authoritySecurity(treehouseThreadSchema, ops), analyzeAuthority(treehouseThreadSchema, ops, new Set(byId.keys()), canonicalOrder(ops, byId), byId).security, `role ${round}: security`);
    const reasons = new Map(judged(ops).reasons);
    for (const op of ops) {
        const type = op.authority?.type;
        if (type !== "succeed" && type !== "transfer")
            continue;
        const key = `${type} ${reasons.get(op.id) ?? "honored"}`;
        roles.set(key, (roles.get(key) ?? 0) + 1);
    }
}
for (const key of ["succeed honored", "succeed premature_succession", "succeed double_transfer",
    "transfer honored", "transfer invalid_transfer", "transfer transfer_not_holder", "transfer double_transfer"]) {
    assert.ok((roles.get(key) ?? 0) > 0, `no role history produced ${key}`);
}
// Long lineages of edits, each naming any recent edit whether its author had seen it or not, with
// refused edits, foreign posts and missing or malformed ops at any depth.
const met = new Map();
for (let round = 0; round < 40; round++) {
    const history = await threadHistory();
    const { frames } = history;
    if (round % 2 === 0)
        await history.admit();
    else
        await history.admit(2);
    const one = await history.add({ command: "post", text: "one" }, [frames.at(-1).id]);
    const two = await history.add({ command: "post", text: "two" }, [one], "member");
    const edits = [];
    for (let i = 0; i < 40; i++) {
        const recent = frames.slice(-4).map((frame) => frame.id);
        const deps = [...new Set([recent[rnd(recent.length)], recent[rnd(recent.length)]])].sort();
        if (rnd(25) === 0) {
            await history.beacon(3, deps);
            continue;
        }
        const postId = rnd(8) === 0 ? two : one;
        const targetId = edits.length === 0 || rnd(12) === 0 ? postId : edits.at(-1 - rnd(Math.min(3, edits.length)));
        const who = rnd(10);
        const by = who === 0 ? "intruder" : who === 1 ? "member" : "founder";
        if (rnd(20) === 0)
            await history.add({ command: "author_tombstone", postId, targetId }, deps, by);
        else
            edits.push(await history.add({ command: "author_edit", postId, targetId, text: "e" }, deps, by));
    }
    const ops = history.ops();
    compare(`lineage ${round}`, ops);
    compare(`lineage ${round}: any subset`, ops, new Set(ops.filter(() => rnd(15) !== 0).map((op) => op.id)));
    const broken = edits[rnd(edits.length)];
    compare(`lineage ${round}: malformed edit`, ops.map((op) => op.id === broken ? { ...op, structuralError: "malformed_term" } : op));
    compare(`lineage ${round}: missing edit`, ops.filter((op) => op.id !== broken));
    const reasons = new Map(judged(ops).reasons);
    for (const op of ops) {
        if (op.command !== "author_edit" && op.command !== "author_tombstone")
            continue;
        const target = op.commandArgs[1];
        if (edits.includes(target))
            met.set(reasons.get(target) ?? "honored", (met.get(reasons.get(target) ?? "honored") ?? 0) + 1);
    }
}
for (const reason of ["honored", "application_target_not_visible", "application_target_quarantined",
    "application_wrong_author", "capability_wrong_audience", "lease_expired"]) {
    assert.ok((met.get(reason) ?? 0) > 0, `no lineage led through an edit refused as ${reason}`);
}
// Random Space histories: Threads created twice, by the member and by an intruder; invitations with
// the full or a stale Thread scope; revoked, refused and unseen invitations; removals.
const spaces = new Map();
for (let round = 0; round < 60; round++) {
    const history = await spaceHistory();
    const { frames, recipient } = history;
    await history.admit(round % 2 === 0 ? 2 : undefined);
    const threads = [];
    const invitations = [];
    for (let i = 0; i < 25; i++) {
        const deps = [...new Set([rnd(3), rnd(3)].map((back) => frames[Math.max(1, frames.length - 1 - back)].id))].sort();
        const who = rnd(12);
        const by = who === 0 ? "intruder" : who === 1 ? "member" : "founder";
        const roll = rnd(12);
        const invitationId = invitations[Math.max(0, invitations.length - 1 - rnd(3))];
        if (roll < 2) {
            const threadReplica = `thread:${rnd(3)}`;
            if (by === "founder" && !threads.includes(threadReplica))
                threads.push(threadReplica);
            await history.add({ command: "create_thread", title: "t", threadReplica }, deps, by);
        }
        else if (roll < 6 || invitationId === undefined) {
            invitations.push(await history.add({ command: "issue_invitation", recipient,
                threads: rnd(6) === 0 ? ["thread:0"] : [...threads].sort() }, deps, by));
        }
        else if (roll < 10) {
            await history.add({ command: "admit_member", invitationId, recipient, level: "member",
                acceptance: await history.accept(rnd(8) === 0 ? invitations[0] : invitationId) }, deps, by);
        }
        else if (roll === 10)
            await history.add({ command: "revoke_invitation", invitationId }, deps, by);
        else if (rnd(2))
            await history.add({ command: "remove_member", recipient }, deps, by);
        else
            await history.beacon(3, deps);
    }
    const ops = history.ops();
    compare(`space ${round}`, ops, undefined, treehouseSpaceSchema);
    compare(`space ${round}: any subset`, ops, new Set(ops.filter(() => rnd(12) !== 0).map((op) => op.id)), treehouseSpaceSchema);
    const reasons = new Map(judged(ops, undefined, treehouseSpaceSchema).reasons);
    for (const op of ops) {
        const key = `${op.command} ${reasons.get(op.id) ?? "honored"}`;
        spaces.set(key, (spaces.get(key) ?? 0) + 1);
    }
    // Hand-built: a Thread reference or invitation argument the rule cannot use.
    const odd = ops.find((op) => op.command === "create_thread" || op.command === "admit_member");
    for (const commandArgs of [undefined, [5]]) {
        if (odd !== undefined)
            compare(`space ${round}: odd arguments`, ops.map((op) => op === odd ? { ...op, commandArgs } : op), undefined, treehouseSpaceSchema);
    }
}
for (const key of ["issue_invitation honored", "issue_invitation application_invalid_invitation", "admit_member honored",
    "admit_member application_invalid_invitation", "admit_member application_target_not_visible",
    "admit_member application_target_quarantined", "revoke_invitation honored", "revoke_invitation application_target_quarantined",
    "create_thread honored", "remove_member honored"]) {
    assert.ok((spaces.get(key) ?? 0) > 0, `no Space history produced ${key}`);
}
// The first op given twice can put an edit before the refused edit it targets.
{
    let early = 0;
    for (let k = 0; early === 0 && k < 100; k++) {
        const history = await threadHistory();
        const root = history.frames[0].id;
        await history.admit();
        const post = await history.add({ command: "post", text: `p${k}` }, [history.frames.at(-1).id]);
        const foreign = await history.add({ command: "author_edit", postId: post, targetId: post, text: "b" }, [post], "member");
        const next = await history.add({ command: "author_edit", postId: post, targetId: foreign, text: "c" }, [root, post, foreign].sort());
        const last = await history.add({ command: "author_edit", postId: post, targetId: next, text: "d" }, [next]);
        const ops = history.ops();
        const twice = ops.flatMap((op) => op.id === root ? [op, op] : [op]);
        const { order, reasons } = judged(twice);
        compare(`genesis given twice ${k}`, twice);
        if (order.indexOf(next) < order.indexOf(foreign) && order.indexOf(foreign) < order.indexOf(last)) {
            early++;
            assert.equal(new Map(reasons).get(last), "application_target_quarantined");
        }
    }
    assert.ok(early > 0, "no history judged an edit before its target");
}
// Hand-built arguments: an edit that names no post and targets a refused edit without arguments,
// outside its causal past. The rule stops at what it cannot see, so this must not throw.
{
    const history = await threadHistory();
    const root = history.frames[0].id;
    const post = await history.add({ command: "post", text: "p" }, [root]);
    const unseen = await history.add({ command: "author_edit", postId: post, targetId: post, text: "a" }, [post], "intruder");
    const edit = await history.add({ command: "author_edit", postId: post, targetId: post, text: "b" }, [post]);
    const ops = history.ops().map((op) => op.id === unseen ? { ...op, commandArgs: undefined }
        : op.id === edit ? { ...op, commandArgs: [undefined, unseen] } : op);
    assert.ok("ok" in outcome(() => reference(ops)), "the full-context path judges it");
    compare("unseen edit without arguments", ops);
    for (const commandArgs of [undefined, { 0: post, 1: post }]) {
        compare("edit arguments that are not an array", ops.map((op) => op.id === edit ? { ...op, commandArgs } : op));
    }
}
for (const reason of ["application_archived_thread", "application_already_tombstoned", "application_wrong_target",
    "application_wrong_author", "application_target_not_visible", "application_target_quarantined", "malformed_term",
    "revoked_capability", "lease_expired", "stale_holder", "capability_not_visible", "TypeError"]) {
    assert.ok((tally.get(reason) ?? 0) > 0, `no history produced ${reason}`);
}
// The index answers as the Set does, over missing and repeated dependencies, cycles and
// dependencies that are not arrays, sharing its cache with `ancestors` calls.
let cycles = 0;
let typeErrors = 0;
let members = 0;
for (let round = 0; round < 400; round++) {
    const n = 3 + rnd(70);
    const id = (i) => `n${i}`;
    const ops = Array.from({ length: n }, (_, i) => {
        const deps = [];
        for (let k = rnd(4); k > 0; k--) {
            deps.push(rnd(12) === 0 ? `missing${rnd(3)}` : round % 5 === 0 && rnd(15) === 0 ? id(rnd(n)) : i === 0 ? "missing0" : id(i - 1 - rnd(Math.min(i, 5))));
        }
        const odd = round % 7 === 0 && rnd(20) === 0;
        return { id: id(i), deps: odd ? (rnd(2) ? new Set(deps) : 5) : deps };
    });
    const byId = index(ops);
    const shared = new Map();
    indexAncestors(shared, byId);
    const names = [...byId.keys(), "missing0", "missing1", "missing2", "never"];
    for (let step = 0; step < 25; step++) {
        const from = names[rnd(names.length)];
        if (rnd(5) === 0)
            outcome(() => ancestors(from, byId, shared));
        const want = outcome(() => ancestors(from, byId));
        const got = outcome(() => pastOf(from, byId, shared));
        if ("threw" in want) {
            assert.deepEqual(got, want, `round ${round}: ${from}`);
            if (want.threw === "DagCycleError")
                cycles++;
            else
                typeErrors++;
            continue;
        }
        assert.ok("ok" in got, `round ${round}: ${from} threw`);
        for (const name of names) {
            assert.equal(got.ok(name), want.ok.has(name), `round ${round}: ${name} before ${from}`);
            if (want.ok.has(name))
                members++;
        }
    }
}
// An index answers only for the ops it was built over.
{
    const over = (deps) => index([{ id: "a", deps }, { id: "b", deps: [] }, { id: "c", deps: [] }]);
    const cache = new Map();
    indexAncestors(cache, over(["b"]));
    const past = pastOf("a", over(["c"]), cache);
    assert.deepEqual([past("b"), past("c")], [false, true]);
}
assert.ok(cycles > 0 && typeErrors > 0 && members > 0, "the random graphs cover cycles, bad deps and members");
console.log("treehouse_judge_parity ok", Object.fromEntries(tally));
