import { pastCovers, withId } from "./reach";
/**
 * The target chain of an edit or tombstone: the post, the target, and each earlier edit of that post
 * the target leads back to, as far as `lookup` can see.
 */
export function threadTargets(post, target, lookup) {
    const targets = new Set([post]);
    let next = target;
    while (!targets.has(next)) {
        targets.add(next);
        const prior = lookup(next);
        if (prior?.kind !== "command" || prior.command !== "author_edit" || prior.commandArgs?.[0] !== post)
            break;
        next = prior.commandArgs[1];
    }
    return targets;
}
/**
 * For each command, the ids in its causal past that its policy needs; the caller keeps those that
 * are visible. An edit or tombstone names only its post and target, with `lineageVisible` telling
 * whether every earlier edit that target leads back to is visible too: an honored target was itself
 * judged on them, and a refused one refuses the command whatever they are. `undefined` (for the
 * whole set, or for one op) means the caller must use the full causal past: an included id has no
 * op, or the arguments cannot be walked here.
 *
 * Commands must be asked about in the judge's order, with `reasons` holding every earlier refusal,
 * and `cache` must carry an ancestry index by then.
 */
export function threadContextCandidates(included, byId, reasons, cache) {
    const archives = [];
    const tombstones = new Map();
    for (const id of included) {
        const op = byId.get(id);
        if (op === undefined)
            return undefined;
        if (op.kind !== "command")
            continue;
        if (op.command === "archive_thread")
            archives.push(id);
        else if (op.command === "author_tombstone" || op.command === "moderator_tombstone") {
            const post = op.commandArgs?.[0];
            const list = tombstones.get(post);
            if (list === undefined)
                tombstones.set(post, [id]);
            else
                list.push(id);
        }
    }
    // An edit of the post in `lineages` -> it and every id it leads back to, short of the post.
    const lineages = new Map();
    const nothing = { ids: new Uint32Array(0), included: true };
    const extend = (lineage, id) => ({ ids: withId(lineage.ids, id, cache), included: lineage.included && included.has(id) });
    const lineageOf = (post, target) => {
        const edits = new Set();
        let next = target;
        let lineage;
        while (lineage === undefined) {
            if (edits.has(next))
                return undefined;
            const prior = byId.get(next);
            if (next === post)
                lineage = nothing;
            else if (prior?.kind !== "command" || prior.command !== "author_edit" || prior.commandArgs?.[0] !== post)
                lineage = extend(nothing, next);
            else {
                lineage = lineages.get(next);
                if (lineage !== undefined)
                    break;
                edits.add(next);
                next = prior.commandArgs[1];
            }
        }
        for (const edit of [...edits].reverse())
            lineages.set(edit, lineage = extend(lineage, edit));
        return lineage;
    };
    return (op, visible) => {
        if (op.kind !== "command")
            return { ids: [] };
        const honored = (ids = []) => {
            const first = ids.find((id) => !reasons.has(id) && visible(id));
            return first === undefined ? [] : [first];
        };
        if (op.command === "post")
            return { ids: honored(archives) };
        if (op.command !== "author_edit" && op.command !== "author_tombstone" && op.command !== "moderator_tombstone")
            return { ids: [] };
        if (!Array.isArray(op.commandArgs))
            return undefined;
        const [post, target] = op.commandArgs;
        let lineage;
        try {
            lineage = lineageOf(post, target);
        }
        catch {
            // This walk reads past the causal past the rule stops at; let the rule decide whether to throw.
            return undefined;
        }
        if (lineage === undefined)
            return undefined;
        return {
            ids: [...honored(archives), ...honored(tombstones.get(post)), post, target],
            lineageVisible: lineage.included && pastCovers(op.id, lineage.ids, cache),
        };
    };
}
