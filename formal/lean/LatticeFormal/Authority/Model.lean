/-
Executable model of the authority judge, `Lattice.Authority.analyze`, for
legacy-family replicas: which operations are honored and which are
quarantined, and why.

The judge is a fold over the canonical order of `Dag/Topo.lean`. Everything
here is a function of that ordered list, so it inherits order-independence
from `topo_perm`.

Inputs the model takes as given (BEAM exports them, the model does not check
them): whether each delegation's signature and id verify, whether it names
this replica, whether its audience matches the replica's root commitment,
and what a command needs (its name, whether it is well formed, and the roles
its effects touch).

Not modelled: bounded continuation and the unsupported profile, witnessed
beacons, witnessed recovery, every certificate, and the two application
callbacks (`command_op_status`, `command_conflicts`), which are taken at
their defaults.
-/
import LatticeFormal.Dag.Topo

namespace Lattice.Authority

open Lattice.Reduce (Str LinOrd Key Out reduce inScope find)

abbrev Reason := String

structure Deleg where
  id : Str
  /-- Signature and id verify, and the fields are well formed. -/
  sigOk : Bool
  /-- Names the replica whose log this is. -/
  replicaOk : Bool
  /-- The audience matches the replica's root commitment (always true if unbound). -/
  audRoot : Bool
  issuer : Str
  audience : Str
  parent : Option Str
  ops : List Str
  roles : List Str
  live : Bool
  expires : Option Nat
  deriving DecidableEq, Repr

/-- A transfer or heartbeat tick: a canonical non-negative integer, or not. -/
inductive Tick where
  | ok (n : Nat)
  | bad
  deriving DecidableEq, Repr

/-- A legacy succession proof: a tick, a non-canonical integer, or some other term. -/
inductive Proof where
  | tick (n : Nat)
  | badInt
  | other
  deriving DecidableEq, Repr

inductive Dormant where
  | absent
  | nonInt
  | ticks (n : Nat)
  deriving DecidableEq, Repr

/-- A role's succession policy, as carried by a genesis. -/
structure Policy where
  successor : Option Str
  dormant : Dormant
  deriving DecidableEq, Repr

inductive Body where
  | genesis (d : Deleg) (policies : List (Str × Policy))
  | grant (d : Deleg)
  | transfer (role : Str) (d : Deleg) (tick : Tick)
  | succeed (role : Str) (d : Deleg) (proof : Proof)
  | revoke (delegId : Str)
  | heartbeat (role : Str) (tick : Tick)
  /-- `none` when the epoch is not a non-negative integer. -/
  | beacon (epoch : Option Nat)
  | other
  deriving DecidableEq, Repr

inductive Kind where
  | command
  | authority
  | inbox
  | tombstone
  deriving DecidableEq, Repr

inductive CmdStatus where
  | ok
  | malformedBody
  | badArity
  | unknown
  | malformedEffects
  deriving DecidableEq, Repr

structure Op where
  /-- Id, dependencies and effects: the part reduction reads. -/
  base : Lattice.Reduce.Op
  author : Str
  kind : Kind
  /-- Meaningful for `authority` operations; `other` otherwise. -/
  body : Body
  cap : Option Str
  cmd : Str
  status : CmdStatus
  /-- Roles guarding the fields the command's effects touch, in effect order. -/
  rolesNeeded : List Str
  deriving DecidableEq, Repr

def Op.id (op : Op) : Str := op.base.id

def lookup {β : Type} (table : List (Str × β)) (key : Str) : Option β :=
  (table.find? fun e => e.1 == key).map fun e => e.2

/-- Replace or add an entry, keeping first-insertion position. -/
def upsert {β : Type} (table : List (Str × β)) (key : Str) (value : β) : List (Str × β) :=
  if table.any fun e => e.1 == key then
    table.map fun e => if e.1 == key then (key, value) else e
  else table ++ [(key, value)]

/-! ### Causal ancestry -/

/-- For each operation, the ids of its causal ancestors inside the set. -/
def ancestorTable (ordered : List Op) : List (Str × List Str) :=
  ordered.foldl (fun acc op =>
    let anc := op.base.deps.foldl (fun set dep =>
      if ordered.any fun o => o.id == dep then
        ((dep :: (lookup acc dep).getD []) ++ set).eraseDups
      else set) []
    acc ++ [(op.id, anc)]) []

structure Ctx where
  ordered : List Op
  anc : List (Str × List Str)

def Ctx.ancOf (c : Ctx) (id : Str) : List Str := (lookup c.anc id).getD []

/-- `a` is a causal ancestor of `b`. -/
def Ctx.isAnc (c : Ctx) (a b : Str) : Bool := (c.ancOf b).contains a

/-! ### Delegations -/

structure Entry where
  /-- The first validly signed delegation introduced under this id. -/
  deleg : Option Deleg
  /-- Operations that introduced it with a valid signature. -/
  opIds : List Str
  /-- Operations that introduced it with an invalid one. -/
  invalid : List Str
  deriving Repr

def delegationIn (op : Op) : Option Deleg :=
  if op.kind != .authority then none else
  match op.body with
  | .genesis d _ => some d
  | .grant d => some d
  | .transfer _ d (.ok _) => some d
  | .succeed _ d _ => some d
  | _ => none

def collectDelegations (ordered : List Op) : List (Str × Entry) :=
  ordered.foldl (fun acc op =>
    match delegationIn op with
    | none => acc
    | some d =>
      let old := (lookup acc d.id).getD { deleg := none, opIds := [], invalid := [] }
      if d.sigOk then
        upsert acc d.id { old with deleg := old.deleg.or (some d), opIds := op.id :: old.opIds }
      else
        upsert acc d.id { old with invalid := op.id :: old.invalid }) []

def genesisIds (ordered : List Op) : List Str :=
  ordered.filterMap fun op =>
    match op.kind, op.body with
    | .authority, .genesis d _ => some d.id
    | _, _ => none

def successionIds (ordered : List Op) : List Str :=
  ordered.filterMap fun op =>
    match op.kind, op.body with
    | .authority, .succeed _ d _ => some d.id
    | _, _ => none

inductive Valid where
  | ok
  /-- A successor's self-issue: valid once the succession naming it is honored. -/
  | candidate (root : Str)
  | err (reason : Reason)
  deriving DecidableEq, Repr

def subset (a b : List Str) : Bool := a.all fun x => b.contains x

def expiryWithin (child parent : Deleg) : Bool :=
  match parent.expires, child.expires with
  | none, _ => true
  | some _, none => false
  | some p, some c => decide (c ≤ p)

/-- `child` narrows `parent`. Both are validly signed and `child` names this replica. -/
def attenuates (child parent : Deleg) : Bool :=
  child.issuer == parent.audience && parent.replicaOk &&
    subset child.ops parent.ops && subset child.roles parent.roles &&
    (!child.live || parent.live) && expiryWithin child parent

structure DCtx where
  table : List (Str × Entry)
  genesis : List Str
  succession : List Str

/-- Chain validation. `fuel` bounds the walk up the parent links. -/
def validate (dc : DCtx) : Nat → Deleg → Valid
  | 0, _ => .err "delegation_cycle"
  | fuel + 1, d =>
    if !d.sigOk then .err "bad_delegation_sig"
    else if !d.replicaOk then .err "wrong_replica"
    else match d.parent with
      | none =>
        if d.issuer != d.audience then .err "nongenesis_root"
        else if dc.genesis.contains d.id && d.audRoot then .ok
        else if dc.succession.contains d.id then .candidate d.id
        else if dc.genesis.contains d.id then .err "impostor_genesis"
        else .err "unrooted_delegation"
      | some p =>
        match lookup dc.table p with
        | none => .err "missing_parent"
        | some { deleg := none, .. } => .err "invalid_parent"
        | some { deleg := some parent, .. } =>
          if !attenuates d parent then .err "not_attenuated"
          else match validate dc fuel parent with
            | .ok => .ok
            | .candidate r => .candidate r
            | .err _ => .err "invalid_parent"

def validMap (dc : DCtx) : List (Str × Valid) :=
  dc.table.map fun e =>
    match e.2.deleg with
    | some d => (e.1, validate dc (dc.table.length + 1) d)
    | none => (e.1, .err "bad_delegation_sig")

/-- The delegation and the links above it, nearest first. -/
def chainLinks (table : List (Str × Entry)) : Nat → Deleg → List Deleg
  | 0, d => [d]
  | fuel + 1, d =>
    match d.parent.bind (lookup table) with
    | some { deleg := some parent, .. } => d :: chainLinks table fuel parent
    | _ => [d]

structure Acquire where
  opId : Str
  holder : Str
  delegId : Str
  tick : Nat
  deriving DecidableEq, Repr

structure Timeline where
  holder : Option Str := none
  acquires : List Acquire := []
  heartbeats : List (Str × Nat) := []
  quarantine : List (Str × Reason) := []
  deriving Repr

/-- Everything the judge derives before looking at role timelines and commands. -/
structure Env where
  c : Ctx
  dc : DCtx
  valid : List (Str × Valid)
  policies : List (Str × Policy)
  root : Option Str
  /-- Authorized revokes: `(revoking operation, delegation id)`. -/
  revokes : List (Str × Str)
  /-- Accepted beacons: `(operation, epoch)`. -/
  beacons : List (Str × Nat)
  beaconQ : List (Str × Reason)

def Env.validOf (e : Env) (delegId : Str) : Option Valid := lookup e.valid delegId

/-- `opId` introduced the delegation `delegId` with a valid signature. -/
def Env.validIntro (e : Env) (delegId opId : Str) : Bool :=
  match lookup e.dc.table delegId with
  | some entry => entry.opIds.contains opId
  | none => false

def Env.chain (e : Env) (d : Deleg) : List Deleg := chainLinks e.dc.table e.dc.table.length d

/-- Revoked as of `opId`: an authorized revoke of the delegation or a link above
it exists that `opId` is not causally before. -/
def Env.revokedAsOf (e : Env) (opId : Str) (d : Deleg) : Bool :=
  let ids := (e.chain d).map fun l => l.id
  e.revokes.any fun r => ids.contains r.2 && !e.c.isAnc opId r.1

/-- Lease lapsed as of `opId`: some link carries an expiry, and an accepted beacon
with a greater epoch exists that `opId` is not causally before. -/
def Env.expiredAsOf (e : Env) (opId : Str) (d : Deleg) : Bool :=
  (e.chain d).any fun l =>
    match l.expires with
    | none => false
    | some x => e.beacons.any fun b => decide (b.2 > x) && !e.c.isAnc opId b.1

def revokeAuthorized (table : List (Str × Entry)) (root : Option Str) (op : Op)
    (delegId : Str) : Bool :=
  match lookup table delegId with
  | some { deleg := some d, .. } => op.author == d.issuer || some op.author == root
  | _ => false

def collectPolicies (ordered : List Op) (valid : List (Str × Valid))
    (intro : Str → Str → Bool) : List (Str × Policy) :=
  ordered.foldl (fun acc op =>
    match op.body with
    | .genesis d policies =>
      if lookup valid d.id == some .ok && d.parent.isNone && intro d.id op.id &&
          op.author == d.audience then
        policies.foldl (fun a p => upsert a p.1 p.2) acc
      else acc
    | _ => acc) []

def resolveRoot (ordered : List Op) (valid : List (Str × Valid))
    (intro : Str → Str → Bool) : Option Str :=
  ordered.findSome? fun op =>
    match op.body with
    | .genesis d _ =>
      if lookup valid d.id == some .ok && d.audRoot && intro d.id op.id then some d.audience
      else none
    | _ => none

def collectBeacons (c : Ctx) (root : Option Str) :
    List (Str × Nat) × List (Str × Reason) :=
  c.ordered.foldl (fun (acc : List (Str × Nat) × List (Str × Reason)) op =>
    match op.kind, op.body with
    | .authority, .beacon epoch =>
      let prior := (acc.1.filter fun b => c.isAnc b.1 op.id).map fun b => b.2
      let fresh := match epoch with
        | none => false
        | some n => prior.all fun p => decide (n > p)
      if some op.author != root then (acc.1, acc.2 ++ [(op.id, "unauthorized_beacon")])
      else if !fresh then (acc.1, acc.2 ++ [(op.id, "stale_beacon")])
      else (acc.1 ++ [(op.id, epoch.getD 0)], acc.2)
    | _, _ => acc) ([], [])

def mkEnv (ordered : List Op) : Env :=
  let c : Ctx := { ordered, anc := ancestorTable ordered }
  let dc : DCtx :=
    { table := collectDelegations ordered
      genesis := genesisIds ordered
      succession := successionIds ordered }
  let valid := validMap dc
  let intro := fun delegId opId =>
    match lookup dc.table delegId with
    | some entry => entry.opIds.contains opId
    | none => false
  let root := resolveRoot ordered valid intro
  let beacons := collectBeacons c root
  { c, dc, valid
    policies := collectPolicies ordered valid intro
    root
    revokes := ordered.filterMap fun op =>
      match op.kind, op.body with
      | .authority, .revoke delegId =>
        if revokeAuthorized dc.table root op delegId then some (op.id, delegId) else none
      | _, _ => none
    beacons := beacons.1
    beaconQ := beacons.2 }

/-! ### Role timelines -/

def reject (st : Timeline) (op : Op) (reason : Reason) : Timeline :=
  { st with quarantine := st.quarantine ++ [(op.id, reason)] }

def recordAcquire (st : Timeline) (op : Op) (d : Deleg) (tick : Nat) : Timeline :=
  { st with
    holder := some d.audience
    acquires := st.acquires ++ [{ opId := op.id, holder := d.audience, delegId := d.id, tick }] }

/-- The latest acquire, in canonical order, among those `opId` causally saw. -/
def holderAcquireFrom (c : Ctx) (acquires : List Acquire) (opId : Str) : Option Acquire :=
  (acquires.filter fun a => c.isAnc a.opId opId).getLast?

def holderFrom (c : Ctx) (acquires : List Acquire) (opId : Str) : Option Str :=
  (holderAcquireFrom c acquires opId).map fun a => a.holder

def candidateActivated (c : Ctx) (acquires : List Acquire) (root opId : Str) : Bool :=
  acquires.any fun a => a.delegId == root && c.isAnc a.opId opId

def validAt (c : Ctx) (v : Option Valid) (acquires : List Acquire) (opId : Str) : Bool :=
  match v with
  | some .ok => true
  | some (.candidate root) => candidateActivated c acquires root opId
  | _ => false

def lastActive (c : Ctx) (st : Timeline) (opId : Str) : Nat :=
  (((st.acquires.filter fun a => c.isAnc a.opId opId).map fun a => a.tick) ++
    ((st.heartbeats.filter fun h => c.isAnc h.1 opId).map fun h => h.2)).foldl max 0

def decideTransfer (e : Env) (st : Timeline) (op : Op) (role : Str) (d : Deleg)
    (tick : Nat) : Timeline :=
  if !validAt e.c (e.validOf d.id) st.acquires op.id || op.author != d.issuer ||
      !d.roles.contains role then reject st op "invalid_transfer"
  else if e.revokedAsOf op.id d then reject st op "revoked_capability"
  else if holderFrom e.c st.acquires op.id != some op.author then
    reject st op "transfer_not_holder"
  else if st.holder != some op.author then reject st op "double_transfer"
  else recordAcquire st op d tick

def successionDeleg (v : Option Valid) (delegId : Str) : Bool :=
  match v with
  | some .ok => true
  | some (.candidate root) => root == delegId
  | _ => false

def decideSucceed (e : Env) (st : Timeline) (op : Op) (role : Str) (d : Deleg)
    (proof : Proof) : Timeline :=
  if !successionDeleg (e.validOf d.id) d.id || op.author != d.audience ||
      op.author != d.issuer || !d.roles.contains role then reject st op "invalid_succession"
  else if e.revokedAsOf op.id d then reject st op "revoked_capability"
  else match lookup e.policies role with
    | none => reject st op "unauthorized_succession"
    | some policy =>
      if policy.successor != some op.author then reject st op "unauthorized_succession"
      else match proof, policy.dormant with
        | .tick n, .ticks dt =>
          if holderAcquireFrom e.c st.acquires op.id != st.acquires.getLast? then
            reject st op "double_transfer"
          else if n < lastActive e.c st op.id + dt then reject st op "premature_succession"
          else recordAcquire st op d n
        | .tick _, .nonInt =>
          if holderAcquireFrom e.c st.acquires op.id != st.acquires.getLast? then
            reject st op "double_transfer"
          else reject st op "invalid_succession"
        | _, _ => reject st op "invalid_succession"

def decideHeartbeat (e : Env) (st : Timeline) (op : Op) (tick : Nat) : Timeline :=
  if some op.author == holderFrom e.c st.acquires op.id then
    { st with heartbeats := (op.id, tick) :: st.heartbeats }
  else st

def stepRole (e : Env) (role : Str) (st : Timeline) (op : Op) : Timeline :=
  if op.kind != .authority then st else
  match op.body with
  | .genesis d _ =>
    if !(e.validIntro d.id op.id && d.roles.contains role) then st
    else if e.validOf d.id != some .ok then st
    else if d.parent.isSome then reject st op "invalid_genesis"
    else if op.author != d.audience then reject st op "unauthorized_genesis"
    else recordAcquire st op d 0
  | .transfer r d tick =>
    if r != role then st else
    match tick with
    | .bad => reject st op "malformed_term"
    | .ok n => if !e.validIntro d.id op.id then st else decideTransfer e st op role d n
  | .succeed r d proof =>
    if r != role then st
    else if proof == .badInt then reject st op "malformed_term"
    else if !e.validIntro d.id op.id then st
    else decideSucceed e st op role d proof
  | .heartbeat r tick =>
    if r != role then st else
    match tick with
    | .bad => reject st op "malformed_term"
    | .ok n => decideHeartbeat e st op n
  | _ => st

def timeline (e : Env) (role : Str) : Timeline := e.c.ordered.foldl (stepRole e role) {}

/-! ### Reasons that do not depend on commands -/

def invalidDelegationOps (e : Env) : List (Str × Reason) :=
  let canonical := e.dc.table.flatMap fun entry =>
    match lookup e.valid entry.1 with
    | some (.err reason) => entry.2.opIds.map fun opId => (opId, reason)
    | _ => []
  let intros := e.dc.table.flatMap fun entry =>
    entry.2.invalid.map fun opId => (opId, "bad_delegation_sig")
  let genesis := e.c.ordered.filterMap fun op =>
    match op.body with
    | .genesis d _ =>
      if d.sigOk && e.validIntro d.id op.id then
        if d.parent.isSome then some (op.id, "invalid_genesis")
        else match e.validOf d.id with
          | some (.candidate _) => if d.audRoot then none else some (op.id, "impostor_genesis")
          | _ => none
      else none
    | _ => none
  canonical ++ intros ++ genesis

def malformedTick (op : Op) : Bool :=
  op.kind == .authority &&
    match op.body with
    | .transfer _ _ .bad => true
    | .succeed _ _ .badInt => true
    | .heartbeat _ .bad => true
    | _ => false

/-- Later entries override earlier ones, as `Map.merge` does. -/
def reasonOf (reasons : List (Str × Reason)) (id : Str) : Option Reason :=
  ((reasons.filter fun r => r.1 == id).getLast?).map fun r => r.2

def baseReasons (e : Env) (timelines : List (Str × Timeline)) : List (Str × Reason) :=
  invalidDelegationOps e ++
    (timelines.flatMap fun t => t.2.quarantine) ++
    (e.c.ordered.filterMap fun op =>
      if op.kind == .tombstone && some op.author != e.root then
        some (op.id, "unauthorized_tombstone") else none) ++
    (e.c.ordered.filterMap fun op =>
      match op.kind, op.body with
      | .authority, .revoke delegId =>
        if revokeAuthorized e.dc.table e.root op delegId then none
        else some (op.id, "unauthorized_revoke")
      | _, _ => none) ++
    e.beaconQ ++
    (e.c.ordered.filterMap fun op => if malformedTick op then some (op.id, "malformed_term") else none)

/-! ### Commands -/

def capOk (e : Env) (timelines : List (Str × Timeline)) (op : Op) : Option Reason :=
  match op.cap.bind (lookup e.dc.table) with
  | none => some "no_capability"
  | some { deleg := none, .. } => some "invalid_capability"
  | some { deleg := some d, opIds, .. } =>
    let allAcquires := timelines.flatMap fun t => t.2.acquires
    if !d.replicaOk then some "wrong_replica"
    else if !validAt e.c (e.validOf d.id) allAcquires op.id then some "invalid_capability"
    else if op.author != d.audience then some "capability_wrong_audience"
    else if !d.ops.contains op.cmd then some "operation_not_granted"
    else if !(opIds.any fun i => e.c.isAnc i op.id) then some "capability_not_visible"
    else if !subset op.rolesNeeded d.roles then some "role_not_granted"
    else if e.revokedAsOf op.id d then some "revoked_capability"
    else if e.expiredAsOf op.id d then some "lease_expired"
    else none

/-- The author held the role when it wrote, but a holder change it never saw, and
that never saw it, has since moved the role on. -/
def staleHolder (c : Ctx) (tl : Timeline) (op : Op) : Bool :=
  let held := (tl.acquires.zipIdx.filter fun a =>
    c.isAnc a.1.opId op.id && a.1.holder == op.author).getLast?
  match held with
  | none => false
  | some a =>
    match tl.acquires[a.2 + 1]? with
    | none => false
    | some next => !c.isAnc op.id next.opId

def authorityOk (e : Env) (timelines : List (Str × Timeline)) (op : Op) : Option Reason :=
  op.rolesNeeded.findSome? fun role =>
    let tl := (lookup timelines role).getD {}
    if holderFrom e.c tl.acquires op.id != some op.author then some "not_holder"
    else if staleHolder e.c tl op then some "stale_holder"
    else none

def commandReason (e : Env) (timelines : List (Str × Timeline)) (op : Op) : Option Reason :=
  match op.status with
  | .malformedBody => some "malformed_command"
  | .badArity => some "bad_command_arity"
  | .unknown => some "unknown_command"
  | .malformedEffects => some "malformed_command"
  | .ok => (capOk e timelines op).or (authorityOk e timelines op)

/-! ### The judge -/

structure Analysis where
  /-- Quarantined operations and why. Later entries override earlier ones. -/
  reasons : List (Str × Reason)
  timelines : List (Str × Timeline)
  beacons : List (Str × Nat)
  deriving Repr

/-- Judge an already ordered list of operations. `roles` are the replica's roles. -/
def judge (roles : List Str) (ordered : List Op) : Analysis :=
  let e := mkEnv ordered
  let timelines := roles.map fun role => (role, timeline e role)
  let commands := ordered.filterMap fun op =>
    if op.kind == .command then (commandReason e timelines op).map fun r => (op.id, r) else none
  { reasons := baseReasons e timelines ++ commands, timelines, beacons := e.beacons }

/-- The authority analysis of a set of operations. -/
def analyze (roles : List Str) (ops : List Op) : Analysis :=
  judge roles (Lattice.Dag.topo Op.id (fun op => op.base.deps) ops)

def Analysis.reason (a : Analysis) (id : Str) : Option Reason := reasonOf a.reasons id

def Analysis.quarantined (a : Analysis) (id : Str) : Bool := (a.reason id).isSome

/-- The operations visible from a frontier, as `Lattice.state_at` takes them:
the frontier's causal slice, judged and reduced on its own. -/
def slice (ops : List Op) : Option (List Str) → List Op
  | none => ops
  | some frontier =>
    ops.filter fun op =>
      inScope (find (ops.map fun o => o.base)) ops.length frontier op.id

/-- The state a replica shows: judge the operations, then reduce them with the
quarantined ones left out. This is `Lattice.state`, and `Lattice.state_at` when
a frontier is given. -/
def state (ko : LinOrd Key) (so : LinOrd Str) (spec : List Lattice.Reduce.Kind) (roles : List Str)
    (ops : List Op) (frontier : Option (List Str)) : List Out :=
  let visible := slice ops frontier
  reduce ko so spec (visible.map fun o => o.base) (analyze roles visible).quarantined none

end Lattice.Authority
