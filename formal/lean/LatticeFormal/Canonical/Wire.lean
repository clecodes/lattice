import LatticeFormal.Canonical.Head

/-! The wire form is self-delimiting and injective on bounded terms. -/

namespace Lattice.Canonical

theorem head_first (m n : Nat) :
    ∃ i t, i < 32 ∧ head m n = UInt8.ofNat (m * 32 + i) :: t := by
  rcases cls n with c | ⟨c, c'⟩ | ⟨c, c'⟩ | ⟨c, c'⟩ | c
  · exact ⟨n, [], by omega, head_0 c⟩
  · exact ⟨24, _, by omega, head_1 c c'⟩
  · exact ⟨25, _, by omega, head_2 c c'⟩
  · exact ⟨26, _, by omega, head_4 c c'⟩
  · exact ⟨27, _, by omega, head_8 c⟩

/-- The first byte alone fixes the major type, with no bound on the argument. -/
theorem head_major {m m' n n' : Nat} {r s : Bytes} (hm : m < 8) (hm' : m' < 8)
    (h : head m n ++ r = head m' n' ++ s) : m = m' := by
  obtain ⟨i, t, hi, e⟩ := head_first m n
  obtain ⟨i', t', hi', e'⟩ := head_first m' n'
  rw [e, e'] at h
  simp only [List.cons_append, List.cons.injEq] at h
  have := ofNat_inj (by omega) (by omega) h.1
  omega

/-- Major type of a term's first byte. -/
def maj : Term → Nat
  | .null => 7
  | .bool _ => 7
  | .uint _ => 0
  | .bytes _ => 2
  | .atom _ => 6
  | .list _ => 4
  | .tuple _ => 6
  | .map _ => 5
  | .set _ => 6

theorem enc_bool (b : Bool) : enc (.bool b) = head 7 (if b then 21 else 20) := by
  cases b <;> simp [enc]

theorem boolArg_lt (b : Bool) : (if b then 21 else 20) < limit := by cases b <;> decide

theorem enc_head (a : Term) : ∃ n rest, enc a = head (maj a) n ++ rest := by
  cases a with
  | null => exact ⟨22, [], by simp [enc, maj]⟩
  | bool b => exact ⟨(if b then 21 else 20), [], by simp [enc_bool, maj]⟩
  | uint n => exact ⟨n, [], by simp [enc, maj]⟩
  | bytes b => exact ⟨b.length, b, by simp only [enc, maj]⟩
  | atom s => exact ⟨atomTag, head 2 s.length ++ s, by simp only [enc, maj]⟩
  | list xs => exact ⟨xs.length, encList xs, by simp only [enc, maj]⟩
  | tuple xs => exact ⟨tupleTag, head 4 xs.length ++ encList xs, by simp only [enc, maj]⟩
  | map kvs => exact ⟨kvs.length, encPairs kvs, by simp only [enc, maj]⟩
  | set xs => exact ⟨setTag, head 4 xs.length ++ encList xs, by simp only [enc, maj]⟩

theorem maj_lt (a : Term) : maj a < 8 := by cases a <;> simp [maj]

theorem enc_maj {a b : Term} {r s : Bytes} (h : enc a ++ r = enc b ++ s) : maj a = maj b := by
  obtain ⟨n, t, e⟩ := enc_head a
  obtain ⟨n', t', e'⟩ := enc_head b
  rw [e, e', List.append_assoc, List.append_assoc] at h
  exact head_major (maj_lt a) (maj_lt b) h

theorem bytes_tail {b b' r s : Bytes} (hl : b.length = b'.length) (h : b ++ r = b' ++ s) :
    b = b' ∧ r = s := List.append_inj h hl

mutual
/-- Two bounded terms in wire form whose encodings agree as prefixes of two byte
strings are the same term, and what follows them is the same. -/
theorem enc_inj : ∀ (a b : Term) (r s : Bytes), bounded a = true → bounded b = true →
    enc a ++ r = enc b ++ s → a = b ∧ r = s
  | .null, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    · simp only [enc] at h
      exact ⟨rfl, (head_inj (by decide) (by decide) (by decide) (by decide) h).2.2⟩
    · rename_i b
      rw [enc_bool] at h; simp only [enc] at h
      have := (head_inj (by decide) (by decide) (by decide) (boolArg_lt b) h).2.1
      cases b <;> simp at this
  | .bool x, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    · rw [enc_bool] at h; simp only [enc] at h
      have := (head_inj (by decide) (by decide) (boolArg_lt x) (by decide) h).2.1
      cases x <;> simp at this
    · rename_i y
      rw [enc_bool, enc_bool] at h
      have := head_inj (by decide) (by decide) (boolArg_lt x) (boolArg_lt y) h
      refine ⟨?_, this.2.2⟩
      have := this.2.1
      cases x <;> cases y <;> simp at this <;> rfl
  | .uint n, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    simp only [enc] at h
    simp only [bounded, decide_eq_true_eq] at ha hb
    have := head_inj (by decide) (by decide) ha hb h
    exact ⟨by rw [this.2.1], this.2.2⟩
  | .bytes x, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    rename_i y
    simp only [enc, List.append_assoc] at h
    simp only [bounded, decide_eq_true_eq] at ha hb
    have := head_inj (by decide) (by decide) ha hb h
    have := bytes_tail this.2.1 this.2.2
    exact ⟨by rw [this.1], this.2⟩
  | .atom x, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    · rename_i y
      simp only [enc, List.append_assoc] at h
      simp only [bounded, decide_eq_true_eq] at ha hb
      have h1 := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.2
      have := head_inj (by decide) (by decide) ha hb h1
      have := bytes_tail this.2.1 this.2.2
      exact ⟨by rw [this.1], this.2⟩
    · simp only [enc, List.append_assoc] at h
      have := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.1
      simp [atomTag, tupleTag] at this
    · simp only [enc, List.append_assoc] at h
      have := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.1
      simp [atomTag, setTag] at this
  | .list xs, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    rename_i ys
    simp only [enc, List.append_assoc] at h
    simp only [bounded, Bool.and_eq_true, decide_eq_true_eq] at ha hb
    have := head_inj (by decide) (by decide) ha.1 hb.1 h
    have := encList_inj xs ys r s ha.2 hb.2 this.2.1 this.2.2
    exact ⟨by rw [this.1], this.2⟩
  | .tuple xs, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    · simp only [enc, List.append_assoc] at h
      have := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.1
      simp [atomTag, tupleTag] at this
    · rename_i ys
      simp only [enc, List.append_assoc] at h
      simp only [bounded, Bool.and_eq_true, decide_eq_true_eq] at ha hb
      have h1 := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.2
      have := head_inj (by decide) (by decide) ha.1 hb.1 h1
      have := encList_inj xs ys r s ha.2 hb.2 this.2.1 this.2.2
      exact ⟨by rw [this.1], this.2⟩
    · simp only [enc, List.append_assoc] at h
      have := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.1
      simp [setTag, tupleTag] at this
  | .map xs, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    rename_i ys
    simp only [enc, List.append_assoc] at h
    simp only [bounded, Bool.and_eq_true, decide_eq_true_eq] at ha hb
    have := head_inj (by decide) (by decide) ha.1 hb.1 h
    have := encPairs_inj xs ys r s ha.2 hb.2 this.2.1 this.2.2
    exact ⟨by rw [this.1], this.2⟩
  | .set xs, b, r, s, ha, hb, h => by
    have hm := enc_maj h
    cases b <;> simp [maj] at hm
    · simp only [enc, List.append_assoc] at h
      have := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.1
      simp [atomTag, setTag] at this
    · simp only [enc, List.append_assoc] at h
      have := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.1
      simp [setTag, tupleTag] at this
    · rename_i ys
      simp only [enc, List.append_assoc] at h
      simp only [bounded, Bool.and_eq_true, decide_eq_true_eq] at ha hb
      have h1 := (head_inj (by decide) (by decide) (by decide) (by decide) h).2.2
      have := head_inj (by decide) (by decide) ha.1 hb.1 h1
      have := encList_inj xs ys r s ha.2 hb.2 this.2.1 this.2.2
      exact ⟨by rw [this.1], this.2⟩

theorem encList_inj : ∀ (xs ys : List Term) (r s : Bytes), boundedList xs = true →
    boundedList ys = true → xs.length = ys.length →
    encList xs ++ r = encList ys ++ s → xs = ys ∧ r = s
  | [], [], _, _, _, _, _, h => ⟨rfl, by simpa [encList] using h⟩
  | [], _ :: _, _, _, _, _, hl, _ => by simp at hl
  | _ :: _, [], _, _, _, _, hl, _ => by simp at hl
  | x :: xs, y :: ys, r, s, ha, hb, hl, h => by
    simp only [encList, List.append_assoc] at h
    simp only [boundedList, Bool.and_eq_true] at ha hb
    have h1 := enc_inj x y _ _ ha.1 hb.1 h
    have h2 := encList_inj xs ys r s ha.2 hb.2 (by simpa using hl) h1.2
    exact ⟨by rw [h1.1, h2.1], h2.2⟩

theorem encPairs_inj : ∀ (xs ys : List (Term × Term)) (r s : Bytes), boundedPairs xs = true →
    boundedPairs ys = true → xs.length = ys.length →
    encPairs xs ++ r = encPairs ys ++ s → xs = ys ∧ r = s
  | [], [], _, _, _, _, _, h => ⟨rfl, by simpa [encPairs] using h⟩
  | [], _ :: _, _, _, _, _, hl, _ => by simp at hl
  | _ :: _, [], _, _, _, _, hl, _ => by simp at hl
  | (k, v) :: xs, (k', v') :: ys, r, s, ha, hb, hl, h => by
    simp only [encPairs, List.append_assoc] at h
    simp only [boundedPairs, Bool.and_eq_true] at ha hb
    have h1 := enc_inj k k' _ _ ha.1 hb.1 h
    have h2 := enc_inj v v' _ _ ha.2.1 hb.2.1 h1.2
    have h3 := encPairs_inj xs ys r s ha.2.2 hb.2.2 (by simpa using hl) h2.2
    exact ⟨by rw [h1.1, h2.1, h3.1], h3.2⟩
end

end Lattice.Canonical
