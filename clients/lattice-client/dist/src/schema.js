// The client-side mirror of the Elixir Replica DSL's field declarations.
// A field is either a CRDT register (lww / or_set / causal_list), optionally
// gated by an authority role, or an authority register tracking a role holder.
import { effectViews } from "./op";
export function isAuthorityField(spec) {
    return spec.authority !== undefined;
}
/** The authority role gating writes to `field`, or null if the field is ungated. */
export function gatedBy(schema, field) {
    const spec = schema.fields[field];
    if (!spec || isAuthorityField(spec))
        return null;
    return spec.gatedBy ?? null;
}
/** The role name a field tracks the holder of, if it is an authority field. */
export function authorityRole(schema, field) {
    const spec = schema.fields[field];
    return spec && isAuthorityField(spec) ? spec.authority : null;
}
/** A role is one some field tracks the holder of, or is gated on; its name need not be a field. */
export function declaresRole(schema, role) {
    return Object.values(schema.fields).some((spec) => (isAuthorityField(spec) ? spec.authority : spec.gatedBy) === role);
}
function holderFields(schema, role) {
    return Object.keys(schema.fields).filter((field) => authorityRole(schema, field) === role);
}
/**
 * The views of an authority op, each under the role it writes. A write with no evidence comes from a
 * log an earlier reader saved, which may name the holder field instead; `savedField` keeps that name.
 */
export function authorityViews(schema, op) {
    return effectViews(op).map((view) => {
        if (view.authority !== undefined)
            return view;
        // A holder field is read first: its name may also be the name of a role.
        const role = authorityRole(schema, view.field);
        return role === null ? view : { ...view, field: role, savedField: view.field };
    });
}
/**
 * The effects of `op` that may reach a field of `schema`, as in Elixir. Only a command writes state.
 * An authority op writes a role holder and nothing else: one view for each field that tracks its
 * role, and none for a role no field tracks. Inbox and tombstone ops have none.
 */
export function fieldEffects(schema, op) {
    if (op.kind === "command")
        return effectViews(op).filter((view) => authorityRole(schema, view.field) === null);
    if (op.kind !== "authority")
        return [];
    return effectViews(op).filter((view) => view.mutation === "write").flatMap((view) => {
        // A saved write with no evidence changes the holder field it names, and nothing else.
        if (view.authority === undefined)
            return authorityRole(schema, view.field) === null ? [] : [view];
        return holderFields(schema, view.field).map((field) => ({ ...view, field }));
    });
}
/** Validate complete ordered effects before any capability or reduction work. */
export function validCommandEffects(schema, op) {
    if (op.kind !== "command" || op.effects === undefined)
        return true;
    if (!Array.isArray(op.effects))
        return false;
    return op.effects.every((effect) => {
        if (effect === null || typeof effect !== "object")
            return false;
        if (typeof effect.field !== "string" || !Object.hasOwn(schema.fields, effect.field))
            return false;
        const spec = schema.fields[effect.field];
        if (spec === undefined || isAuthorityField(spec))
            return false;
        if (spec.merge === "lww")
            return effect.mutation === "write";
        if (spec.merge === "or_set")
            return effect.mutation === "add" || effect.mutation === "remove";
        if (spec.merge !== "causal_list")
            return false;
        if (["append", "insert"].includes(effect.mutation))
            return true;
        if (effect.mutation === "delete")
            return typeof effect.value === "string";
        if (effect.mutation !== "edit" || effect.value === null || typeof effect.value !== "object")
            return false;
        const value = effect.value;
        return typeof value.target === "string" && Object.hasOwn(value, "value") && Object.keys(value).length === 2;
    });
}
