import LatticeFormal.Canonical.Encode

/-! The byte order is a total order, and sorting by a key that is distinct on the
input gives the same list for every listing order of that input. -/

namespace Lattice.Canonical

theorem bytesLe_total : ∀ a b : Bytes, bytesLe a b = false → bytesLe b a = true
  | [], _, h => by simp [bytesLe] at h
  | _ :: _, [], _ => by simp [bytesLe]
  | a :: as, b :: bs, h => by
    simp only [bytesLe] at h ⊢
    by_cases h1 : a.toNat < b.toNat
    · simp [h1] at h
    · by_cases h2 : b.toNat < a.toNat
      · simp [h2]
      · simp only [h1, h2, ite_false] at h ⊢
        exact bytesLe_total as bs h

theorem bytesLe_antisymm : ∀ a b : Bytes, bytesLe a b = true → bytesLe b a = true → a = b
  | [], [], _, _ => rfl
  | [], _ :: _, _, h => by simp [bytesLe] at h
  | _ :: _, [], h, _ => by simp [bytesLe] at h
  | a :: as, b :: bs, h, h' => by
    simp only [bytesLe] at h h'
    by_cases h1 : a.toNat < b.toNat
    · simp [h1, show ¬ b.toNat < a.toNat by omega] at h'
    · by_cases h2 : b.toNat < a.toNat
      · simp [h1, h2] at h
      · simp only [h1, h2, ite_false] at h h'
        have e : a = b := UInt8.toNat_inj.mp (by omega)
        rw [e, bytesLe_antisymm as bs h h']

theorem bytesLe_trans : ∀ a b c : Bytes, bytesLe a b = true → bytesLe b c = true →
    bytesLe a c = true
  | [], _, _, _, _ => by simp [bytesLe]
  | _ :: _, [], _, h, _ => by simp [bytesLe] at h
  | _ :: _, _ :: _, [], _, h => by simp [bytesLe] at h
  | a :: as, b :: bs, c :: cs, h, h' => by
    simp only [bytesLe] at h h' ⊢
    by_cases h1 : a.toNat < b.toNat
    · by_cases h2 : b.toNat < c.toNat
      · simp [show a.toNat < c.toNat by omega]
      · by_cases h3 : c.toNat < b.toNat
        · simp [h2, h3] at h'
        · simp [show a.toNat < c.toNat by omega]
    · by_cases h1' : b.toNat < a.toNat
      · simp [h1, h1'] at h
      · simp only [h1, h1', ite_false] at h
        by_cases h2 : b.toNat < c.toNat
        · simp [show a.toNat < c.toNat by omega]
        · by_cases h3 : c.toNat < b.toNat
          · simp [h2, h3] at h'
          · simp only [h2, h3, ite_false] at h'
            simp only [show ¬ a.toNat < c.toNat by omega, show ¬ c.toNat < a.toNat by omega,
              ite_false]
            exact bytesLe_trans as bs cs h h'

variable {α : Type} (key : α → Bytes)

theorem insertBy_perm (x : α) : ∀ l : List α, (insertBy key x l).Perm (x :: l)
  | [] => List.Perm.refl _
  | y :: ys => by
    simp only [insertBy]
    split
    · exact List.Perm.refl _
    · exact ((insertBy_perm x ys).cons y).trans (List.Perm.swap x y ys)

theorem sortBy_perm : ∀ l : List α, (sortBy key l).Perm l
  | [] => List.Perm.refl _
  | x :: xs => (insertBy_perm key x (sortBy key xs)).trans ((sortBy_perm xs).cons x)

/-- Inserting two elements commutes, as long as equal keys mean equal elements. -/
theorem insertBy_comm (x y : α) (hxy : key x = key y → x = y) :
    ∀ l : List α, insertBy key x (insertBy key y l) = insertBy key y (insertBy key x l)
  | [] => by
    simp only [insertBy]
    by_cases h1 : bytesLe (key x) (key y) = true <;> by_cases h2 : bytesLe (key y) (key x) = true
    · have := hxy (bytesLe_antisymm _ _ h1 h2); subst this; rfl
    · simp [h1, h2, insertBy]
    · simp [h1, h2, insertBy]
    · have := bytesLe_total _ _ (by simpa using h1); contradiction
  | z :: l => by
    have ih := insertBy_comm x y hxy l
    simp only [insertBy]
    by_cases hxz : bytesLe (key x) (key z) = true <;>
    by_cases hyz : bytesLe (key y) (key z) = true <;>
    by_cases h1 : bytesLe (key x) (key y) = true <;>
    by_cases h2 : bytesLe (key y) (key x) = true <;>
    simp only [hxz, hyz, h1, h2, insertBy, ite_true, ite_false, Bool.false_eq_true]
    all_goals first
      | rfl
      | (have := hxy (bytesLe_antisymm _ _ h1 h2); subst this; rfl)
      | (rw [ih])
      | (exfalso; exact h1 (by
          have := bytesLe_total _ _ (by simpa using h2); exact this) )
      | (exfalso; exact hxz (bytesLe_trans _ _ _ h1 hyz))
      | (exfalso; exact hyz (bytesLe_trans _ _ _ h2 hxz))

/-- Sorting does not depend on the order the input was listed in. -/
theorem sortBy_eq_of_perm {l l' : List α} (hp : l.Perm l') :
    (∀ a ∈ l, ∀ b ∈ l, key a = key b → a = b) → sortBy key l = sortBy key l' := by
  induction hp with
  | nil => intro _; rfl
  | cons x _ ih =>
    intro hd
    simp only [sortBy]
    rw [ih (fun a ha b hb => hd a (List.mem_cons_of_mem _ ha) b (List.mem_cons_of_mem _ hb))]
  | swap x y l =>
    intro hd
    simp only [sortBy]
    exact insertBy_comm key y x (hd y (by simp) x (by simp)) _
  | trans h1 _ ih1 ih2 =>
    intro hd
    rw [ih1 hd]
    exact ih2 (fun a ha b hb => hd a (h1.mem_iff.mpr ha) b (h1.mem_iff.mpr hb))

theorem distinct_inj : ∀ l : List α, distinct (l.map key) = true →
    ∀ a ∈ l, ∀ b ∈ l, key a = key b → a = b
  | [], _, a, ha, _, _, _ => by simp at ha
  | x :: xs, h, a, ha, b, hb, e => by
    simp only [List.map, distinct, Bool.and_eq_true, Bool.not_eq_true',
      List.contains_eq_mem, decide_eq_false_iff_not, List.mem_map, not_exists, not_and] at h
    have ih := distinct_inj xs h.2
    rcases List.mem_cons.mp ha with rfl | ha' <;> rcases List.mem_cons.mp hb with rfl | hb'
    · rfl
    · exact absurd e.symm (h.1 b hb')
    · exact absurd e (h.1 a ha')
    · exact ih a ha' b hb' e

end Lattice.Canonical
