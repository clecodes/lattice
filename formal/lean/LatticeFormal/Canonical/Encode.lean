/-
Executable model of `Lattice.Canonical` (apps/lattice_core/lib/lattice/canonical.ex),
the encoder whose output bytes are hashed for op ids and signed.

Everything in this file is ordinary structural recursion. The `oracle` binary runs
exactly these definitions, and the theorems in `Injective.lean` are stated about
exactly these definitions. There is no second implementation.

Scope: nil, booleans, non-negative integers below 2^64, binaries, atoms, lists,
tuples, maps and MapSets. The embedded delegation struct (tag 60003) and the
`sort_names` ordering of delegation ops and roles are not modelled here.
-/

namespace Lattice.Canonical

abbrev Bytes := List UInt8

/-- Big-endian, exactly `k` bytes, of `n mod 256^k`. -/
def be : Nat → Nat → Bytes
  | 0, _ => []
  | k + 1, n => be k (n / 256) ++ [UInt8.ofNat (n % 256)]

/-- The CBOR-shaped header: major type `m` in the top three bits, then the
shortest of the five length forms for `n`. Mirrors `major/2`. -/
def head (m n : Nat) : Bytes :=
  if n < 24 then [UInt8.ofNat (m * 32 + n)]
  else if n < 256 then UInt8.ofNat (m * 32 + 24) :: be 1 n
  else if n < 65536 then UInt8.ofNat (m * 32 + 25) :: be 2 n
  else if n < 4294967296 then UInt8.ofNat (m * 32 + 26) :: be 4 n
  else UInt8.ofNat (m * 32 + 27) :: be 8 n

/-- The signable term domain. `atom` carries the bytes of a name. For an Elixir
atom those are the UTF-8 bytes of its name; a `Lattice.Canonical.Atom` token may
carry any bytes, valid UTF-8 or not (the corpus has one named `FF FE`). An
ordinary atom such as `:post` and the token with the same name are the same
value here, as they are in the encoder.

The literals `nil`, `true` and `false` are the exception: they are `null` and
`bool`, with their own bytes, and never `atom`. A token named `"nil"`, `"true"`
or `"false"` is an `atom` and encodes under tag 60000, so it is a different
value from the literal of the same name. -/
inductive Term where
  | null
  | bool (b : Bool)
  | uint (n : Nat)
  | bytes (b : Bytes)
  | atom (name : Bytes)
  | list (xs : List Term)
  | tuple (xs : List Term)
  | map (kvs : List (Term × Term))
  | set (xs : List Term)
  deriving Repr, Inhabited

def atomTag : Nat := 60000
def tupleTag : Nat := 60001
def setTag : Nat := 60002

mutual
/-- Wire encoding of a term whose maps and sets are already in canonical order. -/
def enc : Term → Bytes
  | .null => head 7 22
  | .bool false => head 7 20
  | .bool true => head 7 21
  | .uint n => head 0 n
  | .bytes b => head 2 b.length ++ b
  | .atom s => head 6 atomTag ++ (head 2 s.length ++ s)
  | .list xs => head 4 xs.length ++ encList xs
  | .tuple xs => head 6 tupleTag ++ (head 4 xs.length ++ encList xs)
  | .map kvs => head 5 kvs.length ++ encPairs kvs
  | .set xs => head 6 setTag ++ (head 4 xs.length ++ encList xs)

def encList : List Term → Bytes
  | [] => []
  | x :: xs => enc x ++ encList xs

def encPairs : List (Term × Term) → Bytes
  | [] => []
  | (k, v) :: ps => enc k ++ (enc v ++ encPairs ps)
end

/-- Bytewise lexicographic order, a proper prefix first. This is the order
Erlang gives binaries, which `Enum.sort/1` uses on the encoded elements. -/
def bytesLe : Bytes → Bytes → Bool
  | [], _ => true
  | _ :: _, [] => false
  | a :: as, b :: bs =>
    if a.toNat < b.toNat then true
    else if b.toNat < a.toNat then false
    else bytesLe as bs

def insertBy {α : Type} (key : α → Bytes) (x : α) : List α → List α
  | [] => [x]
  | y :: ys => if bytesLe (key x) (key y) then x :: y :: ys else y :: insertBy key x ys

def sortBy {α : Type} (key : α → Bytes) : List α → List α
  | [] => []
  | x :: xs => insertBy key x (sortBy key xs)

mutual
/-- Put a term in canonical order: map entries sorted by encoded key, set
elements sorted by encoded element, recursively. -/
def canon : Term → Term
  | .null => .null
  | .bool b => .bool b
  | .uint n => .uint n
  | .bytes b => .bytes b
  | .atom s => .atom s
  | .list xs => .list (canonList xs)
  | .tuple xs => .tuple (canonList xs)
  | .map kvs => .map (sortBy (fun p => enc p.1) (canonPairs kvs))
  | .set xs => .set (sortBy enc (canonList xs))

def canonList : List Term → List Term
  | [] => []
  | x :: xs => canon x :: canonList xs

def canonPairs : List (Term × Term) → List (Term × Term)
  | [] => []
  | (k, v) :: ps => (canon k, canon v) :: canonPairs ps
end

def limit : Nat := 18446744073709551616

mutual
/-- Every integer and every length fits the 64-bit header. -/
def bounded : Term → Bool
  | .null => true
  | .bool _ => true
  | .uint n => decide (n < limit)
  | .bytes b => decide (b.length < limit)
  | .atom s => decide (s.length < limit)
  | .list xs => decide (xs.length < limit) && boundedList xs
  | .tuple xs => decide (xs.length < limit) && boundedList xs
  | .map kvs => decide (kvs.length < limit) && boundedPairs kvs
  | .set xs => decide (xs.length < limit) && boundedList xs

def boundedList : List Term → Bool
  | [] => true
  | x :: xs => bounded x && boundedList xs

def boundedPairs : List (Term × Term) → Bool
  | [] => true
  | (k, v) :: ps => bounded k && (bounded v && boundedPairs ps)
end

def distinct : List Bytes → Bool
  | [] => true
  | x :: xs => !xs.contains x && distinct xs

mutual
/-- No map has two keys, and no set two elements, with the same encoding.
Mirrors the `duplicate canonical map key` / `mapset element` rejections. -/
def nodup : Term → Bool
  | .null => true
  | .bool _ => true
  | .uint _ => true
  | .bytes _ => true
  | .atom _ => true
  | .list xs => nodupList xs
  | .tuple xs => nodupList xs
  | .map kvs => distinct (kvs.map (fun p => enc p.1)) && nodupPairs kvs
  | .set xs => distinct (xs.map enc) && nodupList xs

def nodupList : List Term → Bool
  | [] => true
  | x :: xs => nodup x && nodupList xs

def nodupPairs : List (Term × Term) → Bool
  | [] => true
  | (k, v) :: ps => nodup k && (nodup v && nodupPairs ps)
end

/-- The model of `Lattice.Canonical.term/1`: the signed bytes of a term, or
`none` where the BEAM encoder raises for a reason this domain can express (an
integer out of range, or two map keys or set members with the same encoding).

`encode?` takes a term already translated into this domain and does no host
validation. In particular the BEAM encoder refuses any map with the atom key
`:__struct__` as an unknown struct, while a token with that name is a valid map
key; both arrive here as the same `atom`, so the refusal cannot be decided in
the core and is not modelled by it. The caller applies that rule on the original
value before building the `Term`, as the oracle does from the corpus key tag. -/
def encode? (t : Term) : Option Bytes :=
  let c := canon t
  if bounded c && nodup c then some (enc c) else none

end Lattice.Canonical
