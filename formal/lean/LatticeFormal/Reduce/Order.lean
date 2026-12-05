/-
The concrete orders reduction sorts by, and the fact that insertion sort
gives the same list for any two listings of the same items.
-/
import LatticeFormal.Reduce.Model

namespace Lattice.Reduce

def natOrd : LinOrd Nat where
  le := natLe
  total := by intro a b h; simp [natLe] at *; omega
  antisymm := by intro a b h1 h2; simp [natLe] at *; omega
  trans := by intro a b c h1 h2; simp [natLe] at *; omega

theorem strLe_total : ∀ a b : Str, strLe a b = false → strLe b a = true
  | [], _, h => by simp [strLe] at h
  | _ :: _, [], _ => by simp [strLe]
  | a :: as, b :: bs, h => by
    simp only [strLe] at h ⊢
    by_cases h1 : a < b
    · simp [h1] at h
    · by_cases h2 : b < a
      · simp [h2]
      · simp only [h1, h2, ite_false] at h ⊢
        exact strLe_total as bs h

theorem strLe_antisymm : ∀ a b : Str, strLe a b = true → strLe b a = true → a = b
  | [], [], _, _ => rfl
  | [], _ :: _, _, h => by simp [strLe] at h
  | _ :: _, [], h, _ => by simp [strLe] at h
  | a :: as, b :: bs, h, h' => by
    simp only [strLe] at h h'
    by_cases h1 : a < b
    · have : ¬ b < a := by omega
      simp [h1, this] at h'
    · by_cases h2 : b < a
      · simp [h1, h2] at h
      · simp only [h1, h2, ite_false] at h h'
        have : a = b := by omega
        rw [this, strLe_antisymm as bs h h']

theorem strLe_trans : ∀ a b c : Str, strLe a b = true → strLe b c = true → strLe a c = true
  | [], _, _, _, _ => by simp [strLe]
  | _ :: _, [], _, h, _ => by simp [strLe] at h
  | _ :: _, _ :: _, [], _, h => by simp [strLe] at h
  | a :: as, b :: bs, c :: cs, h, h' => by
    simp only [strLe] at h h' ⊢
    by_cases hab : a < b
    · by_cases hbc : b < c
      · have : a < c := by omega
        simp [this]
      · by_cases hcb : c < b
        · simp [hbc, hcb] at h'
        · have : a < c := by omega
          simp [this]
    · by_cases hba : b < a
      · simp [hab, hba] at h
      · simp only [hab, hba, ite_false] at h
        have hab' : a = b := by omega
        subst hab'
        by_cases hbc : a < c
        · simp [hbc]
        · by_cases hcb : c < a
          · simp [hbc, hcb] at h'
          · simp only [hbc, hcb, ite_false] at h' ⊢
            exact strLe_trans as bs cs h h'

def strOrd : LinOrd Str where
  le := strLe
  total := strLe_total
  antisymm := strLe_antisymm
  trans := strLe_trans

def prodOrd {α β : Type} (oa : LinOrd α) (ob : LinOrd β) : LinOrd (α × β) where
  le := prodLe oa ob
  total := by
    intro p q h
    simp only [prodLe] at h ⊢
    by_cases h1 : oa.le p.1 q.1 = true <;> by_cases h2 : oa.le q.1 p.1 = true
    · simp only [h1, h2, Bool.and_self, ite_true] at h ⊢
      exact ob.total _ _ h
    · simp [h1, h2] at h
    · simp [h1, h2]
    · exact absurd (oa.total _ _ (by simpa using h1)) h2
  antisymm := by
    intro p q h h'
    simp only [prodLe] at h h'
    by_cases h1 : oa.le p.1 q.1 = true <;> by_cases h2 : oa.le q.1 p.1 = true
    · simp only [h1, h2, Bool.and_self, ite_true] at h h'
      exact Prod.ext (oa.antisymm _ _ h1 h2) (ob.antisymm _ _ h h')
    · simp [h1, h2] at h'
    · simp [h1, h2] at h
    · simp [h1, h2] at h
  trans := by
    intro p q r h h'
    simp only [prodLe] at h h' ⊢
    by_cases pq : oa.le p.1 q.1 = true <;> by_cases qp : oa.le q.1 p.1 = true <;>
    by_cases qr : oa.le q.1 r.1 = true <;> by_cases rq : oa.le r.1 q.1 = true <;>
    simp only [pq, qp, qr, rq, Bool.and_self, Bool.and_true, Bool.and_false, ite_true, ite_false,
      Bool.false_eq_true] at h h'
    · have e1 := oa.antisymm _ _ pq qp
      have e2 := oa.antisymm _ _ qr rq
      have pr : oa.le p.1 r.1 = true := by rw [e1]; exact qr
      have rp : oa.le r.1 p.1 = true := by rw [e1]; exact rq
      simp only [pr, rp, Bool.and_self, ite_true]
      exact ob.trans _ _ _ h h'
    · have e1 := oa.antisymm _ _ pq qp
      have pr : oa.le p.1 r.1 = true := by rw [e1]; exact qr
      have rp : ¬ oa.le r.1 p.1 = true := by rw [e1]; exact rq
      simp [pr, rp]
    · have e2 := oa.antisymm _ _ qr rq
      have pr : oa.le p.1 r.1 = true := by rw [← e2]; exact pq
      have rp : ¬ oa.le r.1 p.1 = true := by rw [← e2]; exact qp
      simp [pr, rp]
    · have pr : oa.le p.1 r.1 = true := oa.trans _ _ _ pq qr
      have rp : ¬ oa.le r.1 p.1 = true := fun rp => qp (oa.trans _ _ _ qr rp)
      simp [pr, rp]

/-- Height, then operation id, then effect index, then value. -/
def keyOrd : LinOrd Key := prodOrd natOrd (prodOrd strOrd (prodOrd natOrd strOrd))

variable {α : Type} (o : LinOrd α)

theorem insertBy_comm (x y : α) :
    ∀ l : List α, insertBy o x (insertBy o y l) = insertBy o y (insertBy o x l)
  | [] => by
    simp only [insertBy]
    by_cases h1 : o.le x y = true <;> by_cases h2 : o.le y x = true
    · have := o.antisymm _ _ h1 h2; subst this; rfl
    · simp [h1, h2]
    · simp [h1, h2]
    · exact absurd (o.total _ _ (by simpa using h1)) h2
  | z :: l => by
    have ih := insertBy_comm x y l
    simp only [insertBy]
    by_cases hxz : o.le x z = true <;>
    by_cases hyz : o.le y z = true <;>
    by_cases h1 : o.le x y = true <;>
    by_cases h2 : o.le y x = true <;>
    simp only [hxz, hyz, h1, h2, insertBy, ite_true, ite_false, Bool.false_eq_true]
    all_goals first
      | rfl
      | (have := o.antisymm _ _ h1 h2; subst this; rfl)
      | (rw [ih])
      | (exfalso; exact h1 (o.total _ _ (by simpa using h2)))
      | (exfalso; exact h2 (o.total _ _ (by simpa using h1)))
      | (exfalso; exact hxz (o.trans _ _ _ h1 hyz))
      | (exfalso; exact hyz (o.trans _ _ _ h2 hxz))

theorem insertBy_perm (x : α) : ∀ l : List α, (insertBy o x l).Perm (x :: l)
  | [] => List.Perm.refl _
  | y :: ys => by
    simp only [insertBy]
    split
    · exact List.Perm.refl _
    · exact ((insertBy_perm x ys).cons y).trans (List.Perm.swap x y ys)

/-- Sorting keeps exactly the items it was given. -/
theorem isort_perm : ∀ l : List α, (isort o l).Perm l
  | [] => List.Perm.refl _
  | x :: xs => (insertBy_perm o x (isort o xs)).trans ((isort_perm xs).cons x)

/-- Sorting does not depend on the order the input was listed in. -/
theorem isort_eq_of_perm {l l' : List α} (hp : l.Perm l') : isort o l = isort o l' := by
  induction hp with
  | nil => rfl
  | cons x _ ih => simp only [isort]; rw [ih]
  | swap x y l => simp only [isort]; exact insertBy_comm o y x _
  | trans _ _ ih1 ih2 => rw [ih1, ih2]

end Lattice.Reduce
