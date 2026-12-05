import Lean.Data.Json
import LatticeFormal.Canonical.Encode

/-
Differential oracle. Reads a vector file exported from the BEAM encoder and
checks that the Lean model produces the same bytes, or rejects where BEAM rejects.
The JSON reader below is outside the proved core; a reader bug shows up as a
byte mismatch against BEAM, not as a silent pass.
-/

open Lean (Json)
open Lattice.Canonical

def hexVal (c : Char) : Option Nat :=
  if '0' ≤ c ∧ c ≤ '9' then some (c.toNat - '0'.toNat)
  else if 'a' ≤ c ∧ c ≤ 'f' then some (c.toNat - 'a'.toNat + 10)
  else none

def unhex (s : String) : Except String Bytes :=
  let rec go : List Char → Except String Bytes
    | [] => pure []
    | [_] => throw s!"odd hex length: {s}"
    | a :: b :: rest =>
      match hexVal a, hexVal b with
      | some x, some y => do pure (UInt8.ofNat (x * 16 + y) :: (← go rest))
      | _, _ => throw s!"bad hex: {s}"
  go s.toList

def hexDigit (n : Nat) : Char :=
  if n < 10 then Char.ofNat ('0'.toNat + n) else Char.ofNat ('a'.toNat + n - 10)

def hex (bs : Bytes) : String :=
  String.ofList (bs.flatMap fun b => [hexDigit (b.toNat / 16), hexDigit (b.toNat % 16)])

def structKeyHex : String := "5f5f7374727563745f5f"
def hostStruct : String := "host struct"

partial def termOfJson (j : Json) : Except String Term := do
  let arr ← j.getArr?
  let tag ← (arr[0]?.getD Json.null).getStr?
  let arg := arr[1]?.getD Json.null
  let many (j : Json) : Except String (List Term) := do
    (← j.getArr?).toList.mapM termOfJson
  match tag with
  | "nil" => pure .null
  | "bool" => pure (.bool (← arg.getBool?))
  | "int" =>
    match (← arg.getStr?).toNat? with
    | some n => pure (.uint n)
    | none => throw "bad int"
  | "bin" => pure (.bytes (← unhex (← arg.getStr?)))
  | "atom" | "token" => pure (.atom (← unhex (← arg.getStr?)))
  | "list" => pure (.list (← many arg))
  | "tuple" => pure (.tuple (← many arg))
  | "set" => pure (.set (← many arg))
  | "map" =>
    let pairs ← (← arg.getArr?).toList.mapM fun p => do
      let kv ← p.getArr?
      if kv.size != 2 then throw "bad map pair"
      -- A map keyed by the real atom `:__struct__` is a BEAM struct. Structs are
      -- outside the model's term domain; BEAM refuses every one this corpus can hold.
      if kv[0]! == Json.arr #[Json.str "atom", Json.str structKeyHex] then throw hostStruct
      pure (← termOfJson kv[0]!, ← termOfJson kv[1]!)
    pure (.map pairs)
  | other => throw s!"unknown term tag: {other}"

def checkCase (j : Json) : Except String (Option String) := do
  let name ← (← j.getObjVal? "name").getStr?
  let term ← match termOfJson (← j.getObjVal? "term") with
    | .ok t => pure t
    | .error e =>
      if e == hostStruct then
        match j.getObjVal? "reject" with
        | .ok _ => return none
        | .error _ => return some s!"{name}: BEAM encodes a struct, which is outside the model"
      else throw e
  let got := encode? term
  match j.getObjVal? "bytes" with
  | .ok b =>
    let want ← b.getStr?
    match got with
    | some bs => pure (if hex bs == want then none else some s!"{name}: bytes differ\n  beam {want}\n  lean {hex bs}")
    | none => pure (some s!"{name}: BEAM encodes, Lean rejects")
  | .error _ =>
    let _ ← (← j.getObjVal? "reject").getStr?
    match got with
    | none => pure none
    | some bs => pure (some s!"{name}: BEAM rejects, Lean encodes {hex bs}")

def main (args : List String) : IO UInt32 := do
  let [path] := args | do IO.eprintln "usage: oracle <vectors.json>"; return 2
  let text ← IO.FS.readFile path
  let json ← IO.ofExcept (Json.parse text)
  let cases ← IO.ofExcept (do (← json.getObjVal? "cases").getArr?)
  let mut failures := 0
  for c in cases do
    match checkCase c with
    | .ok none => pure ()
    | .ok (some msg) => failures := failures + 1; IO.eprintln msg
    | .error e => failures := failures + 1; IO.eprintln s!"unreadable case: {e}"
  IO.println s!"canonical oracle: {cases.size} cases, {failures} failures"
  return (if failures == 0 && cases.size > 0 then 0 else 1)
