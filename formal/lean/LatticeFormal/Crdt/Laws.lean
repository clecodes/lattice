/-
Merge laws for the three CRDTs in apps/lattice_core/lib/lattice/crdt.

This is a mathematical model, not the shipped data structures: Elixir maps are
modelled as functions and MapSets as predicates. It is not run by the oracle.
`Lattice.Reduce` builds state with `put`, `add`, `remove`, `insert`, `delete` and
`edit` and does not call `OrSet.merge` or `CausalList.merge`, so these laws say
that the join is well behaved, not that reduction is order-independent.
-/

namespace Lattice.Crdt

/-- A strict total order, with `total` stated against exact equality.

Erlang term order satisfies this only on a set of terms where two terms that
compare equal are identical. It does not on arbitrary `term()`: `1` and `1.0`
are distinct values and neither is less than the other. The laws below therefore
cover the shipped `Lww` and `CausalList` edit merges only when tags and values
are drawn from such a set (for example integers, binaries and atoms, and tuples
and lists of them, with no floats). For two writes with equal tags and the
values `1` and `1.0`, the shipped `Lww.merge` keeps its left input in both
orders, and the commutativity theorem here does not apply. -/
class StrictTotal (α : Type) where
  lt : α → α → Prop
  irrefl : ∀ a, ¬ lt a a
  trans : ∀ a b c, lt a b → lt b c → lt a c
  total : ∀ a b, lt a b ∨ a = b ∨ lt b a

open StrictTotal
open Classical

theorem asymm {α : Type} [StrictTotal α] {a b : α} (h : lt a b) : ¬ lt b a :=
  fun h' => irrefl a (trans a b a h h')

/-- The greater of two, keeping the left one on a tie. -/
noncomputable def mx {α : Type} [StrictTotal α] (a b : α) : α := if lt a b then b else a

theorem mx_idem {α : Type} [StrictTotal α] (a : α) : mx a a = a := by
  simp [mx, irrefl]

theorem mx_comm {α : Type} [StrictTotal α] (a b : α) : mx a b = mx b a := by
  unfold mx
  rcases total a b with h | h | h
  · simp [h, asymm h]
  · subst h; rfl
  · simp [h, asymm h]

theorem mx_assoc {α : Type} [StrictTotal α] (a b c : α) : mx (mx a b) c = mx a (mx b c) := by
  unfold mx
  by_cases hab : lt a b
  · by_cases hbc : lt b c
    · simp [hab, hbc, trans a b c hab hbc]
    · simp [hab, hbc]
  · by_cases hbc : lt b c
    · simp [hab, hbc]
    · have : ¬ lt a c := by
        intro hac
        rcases total a b with h | h | h
        · exact hab h
        · subst h; exact hbc hac
        · exact hbc (trans b a c h hac)
      simp [hab, hbc, this]

/-! ### Last-writer-wins register -/

structure Write (V T : Type) where
  value : V
  tag : T

/-- `none` is the never-written register (`present?: false`). -/
abbrev Lww (V T : Type) := Option (Write V T)

namespace Lww

variable {V T : Type} [StrictTotal V] [StrictTotal T]

/-- `Lattice.Crdt.Lww.merge/2`, clause for clause. -/
noncomputable def merge : Lww V T → Lww V T → Lww V T
  | none, b => b
  | some a, none => some a
  | some a, some b =>
    if lt b.tag a.tag then some a
    else if lt a.tag b.tag then some b
    else if lt a.value b.value then some b
    else some a

/-- The order the three-way `cond` implements: by tag, then by value. -/
instance : StrictTotal (Write V T) where
  lt a b := lt a.tag b.tag ∨ (a.tag = b.tag ∧ lt a.value b.value)
  irrefl a h := by
    rcases h with h | ⟨_, h⟩
    · exact irrefl _ h
    · exact irrefl _ h
  trans a b c h h' := by
    rcases h with h | ⟨e, h⟩ <;> rcases h' with h' | ⟨e', h'⟩
    · exact Or.inl (trans _ _ _ h h')
    · exact Or.inl (e' ▸ h)
    · exact Or.inl (e ▸ h')
    · exact Or.inr ⟨e.trans e', trans _ _ _ h h'⟩
  total a b := by
    rcases total a.tag b.tag with h | h | h
    · exact Or.inl (Or.inl h)
    · rcases total a.value b.value with h' | h' | h'
      · exact Or.inl (Or.inr ⟨h, h'⟩)
      · cases a; cases b; simp_all
      · exact Or.inr (Or.inr (Or.inr ⟨h.symm, h'⟩))
    · exact Or.inr (Or.inr (Or.inl h))

/-- The clause-for-clause merge is exactly "keep the greater write". -/
theorem merge_some (a b : Write V T) : merge (some a) (some b) = some (mx a b) := by
  simp only [merge, mx]
  rcases total a.tag b.tag with h | h | h
  · have h' : lt a b := Or.inl h
    simp [asymm h, h, h']
  · rcases total a.value b.value with v | v | v
    · have h' : lt a b := Or.inr ⟨h, v⟩
      simp [h, irrefl, v, h']
    · have e : a = b := by cases a; cases b; simp_all
      subst e; simp [irrefl]
    · have h' : ¬ lt a b := asymm (show lt b a from Or.inr ⟨h.symm, v⟩)
      simp [h, irrefl, asymm v, h']
  · have h' : ¬ lt a b := asymm (show lt b a from Or.inl h)
    simp [h, h']

theorem merge_none (a : Lww V T) : merge a none = a := by cases a <;> rfl

theorem merge_idem (a : Lww V T) : merge a a = a := by
  cases a with
  | none => rfl
  | some a => rw [merge_some, mx_idem]

theorem merge_comm (a b : Lww V T) : merge a b = merge b a := by
  cases a <;> cases b <;> try rfl
  rw [merge_some, merge_some, mx_comm]

theorem merge_assoc (a b c : Lww V T) : merge (merge a b) c = merge a (merge b c) := by
  cases a <;> cases b <;> cases c <;>
    simp [merge_some, merge_none, mx_assoc, show ∀ x : Lww V T, merge none x = x from fun _ => rfl]

end Lww

/-! ### Observed-remove set -/

structure OrSet (E T : Type) where
  adds : E → T → Prop
  removed : T → Prop

namespace OrSet

variable {E T : Type}

def merge (a b : OrSet E T) : OrSet E T :=
  ⟨fun e t => a.adds e t ∨ b.adds e t, fun t => a.removed t ∨ b.removed t⟩

def add (s : OrSet E T) (e : E) (t : T) : OrSet E T :=
  ⟨fun e' t' => s.adds e' t' ∨ (e' = e ∧ t' = t), s.removed⟩

def remove (s : OrSet E T) (observed : T → Prop) : OrSet E T :=
  ⟨s.adds, fun t => s.removed t ∨ observed t⟩

/-- Membership: some add tag for `e` has not been retired. -/
def mem (s : OrSet E T) (e : E) : Prop := ∃ t, s.adds e t ∧ ¬ s.removed t

theorem merge_idem (a : OrSet E T) : merge a a = a := by
  cases a; simp [merge]

theorem merge_comm (a b : OrSet E T) : merge a b = merge b a := by
  simp only [merge, mk.injEq]
  exact ⟨funext fun _ => funext fun _ => propext Or.comm, funext fun _ => propext Or.comm⟩

theorem merge_assoc (a b c : OrSet E T) : merge (merge a b) c = merge a (merge b c) := by
  simp only [merge, mk.injEq]
  exact ⟨funext fun _ => funext fun _ => propext or_assoc, funext fun _ => propext or_assoc⟩

/-- Add wins: an add survives a merge with a remove that did not observe its tag. -/
theorem add_wins (a b : OrSet E T) (e : E) (t : T) (observed : T → Prop)
    (ha : ¬ a.removed t) (hb : ¬ b.removed t) (ho : ¬ observed t) :
    mem (merge (add a e t) (remove b observed)) e :=
  ⟨t, Or.inl (Or.inr ⟨rfl, rfl⟩), by simp [merge, add, remove, ha, hb, ho]⟩

end OrSet

/-! ### Causal list -/

structure CausalList (I V K T : Type) where
  elements : I → Option (V × K)
  tombstones : I → Prop
  edits : I → Lww V T

namespace CausalList

variable {I V K T : Type} [StrictTotal V] [StrictTotal T]

/-- `Map.merge/2` on elements keeps the right-hand entry when both have one. -/
noncomputable def merge (a b : CausalList I V K T) : CausalList I V K T where
  elements i := match b.elements i with
    | some x => some x
    | none => a.elements i
  tombstones i := a.tombstones i ∨ b.tombstones i
  edits i := Lww.merge (a.edits i) (b.edits i)

/-- Wherever both lists hold an id, they hold the same element. The shipped code
relies on this: ids are content hashes of the inserting op. -/
def Compatible (a b : CausalList I V K T) : Prop :=
  ∀ i x y, a.elements i = some x → b.elements i = some y → x = y

theorem merge_idem (a : CausalList I V K T) : merge a a = a := by
  cases a with
  | mk el tb ed =>
    simp only [merge, mk.injEq]
    refine ⟨funext fun i => ?_, funext fun _ => or_self _, funext fun _ => Lww.merge_idem _⟩
    cases el i <;> rfl

theorem merge_assoc (a b c : CausalList I V K T) :
    merge (merge a b) c = merge a (merge b c) := by
  simp only [merge, mk.injEq]
  refine ⟨funext fun i => ?_, funext fun _ => propext or_assoc,
    funext fun _ => Lww.merge_assoc _ _ _⟩
  cases c.elements i <;> rfl

/-- Commutative only for compatible lists. -/
theorem merge_comm (a b : CausalList I V K T) (h : Compatible a b) : merge a b = merge b a := by
  simp only [merge, mk.injEq]
  refine ⟨funext fun i => ?_, funext fun _ => propext Or.comm,
    funext fun _ => Lww.merge_comm _ _⟩
  have := h i
  cases ha : a.elements i <;> cases hb : b.elements i <;> simp_all

instance : StrictTotal Nat where
  lt a b := a < b
  irrefl := Nat.lt_irrefl
  trans _ _ _ := Nat.lt_trans
  total a b := by omega

/-- Without compatibility the merge is not commutative: the right-hand element wins. -/
theorem merge_not_comm :
    ∃ a b : CausalList Unit Nat Nat Nat, merge a b ≠ merge b a := by
  refine ⟨⟨fun _ => some (0, 0), fun _ => False, fun _ => none⟩,
    ⟨fun _ => some (1, 0), fun _ => False, fun _ => none⟩, fun h => ?_⟩
  have := congrArg (fun l => l.elements ()) h
  simp [merge] at this

end CausalList

end Lattice.Crdt
