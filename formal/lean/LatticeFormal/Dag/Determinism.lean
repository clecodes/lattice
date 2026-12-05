/-
The canonical order of `Dag/Topo.lean` depends only on the set of operations,
and never puts an operation before one of its own dependencies.
-/
import LatticeFormal.Dag.Topo
import LatticeFormal.Reduce.Determinism

namespace Lattice.Dag

open Lattice.Reduce (Str LinOrd isort strOrd isort_eq_of_perm)

variable {α : Type} (id : α → Str) (deps : α → List Str)

def Distinct (ops : List α) : Prop := (ops.map id).Nodup

theorem distinct_filter {l : List α} (p : α → Bool) (nd : Distinct id l) :
    Distinct id (l.filter p) :=
  List.Nodup.sublist (List.Sublist.map _ List.filter_sublist) nd

theorem find_some {ops : List α} (nd : Distinct id ops) (i : Str) (op : α) :
    ops.find? (fun o => id o == i) = some op ↔ op ∈ ops ∧ id op = i := by
  induction ops with
  | nil => simp
  | cons x xs ih =>
    have ndx : Distinct id xs := (List.nodup_cons.mp nd).2
    have hx : id x ∉ xs.map id := (List.nodup_cons.mp nd).1
    by_cases h : id x = i
    · simp only [List.find?_cons, h, beq_self_eq_true, Option.some.injEq, List.mem_cons]
      constructor
      · intro e; exact ⟨Or.inl e.symm, e ▸ h⟩
      · rintro ⟨hm | hm, hid⟩
        · exact hm.symm
        · exact absurd (List.mem_map.mpr ⟨op, hm, hid.trans h.symm⟩) hx
    · have hb : (id x == i) = false := by simpa using h
      simp only [List.find?_cons, hb, List.mem_cons]
      rw [ih ndx]
      constructor
      · rintro ⟨hm, hid⟩; exact ⟨Or.inr hm, hid⟩
      · rintro ⟨hm | hm, hid⟩
        · exact absurd (hm ▸ hid) h
        · exact ⟨hm, hid⟩

theorem find_perm {l l' : List α} (hp : l.Perm l') (nd : Distinct id l) (i : Str) :
    l.find? (fun o => id o == i) = l'.find? (fun o => id o == i) := by
  have nd' : Distinct id l' := (hp.map _).nodup_iff.mp nd
  apply Option.ext
  intro op
  rw [find_some id nd, find_some id nd', hp.mem_iff]

theorem ready_perm {l l' : List α} (hp : l.Perm l') : ready id deps l = ready id deps l' := by
  funext op
  simp only [ready]
  congr 1
  funext d
  rw [hp.any_eq]

theorem nextId_perm {l l' : List α} (hp : l.Perm l') : nextId id deps l = nextId id deps l' := by
  simp only [nextId]
  rw [ready_perm id deps hp, isort_eq_of_perm strOrd ((hp.filter _).map id)]

theorem topoGo_perm : ∀ (fuel : Nat) {l l' : List α}, l.Perm l' → Distinct id l →
    topoGo id deps fuel l = topoGo id deps fuel l'
  | 0, _, _, _, _ => rfl
  | fuel + 1, l, l', hp, nd => by
    simp only [topoGo]
    rw [nextId_perm id deps hp]
    cases nextId id deps l' with
    | none => rfl
    | some i =>
      simp only
      rw [find_perm id hp nd i]
      cases l'.find? (fun o => id o == i) with
      | none => rfl
      | some op =>
        simp only
        rw [topoGo_perm fuel (hp.filter _) (distinct_filter id _ nd)]

/-- **The canonical order depends only on the set of operations**, not on the
order they are listed in. -/
theorem topo_perm {l l' : List α} (hp : l.Perm l') (nd : Distinct id l) :
    topo id deps l = topo id deps l' := by
  simp only [topo]
  rw [hp.length_eq]
  exact topoGo_perm id deps _ hp nd

/-! ### The order respects dependencies -/

theorem nextId_ready {rem : List α} {i : Str} (h : nextId id deps rem = some i) :
    ∃ op, op ∈ rem ∧ id op = i ∧ ready id deps rem op = true := by
  simp only [nextId] at h
  have hm : i ∈ isort strOrd ((rem.filter (ready id deps rem)).map id) :=
    List.mem_of_mem_head? (by rw [h]; rfl)
  have hm' : i ∈ (rem.filter (ready id deps rem)).map id :=
    (Lattice.Reduce.isort_perm strOrd _).mem_iff.mp hm
  obtain ⟨op, hop, hid⟩ := List.mem_map.mp hm'
  obtain ⟨hmem, hr⟩ := List.mem_filter.mp hop
  exact ⟨op, hmem, hid, hr⟩

/-- Everything `topoGo` emits comes from the waiting list. -/
theorem topoGo_subset : ∀ (fuel : Nat) (rem : List α) (x : α),
    x ∈ topoGo id deps fuel rem → x ∈ rem
  | 0, _, _, h => by simp [topoGo] at h
  | fuel + 1, rem, x, h => by
    simp only [topoGo] at h
    cases hn : nextId id deps rem with
    | none => simp [hn] at h
    | some i =>
      simp only [hn] at h
      cases hf : rem.find? (fun o => id o == i) with
      | none => simp [hf] at h
      | some op =>
        simp only [hf, List.mem_cons] at h
        rcases h with h | h
        · exact h ▸ List.mem_of_find?_eq_some hf
        · exact (List.mem_filter.mp (topoGo_subset fuel _ x h)).1

/-- **Dependencies come first.** If `a` is emitted somewhere after `b`, then
`b` does not depend on `a`. So an operation never precedes one of its own
dependencies that is in the set. -/
theorem topoGo_deps_first : ∀ (fuel : Nat) (rem : List α), Distinct id rem →
    ∀ (pre suf : List α) (b : α),
    topoGo id deps fuel rem = pre ++ b :: suf → ∀ a ∈ suf, id a ∉ deps b
  | 0, _, _, pre, suf, b, h => by
    simp only [topoGo] at h
    exact absurd h (by cases pre <;> simp)
  | fuel + 1, rem, nd, pre, suf, b, h => by
    intro a ha hdep
    simp only [topoGo] at h
    cases hn : nextId id deps rem with
    | none => rw [hn] at h; exact absurd h (by cases pre <;> simp)
    | some i =>
      simp only [hn] at h
      cases hf : rem.find? (fun o => id o == i) with
      | none => rw [hf] at h; exact absurd h (by cases pre <;> simp)
      | some op =>
        simp only [hf] at h
        cases pre with
        | nil =>
          simp only [List.nil_append, List.cons.injEq] at h
          obtain ⟨hb, hsuf⟩ := h
          obtain ⟨op', hop', hid', hr⟩ := nextId_ready id deps hn
          have hsame : op' = op := by
            have := (find_some id nd i op').mpr ⟨hop', hid'⟩
            rw [hf] at this
            exact (Option.some.inj this).symm
          have hrb : ready id deps rem b = true := by rw [← hb, ← hsame]; exact hr
          have hmema : a ∈ rem :=
            (List.mem_filter.mp (topoGo_subset id deps fuel _ a (hsuf ▸ ha))).1
          simp only [ready, List.all_eq_true, Bool.not_eq_true', List.any_eq_false] at hrb
          have := hrb (id a) hdep a hmema
          simp at this
        | cons p pre' =>
          simp only [List.cons_append, List.cons.injEq] at h
          exact topoGo_deps_first fuel _ (distinct_filter id _ nd) pre' suf b h.2 a ha hdep

theorem topo_deps_first {ops : List α} (nd : Distinct id ops) (pre suf : List α) (b : α)
    (h : topo id deps ops = pre ++ b :: suf) : ∀ a ∈ suf, id a ∉ deps b :=
  topoGo_deps_first id deps _ ops nd pre suf b h

end Lattice.Dag
