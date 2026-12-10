import LatticeFormal.Canonical.Wire
import LatticeFormal.Canonical.Order

/-!
Headline results for the canonical encoder model. `encode?` is the function the
`oracle` binary runs against the BEAM corpus.

* `encode_inj`: two terms with the same signed bytes have the same canonical form.
* `encode_inj_ordered`: for terms without maps or sets, the same bytes mean the same term.
* `encode_map_perm`, `encode_set_perm`: the order a map's entries or a set's
  elements are listed in does not change the bytes.
* `canon_map_perm_entries`, `canon_set_perm_elements`: canonical form only reorders.
-/

namespace Lattice.Canonical

theorem encode?_some {t : Term} {bs : Bytes} (h : encode? t = some bs) :
    bounded (canon t) = true ∧ nodup (canon t) = true ∧ enc (canon t) = bs := by
  unfold encode? at h
  by_cases c : (bounded (canon t) && nodup (canon t)) = true
  · simp only [c, ite_true, Option.some.injEq] at h
    simp only [Bool.and_eq_true] at c
    exact ⟨c.1, c.2, h⟩
  · simp [c] at h

/-- Distinct values never share signed bytes: if two terms encode to the same
bytes, they have the same canonical form. -/
theorem encode_inj {a b : Term} {bs : Bytes}
    (ha : encode? a = some bs) (hb : encode? b = some bs) : canon a = canon b := by
  obtain ⟨ba, _, ea⟩ := encode?_some ha
  obtain ⟨bb, _, eb⟩ := encode?_some hb
  exact (enc_inj (canon a) (canon b) [] [] ba bb (by rw [List.append_nil, List.append_nil, ea, eb])).1

theorem canonList_eq : ∀ xs : List Term, canonList xs = xs.map canon
  | [] => rfl
  | x :: xs => by simp [canonList, canonList_eq xs]

theorem canonPairs_eq : ∀ ps : List (Term × Term),
    canonPairs ps = ps.map (fun p => (canon p.1, canon p.2))
  | [] => rfl
  | (k, v) :: ps => by simp [canonPairs, canonPairs_eq ps]

/-- Canonical form of a map holds the same entries, reordered. -/
theorem canon_map_perm_entries (kvs : List (Term × Term)) :
    ∃ l, canon (.map kvs) = .map l ∧ l.Perm (kvs.map (fun p => (canon p.1, canon p.2))) :=
  ⟨_, rfl, by rw [← canonPairs_eq]; exact sortBy_perm _ _⟩

/-- Canonical form of a set holds the same elements, reordered. -/
theorem canon_set_perm_elements (xs : List Term) :
    ∃ l, canon (.set xs) = .set l ∧ l.Perm (xs.map canon) :=
  ⟨_, rfl, by rw [← canonList_eq]; exact sortBy_perm _ _⟩

/-- The order a map's entries are listed in does not change its signed bytes. -/
theorem encode_map_perm {kvs kvs' : List (Term × Term)} {bs : Bytes} (hp : kvs.Perm kvs')
    (h : encode? (.map kvs) = some bs) : encode? (.map kvs') = some bs := by
  obtain ⟨_, hn, _⟩ := encode?_some h
  have hc : canon (.map kvs) = canon (.map kvs') := by
    simp only [canon, nodup, Bool.and_eq_true] at hn ⊢
    have inj := distinct_inj (fun p : Term × Term => enc p.1) _ hn.1
    have pm := sortBy_perm (fun p : Term × Term => enc p.1) (canonPairs kvs)
    congr 1
    apply sortBy_eq_of_perm
    · rw [canonPairs_eq, canonPairs_eq]; exact hp.map _
    · exact fun a ha b hb => inj a (pm.mem_iff.mpr ha) b (pm.mem_iff.mpr hb)
  unfold encode? at h ⊢
  rw [← hc]; exact h

/-- The order a set's elements are listed in does not change its signed bytes. -/
theorem encode_set_perm {xs xs' : List Term} {bs : Bytes} (hp : xs.Perm xs')
    (h : encode? (.set xs) = some bs) : encode? (.set xs') = some bs := by
  obtain ⟨_, hn, _⟩ := encode?_some h
  have hc : canon (.set xs) = canon (.set xs') := by
    simp only [canon, nodup, Bool.and_eq_true] at hn ⊢
    have inj := distinct_inj enc _ hn.1
    have pm := sortBy_perm enc (canonList xs)
    congr 1
    apply sortBy_eq_of_perm
    · rw [canonList_eq, canonList_eq]; exact hp.map _
    · exact fun a ha b hb => inj a (pm.mem_iff.mpr ha) b (pm.mem_iff.mpr hb)
  unfold encode? at h ⊢
  rw [← hc]; exact h

mutual
/-- A term with no map and no set anywhere inside it. -/
def ordered : Term → Bool
  | .null => true
  | .bool _ => true
  | .uint _ => true
  | .bytes _ => true
  | .atom _ => true
  | .list xs => orderedList xs
  | .tuple xs => orderedList xs
  | .map _ => false
  | .set _ => false

def orderedList : List Term → Bool
  | [] => true
  | x :: xs => ordered x && orderedList xs
end

mutual
theorem canon_ordered : ∀ t : Term, ordered t = true → canon t = t
  | .null, _ => rfl
  | .bool _, _ => rfl
  | .uint _, _ => rfl
  | .bytes _, _ => rfl
  | .atom _, _ => rfl
  | .list xs, h => by simp only [canon]; rw [canonList_ordered xs (by simpa [ordered] using h)]
  | .tuple xs, h => by simp only [canon]; rw [canonList_ordered xs (by simpa [ordered] using h)]
  | .map _, h => by simp [ordered] at h
  | .set _, h => by simp [ordered] at h

theorem canonList_ordered : ∀ xs : List Term, orderedList xs = true → canonList xs = xs
  | [], _ => rfl
  | x :: xs, h => by
    simp only [orderedList, Bool.and_eq_true] at h
    simp only [canonList]
    rw [canon_ordered x h.1, canonList_ordered xs h.2]
end

/-- For terms without maps or sets the encoder is injective outright. -/
theorem encode_inj_ordered {a b : Term} {bs : Bytes} (oa : ordered a = true)
    (ob : ordered b = true) (ha : encode? a = some bs) (hb : encode? b = some bs) : a = b := by
  have := encode_inj ha hb
  rwa [canon_ordered a oa, canon_ordered b ob] at this

/-! Concrete checks that the model is the encoder and not something vacuous. The
bytes are those pinned in `apps/lattice_core/test/lattice2/canonical_encoding_test.exs`
and `formal/vectors/canonical_v1.json`. -/

-- MapSet.new([1, :a, "a"]) sorts by encoded bytes: D9 EA 62 83 01 41 61 D9 EA 60 41 61.
example : encode? (.set [.uint 1, .atom [0x61], .bytes [0x61]]) =
    some [0xD9, 0xEA, 0x62, 0x83, 0x01, 0x41, 0x61, 0xD9, 0xEA, 0x60, 0x41, 0x61] := by decide

-- %{"aa" => 1, "b" => 2}: "b" sorts first because its length prefix is smaller.
example : encode? (.map [(.bytes [0x61, 0x61], .uint 1), (.bytes [0x62], .uint 2)]) =
    some [0xA2, 0x41, 0x62, 0x02, 0x42, 0x61, 0x61, 0x01] := by decide

example : encode? (.uint 24) = some [0x18, 0x18] := by decide
example : encode? (.tuple [.null, .bool true, .bool false]) =
    some [0xD9, 0xEA, 0x61, 0x83, 0xF6, 0xF5, 0xF4] := by decide

-- Rejections: an integer of 2^64, and two set elements with one encoding.
example : encode? (.uint 18446744073709551616) = none := by decide
example : encode? (.set [.atom [0x78], .atom [0x78]]) = none := by decide
example : encode? (.map [(.atom [0x78], .uint 1), (.atom [0x78], .uint 2)]) = none := by decide

end Lattice.Canonical

