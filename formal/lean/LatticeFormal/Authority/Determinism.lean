/-
The authority judge and the state built on its verdicts depend only on the
set of operations, not on the order they are listed in.
-/
import LatticeFormal.Authority.Model
import LatticeFormal.Dag.Determinism

namespace Lattice.Authority

open Lattice.Reduce (Str LinOrd Key Out DistinctIds reduce reduce_perm inScope find)

/-- Operation ids are pairwise distinct, as in a log, which is a map keyed by id. -/
def Distinct (ops : List Op) : Prop := Lattice.Dag.Distinct Op.id ops

theorem nodup_of_distinct {l : List Op} (nd : Distinct l) : l.Nodup := by
  induction l with
  | nil => exact List.nodup_nil
  | cons x xs ih =>
    have h := List.nodup_cons.mp nd
    exact List.nodup_cons.mpr ⟨fun hm => h.1 (List.mem_map.mpr ⟨x, hm, rfl⟩), ih h.2⟩

/-- **The judge is a function of the operation set.** Any two listings of the
same operations get the same verdicts, reasons, role timelines and beacons. -/
theorem analyze_perm (roles : List Str) {ops ops' : List Op} (hp : ops.Perm ops')
    (nd : Distinct ops) : analyze roles ops = analyze roles ops' := by
  simp only [analyze]
  rw [Lattice.Dag.topo_perm Op.id (fun op => op.base.deps) hp nd]

/-- Two replicas holding the same operations reach the same verdicts. -/
theorem analyze_eq_of_same_ops (roles : List Str) {ops ops' : List Op}
    (nd : Distinct ops) (nd' : Distinct ops') (same : ∀ op, op ∈ ops ↔ op ∈ ops') :
    analyze roles ops = analyze roles ops' :=
  analyze_perm roles
    ((List.perm_ext_iff_of_nodup (nodup_of_distinct nd) (nodup_of_distinct nd')).mpr same) nd

theorem distinct_base {ops : List Op} (nd : Distinct ops) :
    DistinctIds (ops.map fun o => o.base) := by
  have : ((ops.map fun o => o.base).map fun op => op.id) = ops.map Op.id := by
    rw [List.map_map]; rfl
  simp only [DistinctIds, this]
  exact nd

theorem slice_perm {ops ops' : List Op} (hp : ops.Perm ops') (nd : Distinct ops)
    (frontier : Option (List Str)) : (slice ops frontier).Perm (slice ops' frontier) := by
  cases frontier with
  | none => exact hp
  | some fr =>
    simp only [slice]
    rw [Lattice.Reduce.find_perm (hp.map _) (distinct_base nd), hp.length_eq]
    exact hp.filter _

theorem distinct_slice {ops : List Op} (nd : Distinct ops) (frontier : Option (List Str)) :
    Distinct (slice ops frontier) := by
  cases frontier with
  | none => exact nd
  | some fr => exact Lattice.Dag.distinct_filter Op.id _ nd

/-- **End-to-end determinism.** The state a replica shows, with the quarantine
set computed by the judge rather than supplied, is the same for any listing of
the same operations, at every frontier. -/
theorem state_perm (ko : LinOrd Key) (so : LinOrd Str) (spec : List Lattice.Reduce.Kind) (roles : List Str)
    {ops ops' : List Op} (hp : ops.Perm ops') (nd : Distinct ops)
    (frontier : Option (List Str)) :
    state ko so spec roles ops frontier = state ko so spec roles ops' frontier := by
  have hs := slice_perm hp nd frontier
  have nds := distinct_slice nd frontier
  simp only [state]
  rw [analyze_perm roles hs nds]
  exact reduce_perm ko so spec (hs.map _) (distinct_base nds) _ none

/-- Two replicas holding the same operations show the same state. -/
theorem state_eq_of_same_ops (ko : LinOrd Key) (so : LinOrd Str) (spec : List Lattice.Reduce.Kind)
    (roles : List Str) {ops ops' : List Op} (nd : Distinct ops) (nd' : Distinct ops')
    (same : ∀ op, op ∈ ops ↔ op ∈ ops') (frontier : Option (List Str)) :
    state ko so spec roles ops frontier = state ko so spec roles ops' frontier :=
  state_perm ko so spec roles
    ((List.perm_ext_iff_of_nodup (nodup_of_distinct nd) (nodup_of_distinct nd')).mpr same)
    nd frontier

end Lattice.Authority
