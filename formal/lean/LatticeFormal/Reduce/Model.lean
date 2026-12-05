/-
Executable model of `Lattice.Reduce`: the state a replica shows, computed
from a list of operations, a quarantine set and an optional frontier.

The model is written as "compute from the set" rather than as BEAM's fold
over CRDT structs. `ReduceOracle.lean` runs it against states BEAM computed,
and `Reduce/Determinism.lean` proves the result does not depend on the order
the operations are listed in.

Not modelled: how the quarantine set is produced (`Lattice.Authority`), how
a command becomes effects (`Lattice.Replica.command_effects`), and
`Lattice.Dag.topo_sort`. Heights, ancestry and reachability are defined
directly from the dependency lookup.
-/

namespace Lattice.Reduce

/-- A binary, as a list of byte values. Erlang compares binaries lexicographically. -/
abbrev Str := List Nat

/-- A total order given by a boolean test. -/
structure LinOrd (α : Type) where
  le : α → α → Bool
  total : ∀ a b, le a b = false → le b a = true
  antisymm : ∀ a b, le a b = true → le b a = true → a = b
  trans : ∀ a b c, le a b = true → le b c = true → le a c = true

def insertBy {α : Type} (o : LinOrd α) (x : α) : List α → List α
  | [] => [x]
  | y :: ys => if o.le x y then x :: y :: ys else y :: insertBy o x ys

/-- Insertion sort. -/
def isort {α : Type} (o : LinOrd α) : List α → List α
  | [] => []
  | x :: xs => insertBy o x (isort o xs)

def natLe (a b : Nat) : Bool := decide (a ≤ b)

/-- Lexicographic order on binaries; a proper prefix sorts first. -/
def strLe : Str → Str → Bool
  | [], _ => true
  | _ :: _, [] => false
  | a :: as, b :: bs => if a < b then true else if b < a then false else strLe as bs

/-- Lexicographic product: compare first components, then second. -/
def prodLe {α β : Type} (oa : LinOrd α) (ob : LinOrd β) (p q : α × β) : Bool :=
  if oa.le p.1 q.1 && oa.le q.1 p.1 then ob.le p.2 q.2 else oa.le p.1 q.1

/-- The id of a list element or set tag: the operation id alone when the
operation inserts once into the field, otherwise the id and the effect index. -/
abbrev ElemId := Str × Option Nat

inductive Mut where
  | write (v : Str)
  | add (e : Str)
  | remove (e : Str)
  /-- `:append` and `:insert` behave identically in reduction. -/
  | insert (v : Str)
  | delete (target : ElemId)
  | edit (target : ElemId) (v : Str)
  deriving DecidableEq, Repr

structure Op where
  id : Str
  deps : List Str
  /-- True for a `:command` operation whose body is a well-formed command. -/
  command : Bool
  /-- `(field, mutation)` in the order the command produced them. -/
  effects : List (Nat × Mut)
  deriving DecidableEq, Repr

inductive Kind where
  | lww
  | orSet
  | causalList
  deriving DecidableEq, Repr

inductive Out where
  | lww (value : Option Str)
  | orSet (elements : List Str)
  | causalList (entries : List (ElemId × Str))
  deriving DecidableEq, Repr

/-- Look an operation up by id. -/
def find (ops : List Op) (id : Str) : Option Op := ops.find? (fun op => op.id == id)

/-- Causal height: 0 for an operation with no present dependency, else one more
than the greatest height among present dependencies. `fuel` bounds the
recursion; the number of operations is enough when there is no cycle. -/
def heightF (f : Str → Option Op) : Nat → Str → Nat
  | 0, _ => 0
  | n + 1, id =>
    match f id with
    | none => 0
    | some op =>
      (op.deps.map fun d =>
        match f d with
        | none => 0
        | some _ => heightF f n d + 1).foldl max 0

/-- `ancF f fuel a b`: `a` is a strict causal ancestor of `b` through present operations. -/
def ancF (f : Str → Option Op) : Nat → Str → Str → Bool
  | 0, _, _ => false
  | n + 1, a, b =>
    match f b with
    | none => false
    | some op => op.deps.any fun d => (f d).isSome && (d == a || ancF f n a d)

/-- The operations visible from a frontier: the present frontier ids and their ancestors. -/
def inScope (f : Str → Option Op) (n : Nat) (frontier : List Str) (id : Str) : Bool :=
  frontier.any fun s => (f s).isSome && (s == id || ancF f n id s)

/-- The effects of `op` on `field`, with their index among all of `op`'s effects. -/
def fieldEffects (field : Nat) (op : Op) : List (Mut × Nat) :=
  (op.effects.zipIdx.filter fun e => e.1.1 == field).map fun e => (e.1.2, e.2)

def isInsertOrAdd : Mut → Bool
  | .insert _ => true
  | .add _ => true
  | _ => false

def insertCount (field : Nat) (op : Op) : Nat :=
  ((fieldEffects field op).filter fun e => isInsertOrAdd e.1).length

def elemId (field : Nat) (op : Op) (index : Nat) : ElemId :=
  if insertCount field op == 1 then (op.id, none) else (op.id, some index)

/-- Sort key shared by every ordered collection: height, operation id, effect index, value. -/
abbrev Key := Nat × Str × Nat × Str

/-- The part of a log that reduction reads. -/
structure Ctx where
  f : Str → Option Op
  n : Nat
  /-- Command operations that are not quarantined. -/
  live : List Op

def Ctx.height (c : Ctx) (id : Str) : Nat := heightF c.f c.n id

variable (keyOrd : LinOrd Key) (strOrd : LinOrd Str)

/-! ### Last-writer-wins -/

/-- Only an operation's last effect on the field counts, and only if it is a write. -/
def lwwWrite (c : Ctx) (field : Nat) (op : Op) : Option Key :=
  match (fieldEffects field op).getLast? with
  | some (.write v, _) => some (c.height op.id, op.id, 0, v)
  | _ => none

def lwwValue (c : Ctx) (field : Nat) : Option Str :=
  ((isort keyOrd (c.live.filterMap (lwwWrite c field))).getLast?).map fun k => k.2.2.2

/-! ### Observed-remove set -/

/-- `(element, operation id, effect index)`. -/
abbrev SetEvent := Str × Str × Nat

def addsOf (field : Nat) (op : Op) : List SetEvent :=
  (fieldEffects field op).filterMap fun e =>
    match e.1 with
    | .add x => some (x, op.id, e.2)
    | _ => none

def removesOf (field : Nat) (op : Op) : List SetEvent :=
  (fieldEffects field op).filterMap fun e =>
    match e.1 with
    | .remove x => some (x, op.id, e.2)
    | _ => none

/-- A remove retires an add of the same element that it causally observed:
an add by an ancestor, or an earlier effect of the same operation. -/
def observes (c : Ctx) (add rem : SetEvent) : Bool :=
  add.1 == rem.1 &&
    (ancF c.f c.n add.2.1 rem.2.1 || (add.2.1 == rem.2.1 && decide (add.2.2 < rem.2.2)))

def dedup : List Str → List Str
  | [] => []
  | [x] => [x]
  | x :: y :: rest => if x == y then dedup (y :: rest) else x :: dedup (y :: rest)

def orSetValue (c : Ctx) (field : Nat) : List Str :=
  let adds := c.live.flatMap (addsOf field)
  let removes := c.live.flatMap (removesOf field)
  let surviving := adds.filter fun a => !(removes.any fun r => observes c a r)
  dedup (isort strOrd (surviving.map fun a => a.1))

/-! ### Causal list -/

def insertsOf (c : Ctx) (field : Nat) (op : Op) : List Key :=
  (fieldEffects field op).filterMap fun e =>
    match e.1 with
    | .insert v => some (c.height op.id, op.id, e.2, v)
    | _ => none

def keyElemId (c : Ctx) (field : Nat) (k : Key) : ElemId :=
  match c.f k.2.1 with
  | some op => elemId field op k.2.2.1
  | none => (k.2.1, some k.2.2.1)

def deletes (field : Nat) (target : ElemId) (op : Op) : Bool :=
  (fieldEffects field op).any fun e =>
    match e.1 with
    | .delete t => t == target
    | _ => false

/-- An operation's last edit of `target` is the one that counts. -/
def editOf (c : Ctx) (field : Nat) (target : ElemId) (op : Op) : Option Key :=
  ((fieldEffects field op).filterMap fun e =>
    match e.1 with
    | .edit t v => if t == target then some (c.height op.id, op.id, 0, v) else none
    | _ => none).getLast?

def editedValue (c : Ctx) (field : Nat) (target : ElemId) (original : Str) : Str :=
  match (isort keyOrd (c.live.filterMap (editOf c field target))).getLast? with
  | some k => k.2.2.2
  | none => original

def causalListValue (c : Ctx) (field : Nat) : List (ElemId × Str) :=
  let sorted := isort keyOrd (c.live.flatMap (insertsOf c field))
  let kept := sorted.filter fun k => !(c.live.any (deletes field (keyElemId c field k)))
  kept.map fun k =>
    let id := keyElemId c field k
    (id, editedValue keyOrd c field id k.2.2.2)

/-! ### Whole state -/

def fieldValue (c : Ctx) (field : Nat) : Kind → Out
  | .lww => .lww (lwwValue keyOrd c field)
  | .orSet => .orSet (orSetValue strOrd c field)
  | .causalList => .causalList (causalListValue keyOrd c field)

/-- Restrict to the frontier's causal slice. `none` keeps everything. -/
def slice (ops : List Op) : Option (List Str) → List Op
  | none => ops
  | some frontier => ops.filter fun op => inScope (find ops) ops.length frontier op.id

def ctxOf (ops : List Op) (quarantined : Str → Bool) : Ctx :=
  { f := find ops
    n := ops.length
    live := ops.filter fun op => op.command && !quarantined op.id }

/-- The materialized state: one output per field of `spec`, in order. -/
def reduce (spec : List Kind) (ops : List Op) (quarantined : Str → Bool)
    (frontier : Option (List Str)) : List Out :=
  let c := ctxOf (slice ops frontier) quarantined
  spec.zipIdx.map fun fk => fieldValue keyOrd strOrd c fk.2 fk.1

/-- No cycle among the operations: one more unit of fuel changes no height.
`Lattice.Dag` raises on such input; the oracle checks this on every case. -/
def stable (ops : List Op) : Bool :=
  ops.all fun op =>
    heightF (find ops) (ops.length + 1) op.id == heightF (find ops) ops.length op.id

end Lattice.Reduce
