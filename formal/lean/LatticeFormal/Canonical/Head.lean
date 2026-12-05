import LatticeFormal.Canonical.Encode

/-! Injectivity of the length header. -/

namespace Lattice.Canonical

theorem ofNat_inj {a b : Nat} (ha : a < 256) (hb : b < 256)
    (h : UInt8.ofNat a = UInt8.ofNat b) : a = b := by
  have := congrArg UInt8.toNat h
  simp at this
  omega

theorem be_length (k n : Nat) : (be k n).length = k := by
  induction k generalizing n with
  | zero => rfl
  | succ k ih => simp [be, ih]

theorem be_inj (k : Nat) : ∀ n n', n < 256 ^ k → n' < 256 ^ k → be k n = be k n' → n = n' := by
  induction k with
  | zero => intro n n' hn hn' _; simp at hn hn'; omega
  | succ k ih =>
    intro n n' hn hn' h
    simp only [be] at h
    have hlen : (be k (n / 256)).length = (be k (n' / 256)).length := by simp [be_length]
    obtain ⟨h1, h2⟩ := List.append_inj h hlen
    have hq : n / 256 = n' / 256 := by
      apply ih _ _ _ _ h1
      · rw [Nat.pow_succ] at hn; omega
      · rw [Nat.pow_succ] at hn'; omega
    have hr : n % 256 = n' % 256 := by
      apply ofNat_inj (Nat.mod_lt _ (by decide)) (Nat.mod_lt _ (by decide))
      simpa using h2
    omega

theorem head_0 {m n : Nat} (h : n < 24) : head m n = [UInt8.ofNat (m * 32 + n)] := by
  simp [head, h]

theorem head_1 {m n : Nat} (h : 24 ≤ n) (h' : n < 256) :
    head m n = UInt8.ofNat (m * 32 + 24) :: be 1 n := by
  unfold head; simp [show ¬ n < 24 by omega, h']

theorem head_2 {m n : Nat} (h : 256 ≤ n) (h' : n < 65536) :
    head m n = UInt8.ofNat (m * 32 + 25) :: be 2 n := by
  unfold head; simp [show ¬ n < 24 by omega, show ¬ n < 256 by omega, h']

theorem head_4 {m n : Nat} (h : 65536 ≤ n) (h' : n < 4294967296) :
    head m n = UInt8.ofNat (m * 32 + 26) :: be 4 n := by
  unfold head; simp [show ¬ n < 24 by omega, show ¬ n < 256 by omega, show ¬ n < 65536 by omega, h']

theorem head_8 {m n : Nat} (h : 4294967296 ≤ n) :
    head m n = UInt8.ofNat (m * 32 + 27) :: be 8 n := by
  unfold head; simp [show ¬ n < 24 by omega, show ¬ n < 256 by omega, show ¬ n < 65536 by omega,
    show ¬ n < 4294967296 by omega]

theorem cls (n : Nat) :
    n < 24 ∨ (24 ≤ n ∧ n < 256) ∨ (256 ≤ n ∧ n < 65536) ∨
      (65536 ≤ n ∧ n < 4294967296) ∨ 4294967296 ≤ n := by omega

/-- A header followed by anything determines its major type, its argument and
the rest. This is what makes the encoding self-delimiting. -/
theorem head_inj {m m' n n' : Nat} {r s : Bytes}
    (hm : m < 8) (hm' : m' < 8) (hn : n < limit) (hn' : n' < limit)
    (h : head m n ++ r = head m' n' ++ s) : m = m' ∧ n = n' ∧ r = s := by
  unfold limit at hn hn'
  have p1 : (256 : Nat) ^ 1 = 256 := by decide
  have p2 : (256 : Nat) ^ 2 = 65536 := by decide
  have p4 : (256 : Nat) ^ 4 = 4294967296 := by decide
  have p8 : (256 : Nat) ^ 8 = 18446744073709551616 := by decide
  have tail : ∀ k, n < 256 ^ k → n' < 256 ^ k → be k n ++ r = be k n' ++ s → n = n' ∧ r = s := by
    intro k h1 h2 h3
    obtain ⟨a, b⟩ := List.append_inj h3 (by simp [be_length])
    exact ⟨be_inj k n n' h1 h2 a, b⟩
  rcases cls n with c | ⟨c, c'⟩ | ⟨c, c'⟩ | ⟨c, c'⟩ | c <;>
  rcases cls n' with d | ⟨d, d'⟩ | ⟨d, d'⟩ | ⟨d, d'⟩ | d <;>
  (first | rw [head_0 c] at h | rw [head_1 c c'] at h | rw [head_2 c c'] at h
         | rw [head_4 c c'] at h | rw [head_8 c] at h) <;>
  (first | rw [head_0 d] at h | rw [head_1 d d'] at h | rw [head_2 d d'] at h
         | rw [head_4 d d'] at h | rw [head_8 d] at h) <;>
  simp only [List.cons_append, List.nil_append, List.cons.injEq] at h <;>
  obtain ⟨hb, ht⟩ := h <;>
  have hb := ofNat_inj (by omega) (by omega) hb <;>
  first
  | (exfalso; omega)
  | (subst ht; exact ⟨by omega, by omega, rfl⟩)
  | (obtain ⟨e, f⟩ := tail _ (by simp only [p1, p2, p4, p8]; omega)
      (by simp only [p1, p2, p4, p8]; omega) ht
     exact ⟨by omega, e, f⟩)

end Lattice.Canonical
