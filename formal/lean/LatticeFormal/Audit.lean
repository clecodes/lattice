import LatticeFormal.Canonical.Injective
import LatticeFormal.Crdt.Laws
import LatticeFormal.Reduce.Determinism
import LatticeFormal.Authority.Determinism

/-!
Axiom audit. `lake build` succeeds on a proof containing `sorry`, with only a
warning. `formal/check.sh` elaborates this file and fails unless every theorem
below reports, and reports nothing beyond Lean's three standard axioms. A `sorry`
shows up as `sorryAx` and a `native_decide` as `Lean.ofReduceBool`.
-/

#print axioms Lattice.Canonical.head_inj
#print axioms Lattice.Canonical.enc_inj
#print axioms Lattice.Canonical.encode_inj
#print axioms Lattice.Canonical.encode_inj_ordered
#print axioms Lattice.Canonical.encode_map_perm
#print axioms Lattice.Canonical.encode_set_perm
#print axioms Lattice.Canonical.canon_map_perm_entries
#print axioms Lattice.Canonical.canon_set_perm_elements
#print axioms Lattice.Crdt.Lww.merge_idem
#print axioms Lattice.Crdt.Lww.merge_comm
#print axioms Lattice.Crdt.Lww.merge_assoc
#print axioms Lattice.Crdt.OrSet.merge_idem
#print axioms Lattice.Crdt.OrSet.merge_comm
#print axioms Lattice.Crdt.OrSet.merge_assoc
#print axioms Lattice.Crdt.OrSet.add_wins
#print axioms Lattice.Crdt.CausalList.merge_idem
#print axioms Lattice.Crdt.CausalList.merge_comm
#print axioms Lattice.Crdt.CausalList.merge_assoc
#print axioms Lattice.Crdt.CausalList.merge_not_comm
#print axioms Lattice.Reduce.isort_eq_of_perm
#print axioms Lattice.Reduce.find_perm
#print axioms Lattice.Reduce.reduce_perm
#print axioms Lattice.Reduce.reduce_eq_of_same_ops
#print axioms Lattice.Reduce.ancestor_height_lt
#print axioms Lattice.Reduce.render_inj
#print axioms Lattice.Reduce.render_not_inj
#print axioms Lattice.Dag.topo_perm
#print axioms Lattice.Dag.topo_deps_first
#print axioms Lattice.Authority.analyze_perm
#print axioms Lattice.Authority.analyze_eq_of_same_ops
#print axioms Lattice.Authority.state_perm
#print axioms Lattice.Authority.state_eq_of_same_ops
