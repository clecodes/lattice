/-
Model of `Lattice.Dag.topo_sort`: the canonical total order every replica
folds its operations in. Repeatedly emit the smallest-id operation none of
whose dependencies is still waiting.

The model is generic in the operation type so the reducer's and the
authority judge's operations can both use it.
-/
import LatticeFormal.Reduce.Order

namespace Lattice.Dag

open Lattice.Reduce (Str isort strOrd)

variable {α : Type} (id : α → Str) (deps : α → List Str)

/-- An operation is ready when none of its dependencies is among those still waiting.
A dependency outside the set counts as satisfied, as in `Lattice.Dag`. -/
def ready (rem : List α) (op : α) : Bool :=
  (deps op).all fun d => !(rem.any fun o => id o == d)

/-- The id to emit next: the smallest among ready operations. -/
def nextId (rem : List α) : Option Str :=
  (isort strOrd ((rem.filter (ready id deps rem)).map id)).head?

/-- Emit up to `fuel` operations. Stops early if nothing is ready, which happens
only on a dependency cycle; `Lattice.Dag` raises there. -/
def topoGo : Nat → List α → List α
  | 0, _ => []
  | fuel + 1, rem =>
    match nextId id deps rem with
    | none => []
    | some i =>
      match rem.find? (fun o => id o == i) with
      | none => []
      | some op => op :: topoGo fuel (rem.filter fun o => !(id o == i))

/-- The canonical order of a set of operations. -/
def topo (ops : List α) : List α := topoGo id deps ops.length ops

end Lattice.Dag
