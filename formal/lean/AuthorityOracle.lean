import Lean.Data.Json
import LatticeFormal.Authority.Model

/-
Differential oracle for the authority judge. Reads operation sets exported
with what BEAM's `Lattice.Authority` and `Lattice.state` made of them, and
checks the Lean model reaches the same canonical order, verdicts and reasons,
role holders and acquisitions, accepted beacons, and final state. The JSON
reader is outside the proved core; a reader bug shows up as a mismatch.
-/

open Lean (Json)
open Lattice.Reduce (Str Mut Out ElemId keyOrd strOrd)
open Lattice.Authority

def bytes (s : String) : Str := s.toUTF8.toList.map (·.toNat)

def text (b : Str) : String := String.ofList (b.map Char.ofNat)

def str (j : Json) : Except String Str := do pure (bytes (← j.getStr?))

def optStr (j : Json) : Except String (Option Str) :=
  if j.isNull then pure none else do pure (some (← str j))

def strs (j : Json) : Except String (List Str) := do (← j.getArr?).toList.mapM str

def field (j : Json) (k : String) : Except String Json := j.getObjVal? k

def nat (j : Json) : Except String Nat := do
  let n ← j.getInt?
  if n < 0 then throw "negative number" else pure n.toNat

def delegOf (j : Json) : Except String Deleg := do
  let expires ← field j "expires"
  pure {
    id := ← str (← field j "id")
    sigOk := ← (← field j "sig_ok").getBool?
    replicaOk := ← (← field j "replica_ok").getBool?
    audRoot := ← (← field j "aud_root").getBool?
    issuer := ← str (← field j "issuer")
    audience := ← str (← field j "audience")
    parent := ← optStr (← field j "parent")
    ops := ← strs (← field j "ops")
    roles := ← strs (← field j "roles")
    live := ← (← field j "live").getBool?
    expires := ← if expires.isNull then pure none else do pure (some (← nat expires)) }

def tickOf (j : Json) : Except String Tick :=
  match j with
  | .str "bad" => pure .bad
  | _ => do pure (.ok (← nat j))

def proofOf (j : Json) : Except String Proof :=
  match j with
  | .str "bad" => pure .badInt
  | .str "other" => pure .other
  | _ => do pure (.tick (← nat j))

def policyOf (j : Json) : Except String (Str × Policy) := do
  let a ← j.getArr?
  let dormant ← match a[2]! with
    | .str "absent" => pure Dormant.absent
    | .str "nonint" => pure Dormant.nonInt
    | n => do pure (Dormant.ticks (← nat n))
  pure (← str a[0]!, { successor := ← optStr a[1]!, dormant })

def bodyOf (j : Json) : Except String Body := do
  let a ← j.getArr?
  match ← a[0]!.getStr? with
  | "genesis" => pure (.genesis (← delegOf a[1]!) (← (← a[2]!.getArr?).toList.mapM policyOf))
  | "grant" => pure (.grant (← delegOf a[1]!))
  | "transfer" => pure (.transfer (← str a[1]!) (← delegOf a[2]!) (← tickOf a[3]!))
  | "succeed" => pure (.succeed (← str a[1]!) (← delegOf a[2]!) (← proofOf a[3]!))
  | "revoke" => pure (.revoke (← str a[1]!))
  | "heartbeat" => pure (.heartbeat (← str a[1]!) (← tickOf a[2]!))
  | "beacon" => pure (.beacon (← if a[1]!.isNull then pure none else do pure (some (← nat a[1]!))))
  | "other" => pure .other
  | tag => throw s!"unknown body: {tag}"

def opOf (fields : List String) (j : Json) : Except String Op := do
  let kind ← match ← (← field j "kind").getStr? with
    | "command" => pure Kind.command
    | "authority" => pure Kind.authority
    | "inbox" => pure Kind.inbox
    | "tombstone" => pure Kind.tombstone
    | k => throw s!"unknown kind: {k}"
  let status ← match ← (← field j "status").getStr? with
    | "ok" => pure CmdStatus.ok
    | "malformed_body" => pure CmdStatus.malformedBody
    | "bad_arity" => pure CmdStatus.badArity
    | "unknown" => pure CmdStatus.unknown
    | "malformed_effects" => pure CmdStatus.malformedEffects
    | s => throw s!"unknown status: {s}"
  let effects ← (← (← field j "effects").getArr?).toList.mapM fun e => do
    let a ← e.getArr?
    let some index := fields.idxOf? (← a[0]!.getStr?) | throw "unknown field"
    match ← a[1]!.getStr? with
    | "write" => pure (index, Mut.write (← str a[2]!))
    | "append" => pure (index, Mut.insert (← str a[2]!))
    | m => throw s!"unknown mutation: {m}"
  -- `Lattice.Reduce` reads effects off any command whose body is `{name, args}`.
  let wellFormed := kind == .command && status == .ok
  pure {
    base := {
      id := ← str (← field j "id")
      deps := ← strs (← field j "deps")
      command := wellFormed
      effects }
    author := ← str (← field j "author")
    kind
    body := ← bodyOf (← field j "body")
    cap := ← optStr (← field j "cap")
    cmd := ← str (← field j "cmd")
    status
    rolesNeeded := ← strs (← field j "roles_needed") }

/-- `#effect:` followed by the index as ten decimal digits, as BEAM writes it. -/
def suffix (i : Nat) : Str :=
  let digits := (Nat.toDigits 10 i).map Char.toNat
  bytes "#effect:" ++ List.replicate (10 - digits.length) '0'.toNat ++ digits

def renderId : ElemId → Str
  | (id, none) => id
  | (id, some i) => id ++ suffix i

def showOut : Out → String
  | .lww none => "null"
  | .lww (some v) => s!"\"{text v}\""
  | .orSet es => s!"{es.map text}"
  | .causalList es => s!"{es.map fun e => [text (renderId e.1), text e.2]}"

def showJson (j : Json) : String :=
  match j with
  | .arr rows => s!"{rows.toList.map fun r => (r.getArr?.toOption.getD #[]).toList.map fun c => c.getStr?.toOption.getD "?"}"
  | other => other.compress

def kindOf : String → Except String Lattice.Reduce.Kind
  | "lww" => pure .lww
  | "or_set" => pure .orSet
  | "causal_list" => pure .causalList
  | other => throw s!"unknown field kind: {other}"

def pairs (j : Json) : Except String (List (String × Json)) := do
  (← j.getArr?).toList.mapM fun p => do
    let a ← p.getArr?
    pure (← a[0]!.getStr?, a[1]!)

def checkCase (roles : List Str) (fields : List (String × Lattice.Reduce.Kind)) (j : Json) :
    Except String (List String) := do
  let name ← (← field j "name").getStr?
  let ops ← (← (← field j "ops").getArr?).toList.mapM (opOf (fields.map (·.1)))
  let frontierJson ← field j "frontier"
  let frontier ← if frontierJson.isNull then pure none else do pure (some (← strs frontierJson))
  let expect ← field j "expect"
  if (ops.map (·.id)).eraseDups.length != ops.length then return [s!"{name}: duplicate ids"]
  let mut problems : List String := []
  let complain := fun (what want got : String) => s!"{name}: {what}\n  beam {want}\n  lean {got}"

  let order := Lattice.Dag.topo Op.id (fun op => op.base.deps) ops
  let wantOrder ← strs (← field expect "order")
  if order.map (·.id) != wantOrder then
    problems := problems ++
      [complain "order" s!"{wantOrder.map text}" s!"{order.map fun o => text o.id}"]

  let analysis := analyze roles ops
  let wantReasons ← (← (← field expect "reasons").getArr?).toList.mapM fun p => do
    let a ← p.getArr?
    pure (← str a[0]!, ← a[1]!.getStr?)
  for op in ops do
    let want := (wantReasons.find? fun r => r.1 == op.id).map (·.2)
    let got := analysis.reason op.id
    if want != got then
      problems := problems ++ [complain s!"verdict on {text op.id}" s!"{want}" s!"{got}"]

  for (role, want) in ← pairs (← field expect "holders") do
    let got := ((lookup analysis.timelines (bytes role)).getD {}).holder
    if (← optStr want) != got then
      problems := problems ++ [complain s!"holder of {role}" want.compress s!"{got.map text}"]

  for (role, want) in ← pairs (← field expect "acquisitions") do
    let got := ((lookup analysis.timelines (bytes role)).getD {}).acquires.map (·.opId)
    if (← strs want) != got then
      problems := problems ++ [complain s!"acquisitions of {role}" want.compress s!"{got.map text}"]

  let wantBeacons ← (← (← field expect "beacons").getArr?).toList.mapM fun p => do
    let a ← p.getArr?
    pure (← str a[0]!, ← nat a[1]!)
  let gotBeacons := wantBeacons.filter fun b => analysis.beacons.contains b
  if gotBeacons.length != wantBeacons.length || analysis.beacons.length != wantBeacons.length then
    problems := problems ++ [complain "beacons" s!"{wantBeacons.map fun b => (text b.1, b.2)}"
      s!"{analysis.beacons.map fun b => (text b.1, b.2)}"]

  let got := state keyOrd strOrd (fields.map (·.2)) roles ops frontier
  -- `zip` stops at the shorter list, so a model that drops an output would pass unseen.
  if got.length != fields.length then
    problems := problems ++ [s!"{name}: {got.length} outputs for {fields.length} fields"]
  for (((fieldName, _), out), (_, want)) in (fields.zip got).zip (← pairs (← field expect "state")) do
    if showOut out != showJson want then
      problems := problems ++ [complain s!"state of {fieldName}" (showJson want) (showOut out)]
  pure problems

def main (args : List String) : IO UInt32 := do
  let [path] := args | do IO.eprintln "usage: authority_oracle <vectors.json>"; return 2
  let text ← IO.FS.readFile path
  let json ← IO.ofExcept (Json.parse text)
  let roles ← IO.ofExcept (do strs (← field json "roles"))
  let fields ← IO.ofExcept (do
    (← pairs (← field json "fields")).mapM fun (n, k) => do pure (n, ← kindOf (← k.getStr?)))
  let cases ← IO.ofExcept (do (← field json "cases").getArr?)
  let mut failures := 0
  for c in cases do
    match checkCase roles fields c with
    | .ok [] => pure ()
    | .ok problems => failures := failures + 1; IO.eprintln ("\n".intercalate problems)
    | .error e => failures := failures + 1; IO.eprintln s!"unreadable case: {e}"
  IO.println s!"authority oracle: {cases.size} cases, {failures} failures"
  return (if failures == 0 && cases.size > 0 then 0 else 1)
