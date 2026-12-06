import Lean.Data.Json
import LatticeFormal.Reduce.Order

/-
Differential oracle for reduction. Reads operation sets exported with the
state BEAM's `Lattice.Reduce` computed, and checks the Lean model computes the
same state. The JSON reader is outside the proved core; a reader bug shows up
as a mismatch against BEAM, not as a silent pass.
-/

open Lean (Json)
open Lattice.Reduce

def hexVal (c : Char) : Option Nat :=
  if '0' ≤ c ∧ c ≤ '9' then some (c.toNat - '0'.toNat)
  else if 'a' ≤ c ∧ c ≤ 'f' then some (c.toNat - 'a'.toNat + 10)
  else none

def unhex (s : String) : Except String Str :=
  let rec go : List Char → Except String Str
    | [] => pure []
    | [_] => throw s!"odd hex length: {s}"
    | a :: b :: rest =>
      match hexVal a, hexVal b with
      | some x, some y => do pure ((x * 16 + y) :: (← go rest))
      | _, _ => throw s!"bad hex: {s}"
  go s.toList

def hexDigit (n : Nat) : Char :=
  if n < 10 then Char.ofNat ('0'.toNat + n) else Char.ofNat ('a'.toNat + n - 10)

def hex (bs : Str) : String :=
  String.ofList (bs.flatMap fun b => [hexDigit (b / 16), hexDigit (b % 16)])

/-- `#effect:` followed by the index as ten decimal digits, as BEAM writes it. -/
def suffix (i : Nat) : Str :=
  let digits := (Nat.toDigits 10 i).map Char.toNat
  "#effect:".toList.map Char.toNat ++ List.replicate (10 - digits.length) '0'.toNat ++ digits

def renderId : ElemId → Str
  | (id, none) => id
  | (id, some i) => id ++ suffix i

/-- An operation as read, before delete and edit targets are resolved. -/
structure RawOp where
  id : Str
  deps : List Str
  command : Bool
  effects : List (String × String × List Str)

def rawOp (j : Json) : Except String RawOp := do
  let id ← unhex (← (← j.getObjVal? "id").getStr?)
  let deps ← (← (← j.getObjVal? "deps").getArr?).toList.mapM fun d => do unhex (← d.getStr?)
  let kind ← (← j.getObjVal? "kind").getStr?
  let effects ← (← (← j.getObjVal? "effects").getArr?).toList.mapM fun e => do
    let parts ← (← e.getArr?).toList.mapM (·.getStr?)
    match parts with
    | field :: op :: args => pure (field, op, ← args.mapM unhex)
    | _ => throw "bad effect"
  match kind with
  | "command" => pure { id, deps, command := true, effects }
  | "authority" => pure { id, deps, command := false, effects := [] }
  | other => throw s!"unknown kind: {other}"

/-- Every element id any operation in the case could have produced. -/
def candidates (ops : List RawOp) : List ElemId :=
  ops.flatMap fun op => (op.id, none) :: (List.range op.effects.length).map fun i => (op.id, some i)

/-- The element id a target string names. A string naming nothing maps to an id no element has. -/
def resolve (cands : List ElemId) (target : Str) : ElemId :=
  (cands.find? fun c => renderId c == target).getD (target, none)

def toOp (fields : List String) (cands : List ElemId) (raw : RawOp) : Except String Op := do
  let effects ← raw.effects.mapM fun (field, name, args) => do
    let some index := fields.idxOf? field | throw s!"unknown field: {field}"
    let m ← match name, args with
      | "write", [v] => pure (Mut.write v)
      | "add", [v] => pure (Mut.add v)
      | "remove", [v] => pure (Mut.remove v)
      | "append", [v] => pure (Mut.insert v)
      | "insert", [v] => pure (Mut.insert v)
      | "delete", [t] => pure (Mut.delete (resolve cands t))
      | "edit", [t, v] => pure (Mut.edit (resolve cands t) v)
      | _, _ => throw s!"bad mutation: {name}"
    pure (index, m)
  pure { id := raw.id, deps := raw.deps, command := raw.command, effects }

def showOut : Out → String
  | .lww none => "null"
  | .lww (some v) => hex v
  | .orSet es => s!"{es.map hex}"
  | .causalList es => s!"{es.map fun e => [hex (renderId e.1), hex e.2]}"

def showExpect (kind : Kind) (j : Json) : Except String String := do
  match kind with
  | .lww => if j.isNull then pure "null" else j.getStr?
  | .orSet => pure s!"{← (← j.getArr?).toList.mapM (·.getStr?)}"
  | .causalList =>
    let rows ← (← j.getArr?).toList.mapM fun r => do (← r.getArr?).toList.mapM (·.getStr?)
    pure s!"{rows}"

def checkCase (fields : List (String × Kind)) (j : Json) : Except String (Option String) := do
  let name ← (← j.getObjVal? "name").getStr?
  let raws ← (← (← j.getObjVal? "ops").getArr?).toList.mapM rawOp
  let ops ← raws.mapM (toOp (fields.map (·.1)) (candidates raws))
  let quarantine ← (← (← j.getObjVal? "quarantine").getArr?).toList.mapM fun q => do
    unhex (← q.getStr?)
  let frontierJson ← j.getObjVal? "frontier"
  let frontier ← if frontierJson.isNull then pure none else do
    pure (some (← (← frontierJson.getArr?).toList.mapM fun q => do unhex (← q.getStr?)))
  -- The theorems assume distinct ids and stable heights; refuse a case without them.
  -- Heights are taken over the frontier's slice, so that is the list checked.
  if (ops.map (·.id)).eraseDups.length != ops.length then return some s!"{name}: duplicate ids"
  if !stable ops || !stable (slice ops frontier) then return some s!"{name}: heights not stable"
  let got := reduce keyOrd strOrd (fields.map (·.2)) ops (fun id => quarantine.contains id) frontier
  -- `zip` stops at the shorter list, so a model that drops an output would pass unseen.
  if got.length != fields.length then
    return some s!"{name}: {got.length} outputs for {fields.length} fields"
  let expect ← j.getObjVal? "expect"
  let mut problems : List String := []
  for ((field, kind), out) in fields.zip got do
    let want ← showExpect kind (← expect.getObjVal? field)
    if showOut out != want then
      problems := problems ++ [s!"{name}: {field} differs\n  beam {want}\n  lean {showOut out}"]
  pure (if problems.isEmpty then none else some ("\n".intercalate problems))

def kindOf : String → Except String Kind
  | "lww" => pure .lww
  | "or_set" => pure .orSet
  | "causal_list" => pure .causalList
  | other => throw s!"unknown field kind: {other}"

def main (args : List String) : IO UInt32 := do
  let [path] := args | do IO.eprintln "usage: reduce_oracle <vectors.json>"; return 2
  let text ← IO.FS.readFile path
  let json ← IO.ofExcept (Json.parse text)
  let fields ← IO.ofExcept (do
    (← (← json.getObjVal? "fields").getArr?).toList.mapM fun f => do
      let pair ← f.getArr?
      pure (← (pair[0]?.getD Json.null).getStr?, ← kindOf (← (pair[1]?.getD Json.null).getStr?)))
  let cases ← IO.ofExcept (do (← json.getObjVal? "cases").getArr?)
  let mut failures := 0
  for c in cases do
    match checkCase fields c with
    | .ok none => pure ()
    | .ok (some msg) => failures := failures + 1; IO.eprintln msg
    | .error e => failures := failures + 1; IO.eprintln s!"unreadable case: {e}"
  IO.println s!"reduce oracle: {cases.size} cases, {failures} failures"
  return (if failures == 0 && cases.size > 0 then 0 else 1)
