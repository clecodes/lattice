/-
Reduction is a function of the set of operations: any two listings of the
same operations, in any order, give the same state.

Also: tags respect causality (an ancestor has a strictly smaller height),
and element ids rendered as strings are distinct when operation ids share a
length, with a counterexample when they do not.
-/
import LatticeFormal.Reduce.Order

namespace Lattice.Reduce

/-- Operation ids are pairwise distinct. In a log this holds because the log
is a map keyed by id. -/
def DistinctIds (ops : List Op) : Prop := (ops.map fun op => op.id).Nodup

theorem find_some {ops : List Op} (nd : DistinctIds ops) (id : Str) (op : Op) :
    find ops id = some op ↔ op ∈ ops ∧ op.id = id := by
  induction ops with
  | nil => simp [find]
  | cons x xs ih =>
    have ndx : DistinctIds xs := (List.nodup_cons.mp nd).2
    have hx : x.id ∉ xs.map fun op => op.id := (List.nodup_cons.mp nd).1
    have ih' := ih ndx
    simp only [find] at ih' ⊢
    by_cases h : x.id = id
    · simp only [List.find?_cons, h, beq_self_eq_true, Option.some.injEq, List.mem_cons]
      constructor
      · intro e; exact ⟨Or.inl e.symm, e ▸ h⟩
      · rintro ⟨hm | hm, hid⟩
        · exact hm.symm
        · exact absurd (List.mem_map.mpr ⟨op, hm, hid.trans h.symm⟩) hx
    · have hb : (x.id == id) = false := by simpa using h
      simp only [List.find?_cons, hb, List.mem_cons]
      rw [ih']
      constructor
      · rintro ⟨hm, hid⟩; exact ⟨Or.inr hm, hid⟩
      · rintro ⟨hm | hm, hid⟩
        · exact absurd (hm ▸ hid) h
        · exact ⟨hm, hid⟩

/-- Lookup by id does not depend on listing order. -/
theorem find_perm {l l' : List Op} (hp : l.Perm l') (nd : DistinctIds l) : find l = find l' := by
  have nd' : DistinctIds l' := (hp.map _).nodup_iff.mp nd
  funext id
  apply Option.ext
  intro op
  rw [find_some nd, find_some nd', hp.mem_iff]

theorem distinctIds_filter {l : List Op} (p : Op → Bool) (nd : DistinctIds l) :
    DistinctIds (l.filter p) :=
  List.Nodup.sublist (List.Sublist.map _ List.filter_sublist) nd

theorem nodup_of_distinctIds {l : List Op} (nd : DistinctIds l) : l.Nodup := by
  induction l with
  | nil => exact List.nodup_nil
  | cons x xs ih =>
    have h := List.nodup_cons.mp nd
    exact List.nodup_cons.mpr ⟨fun hm => h.1 (List.mem_map.mpr ⟨x, hm, rfl⟩), ih h.2⟩

theorem slice_perm {l l' : List Op} (hp : l.Perm l') (nd : DistinctIds l)
    (frontier : Option (List Str)) : (slice l frontier).Perm (slice l' frontier) := by
  cases frontier with
  | none => exact hp
  | some fr =>
    simp only [slice]
    rw [find_perm hp nd, hp.length_eq]
    exact hp.filter _

theorem distinctIds_slice {l : List Op} (nd : DistinctIds l) (frontier : Option (List Str)) :
    DistinctIds (slice l frontier) := by
  cases frontier with
  | none => exact nd
  | some fr => exact distinctIds_filter _ nd

-- The results below hold for any total orders; reduction uses `keyOrd` and `strOrd`.
variable (ko : LinOrd Key) (so : LinOrd Str)

/-- Two contexts that agree on lookup and fuel and list the same live operations. -/
theorem fieldValue_perm (f : Str → Option Op) (n : Nat) {live live' : List Op}
    (hp : live.Perm live') (field : Nat) (kind : Kind) :
    fieldValue ko so ⟨f, n, live⟩ field kind =
      fieldValue ko so ⟨f, n, live'⟩ field kind := by
  cases kind with
  | lww =>
    simp only [fieldValue, lwwValue]
    rw [isort_eq_of_perm ko (hp.filterMap (lwwWrite ⟨f, n, live⟩ field))]
    rfl
  | orSet =>
    simp only [fieldValue, orSetValue]
    have hrem : ∀ a : SetEvent,
        ((live.flatMap (removesOf field)).any fun r => observes ⟨f, n, live⟩ a r) =
        ((live'.flatMap (removesOf field)).any fun r => observes ⟨f, n, live'⟩ a r) :=
      fun a => (hp.flatMap_right (removesOf field)).any_eq
    have hfilter :
        ((live.flatMap (addsOf field)).filter fun a =>
          !((live.flatMap (removesOf field)).any fun r => observes ⟨f, n, live⟩ a r)).Perm
        ((live'.flatMap (addsOf field)).filter fun a =>
          !((live'.flatMap (removesOf field)).any fun r => observes ⟨f, n, live'⟩ a r)) := by
      have : (fun a : SetEvent =>
          !((live.flatMap (removesOf field)).any fun r => observes ⟨f, n, live⟩ a r)) =
        (fun a : SetEvent =>
          !((live'.flatMap (removesOf field)).any fun r => observes ⟨f, n, live'⟩ a r)) := by
        funext a; rw [hrem a]
      rw [this]
      exact (hp.flatMap_right (addsOf field)).filter _
    rw [isort_eq_of_perm so (hfilter.map _)]
  | causalList =>
    simp only [fieldValue, causalListValue]
    have hsort : isort ko (live.flatMap (insertsOf ⟨f, n, live⟩ field)) =
        isort ko (live'.flatMap (insertsOf ⟨f, n, live'⟩ field)) :=
      isort_eq_of_perm ko (hp.flatMap_right _)
    have hdel : ∀ t, live.any (deletes field t) = live'.any (deletes field t) :=
      fun t => hp.any_eq
    have hedit : ∀ t v, editedValue ko ⟨f, n, live⟩ field t v =
        editedValue ko ⟨f, n, live'⟩ field t v := by
      intro t v
      simp only [editedValue]
      rw [isort_eq_of_perm ko (hp.filterMap (editOf ⟨f, n, live⟩ field t))]
      rfl
    rw [hsort]
    simp only [hdel, hedit]
    rfl

/-- **Determinism.** Listing the same operations in a different order gives
the same state, for every quarantine set and every frontier. -/
theorem reduce_perm (spec : List Kind) {ops ops' : List Op} (hp : ops.Perm ops')
    (nd : DistinctIds ops) (quarantined : Str → Bool) (frontier : Option (List Str)) :
    reduce ko so spec ops quarantined frontier =
      reduce ko so spec ops' quarantined frontier := by
  have hs := slice_perm hp nd frontier
  have nds := distinctIds_slice nd frontier
  simp only [reduce, ctxOf]
  rw [find_perm hs nds, hs.length_eq]
  apply List.map_congr_left
  intro fk _
  exact fieldValue_perm ko so _ _ (hs.filter _) fk.2 fk.1

/-- **Convergence.** Two replicas holding the same set of operations show the
same state, however each received and stored them, when both are given the same
quarantine set and the same frontier. Agreement on the quarantine set is an
input here, not a result. -/
theorem reduce_eq_of_same_ops (spec : List Kind) {ops ops' : List Op}
    (nd : DistinctIds ops) (nd' : DistinctIds ops') (same : ∀ op, op ∈ ops ↔ op ∈ ops')
    (quarantined : Str → Bool) (frontier : Option (List Str)) :
    reduce ko so spec ops quarantined frontier =
      reduce ko so spec ops' quarantined frontier :=
  reduce_perm ko so spec
    ((List.perm_ext_iff_of_nodup (nodup_of_distinctIds nd) (nodup_of_distinctIds nd')).mpr same)
    nd quarantined frontier

/-! ### Tags respect causality -/

theorem le_foldl_max (l : List Nat) (init x : Nat) (h : x ≤ init ∨ x ∈ l) :
    x ≤ l.foldl max init := by
  induction l generalizing init with
  | nil => simpa using h
  | cons y ys ih =>
    simp only [List.foldl_cons]
    apply ih
    rcases h with h | h
    · exact Or.inl (Nat.le_trans h (Nat.le_max_left _ _))
    · rcases List.mem_cons.mp h with h | h
      · exact Or.inl (h ▸ Nat.le_max_right _ _)
      · exact Or.inr h

theorem heightF_absent (f : Str → Option Op) (n : Nat) (id : Str) (h : f id = none) :
    heightF f n id = 0 := by
  cases n with
  | zero => rfl
  | succ n => simp [heightF, h]

/-- With enough fuel, a present dependency is strictly lower than its dependent. -/
theorem height_dep_lt (f : Str → Option Op) (n : Nat)
    (hfix : ∀ id, heightF f (n + 1) id = heightF f n id)
    {b d : Str} {op : Op} (hb : f b = some op) (hd : d ∈ op.deps) (hpres : (f d).isSome) :
    heightF f n d < heightF f n b := by
  rw [← hfix b]
  simp only [heightF, hb]
  obtain ⟨dop, hdop⟩ := Option.isSome_iff_exists.mp hpres
  have hmem : heightF f n d + 1 ∈ op.deps.map fun d =>
      match f d with
      | none => 0
      | some _ => heightF f n d + 1 :=
    List.mem_map.mpr ⟨d, hd, by simp [hdop]⟩
  exact le_foldl_max _ 0 _ (Or.inr hmem)

theorem anc_height_lt (f : Str → Option Op) (n : Nat)
    (hfix : ∀ id, heightF f (n + 1) id = heightF f n id) :
    ∀ (m : Nat) (a b : Str), ancF f m a b = true → heightF f n a < heightF f n b
  | 0, _, _, h => by simp [ancF] at h
  | m + 1, a, b, h => by
    simp only [ancF] at h
    cases hb : f b with
    | none => simp [hb] at h
    | some op =>
      simp only [hb, List.any_eq_true, Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq] at h
      obtain ⟨d, hd, hpres, hda⟩ := h
      have hlt := height_dep_lt f n hfix hb hd hpres
      rcases hda with hda | hda
      · exact hda ▸ hlt
      · exact Nat.lt_trans (anc_height_lt f n hfix m a d hda) hlt

theorem stable_fix {ops : List Op} (nd : DistinctIds ops) (hs : stable ops = true) (id : Str) :
    heightF (find ops) (ops.length + 1) id = heightF (find ops) ops.length id := by
  cases h : find ops id with
  | none => rw [heightF_absent _ _ _ h, heightF_absent _ _ _ h]
  | some op =>
    obtain ⟨hm, hid⟩ := (find_some nd id op).mp h
    have := List.all_eq_true.mp hs op hm
    rw [← hid]
    simpa using this

/-- **Causality.** In a log with no dependency cycle, an operation's height is
strictly greater than the height of each of its causal ancestors. Every
ordering tag is `(height, id)`, so a later write beats the writes it saw. -/
theorem ancestor_height_lt {ops : List Op} (nd : DistinctIds ops) (hs : stable ops = true)
    (a b : Str) (h : ancF (find ops) ops.length a b = true) :
    heightF (find ops) ops.length a < heightF (find ops) ops.length b :=
  anc_height_lt _ _ (stable_fix nd hs) _ a b h

/-! ### Element ids as strings -/

/-- BEAM writes an element id as the operation id, or the operation id
followed by a suffix naming the effect index. -/
def render (suffix : Nat → Str) : ElemId → Str
  | (id, none) => id
  | (id, some i) => id ++ suffix i

/-- When operation ids share a length, distinct element ids render to distinct strings. -/
theorem render_inj (suffix : Nat → Str) (hinj : ∀ i j, suffix i = suffix j → i = j)
    (hne : ∀ i, suffix i ≠ []) (a b : ElemId) (hlen : a.1.length = b.1.length)
    (h : render suffix a = render suffix b) : a = b := by
  obtain ⟨a, ai⟩ := a
  obtain ⟨b, bi⟩ := b
  simp only at hlen
  cases ai <;> cases bi <;> simp only [render] at h
  · rw [h]
  · rename_i j
    have := congrArg List.length h
    simp only [List.length_append] at this
    have : (suffix j).length = 0 := by omega
    exact absurd (List.length_eq_zero_iff.mp this) (hne j)
  · rename_i i
    have := congrArg List.length h
    simp only [List.length_append] at this
    have : (suffix i).length = 0 := by omega
    exact absurd (List.length_eq_zero_iff.mp this) (hne i)
  · rename_i i j
    obtain ⟨h1, h2⟩ := List.append_inj h hlen
    rw [h1, hinj i j h2]

/-- Without the equal-length condition two different element ids can render
to the same string, so the condition is needed. -/
theorem render_not_inj :
    ∃ (suffix : Nat → Str) (a b : ElemId),
      (∀ i j, suffix i = suffix j → i = j) ∧ (∀ i, suffix i ≠ []) ∧
        a ≠ b ∧ render suffix a = render suffix b :=
  ⟨fun i => [i], ([1, 0], none), ([1], some 0),
    by intro i j h; simpa using h, by intro i; simp, by decide, by decide⟩

end Lattice.Reduce
