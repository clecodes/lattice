#!/usr/bin/env bash
# Plants one fault at a time in the reduction, ordering and authority models and
# checks the matching corpus catches it. Slow (one rebuild per fault), so it is not part of check.sh.
# Faults marked "equivalent" cannot change any result the reducer or the judge can reach;
# the script fails if one of those is caught, or if any other survives.
# ONLY='regex' runs just the faults whose name matches.
set -euo pipefail
cd "$(dirname "$0")/lean"

bad=0
model=""; exe=""; corpus=""; orig=$(mktemp)
restore() { if [ -n "$model" ]; then cp "$orig" "$model"; fi; }
trap 'restore; rm -f "$orig"; lake build >/dev/null 2>&1 || true' EXIT

# Choose the model file to plant faults in, and the oracle and corpus that must notice.
target() { restore; model=$1; exe=$2; corpus=$3; cp "$model" "$orig"; }

mutant() { # expectation, name, old text, new text
  if [ -n "${ONLY:-}" ] && ! grep -qE "$ONLY" <<<"$2"; then return; fi
  python3 - "$model" "$3" "$4" <<'PY'
import sys
path, old, new = sys.argv[1:]
text = open(path).read()
assert old in text, "pattern missing: " + old
open(path, "w").write(text.replace(old, new, 1))
PY
  if ! lake build "$exe" >/dev/null 2>&1; then
    echo "BUILD FAILED  $2"; bad=1
  elif ".lake/build/bin/$exe" "$corpus" >/dev/null 2>&1; then
    if [ "$1" = equivalent ]; then echo "equivalent    $2"; else echo "SURVIVED      $2"; bad=1; fi
  else
    if [ "$1" = equivalent ]; then echo "UNEXPECTEDLY CAUGHT  $2"; bad=1; else echo "caught        $2"; fi
  fi
  cp "$orig" "$model"
}

echo "== reduction"
target LatticeFormal/Reduce/Model.lean reduce_oracle ../vectors/reduce_v1.json

mutant caught "height does not grow along a dependency" \
  "| some _ => heightF f n d + 1).foldl" "| some _ => heightF f n d).foldl"
mutant caught "an absent dependency adds height" \
  "        | none => 0
        | some _ => heightF f n d + 1" \
  "        | none => 1
        | some _ => heightF f n d + 1"
mutant caught "quarantine ignored" "op.command && !quarantined op.id" "op.command"
mutant caught "frontier ignored" \
  "| some frontier => ops.filter fun op => inScope (find ops) ops.length frontier op.id" "| some _ => ops"
mutant caught "a remove never sees adds in its own operation" \
  "|| (add.2.1 == rem.2.1 && decide (add.2.2 < rem.2.2))" "|| false"
mutant caught "a remove sees later adds in its own operation" "decide (add.2.2 < rem.2.2)" "true"
mutant caught "a remove never sees ancestor adds" "(ancF c.f c.n add.2.1 rem.2.1 ||" "(false ||"
mutant caught "element ids never indexed" \
  "if insertCount field op == 1 then (op.id, none) else (op.id, some index)" "(op.id, none)"
mutant caught "element ids always indexed" \
  "if insertCount field op == 1 then (op.id, none) else (op.id, some index)" "(op.id, some index)"
mutant caught "deletes ignored" "    | .delete t => t == target" "    | .delete _ => false"
mutant caught "edits ignored" "| .edit t v => if t == target then" "| .edit t v => if false then"
mutant caught "first write in an operation wins" \
  "match (fieldEffects field op).getLast? with" "match (fieldEffects field op).head? with"
mutant caught "first edit in an operation wins" "    | _ => none).getLast?" "    | _ => none).head?"
mutant caught "edits ordered without height" \
  "| .edit t v => if t == target then some (c.height op.id, op.id, 0, v)" \
  "| .edit t v => if t == target then some (0, op.id, 0, v)"
mutant caught "inserts ordered without height" \
  "| .insert v => some (c.height op.id, op.id, e.2, v)" "| .insert v => some (0, op.id, e.2, v)"
mutant caught "writes ordered without height" \
  "| some (.write v, _) => some (c.height op.id, op.id, 0, v)" "| some (.write v, _) => some (0, op.id, 0, v)"

# Valid effects never put an add in a list field or an insert in a set field,
# and set tags are not shown, so the count's treatment of adds is unobservable.
mutant equivalent "adds not counted towards indexed ids" \
  "  | .insert _ => true
  | .add _ => true" \
  "  | .insert _ => true
  | .add _ => false"
# An absent operation has no dependencies, so nothing is reached through it.
mutant equivalent "ancestry walks through absent dependencies" \
  "(f d).isSome && (d == a || ancF f n a d)" "(d == a || ancF f n a d)"
mutant equivalent "absent frontier ids are seeds" \
  "(f s).isSome && (s == id || ancF f n id s)" "(s == id || ancF f n id s)"

echo "== canonical order"
target LatticeFormal/Dag/Topo.lean authority_oracle ../vectors/authority_v1.json
mutant caught "dependencies ignored: plain id order" \
  "(deps op).all fun d => !(rem.any fun o => id o == d)" \
  "(deps op).all fun d => !(rem.any fun o => id o == d) || true"
mutant caught "largest ready id first" \
  "(isort strOrd ((rem.filter (ready id deps rem)).map id)).head?" \
  "(isort strOrd ((rem.filter (ready id deps rem)).map id)).getLast?"

echo "== authority judge"
target LatticeFormal/Authority/Model.lean authority_oracle ../vectors/authority_v1.json
J() { mutant caught "$@"; }
J "ancestry: direct dependencies only" \
  "((dep :: (lookup acc dep).getD []) ++ set).eraseDups" "(dep :: set).eraseDups"
# Equivalent: two copies that both verify and share an id are the same delegation,
# because the id is a hash of the content that the signature check recomputes.
mutant equivalent "a later valid copy replaces the delegation" \
  "deleg := old.deleg.or (some d)" "deleg := some d"
J "a badly signed copy poisons the delegation" \
  "upsert acc d.id { old with invalid := op.id :: old.invalid }" \
  "upsert acc d.id { old with deleg := none, invalid := op.id :: old.invalid }"
J "a transfer with a bad tick still introduces its delegation" \
  "  | .transfer _ d (.ok _) => some d" "  | .transfer _ d _ => some d"
J "replica not checked on delegations" \
  "else if !d.replicaOk then .err \"wrong_replica\"" "else if false then .err \"wrong_replica\""
J "a self-issue by anyone is a root" \
  "if dc.genesis.contains d.id && d.audRoot then .ok" "if dc.genesis.contains d.id then .ok"
J "issuer need not be the audience at the root" \
  "if d.issuer != d.audience then .err \"nongenesis_root\"" "if false then .err \"nongenesis_root\""
J "succession self-issues are valid outright" \
  "else if dc.succession.contains d.id then .candidate d.id" "else if dc.succession.contains d.id then .ok"
J "attenuation: issuer need not be the parent's audience" \
  "child.issuer == parent.audience && parent.replicaOk" "parent.replicaOk"
J "attenuation: operations may widen" "subset child.ops parent.ops && " ""
J "attenuation: roles may widen" "subset child.roles parent.roles &&" "true &&"
J "attenuation: a lease may outlive its parent" "| some p, some c => decide (c ≤ p)" "| some _, some _ => true"
J "attenuation: an unleased child of a leased parent" "| some _, none => false" "| some _, none => true"
J "a child of an invalid parent is valid" "| .err _ => .err \"invalid_parent\"" "| .err _ => .ok"
J "revocation covers only the cited delegation" \
  "let ids := (e.chain d).map fun l => l.id" "let ids := [d.id]"
J "revocation ignores causality" "ids.contains r.2 && !e.c.isAnc opId r.1" "ids.contains r.2"
J "revocation applies only to later operations" \
  "ids.contains r.2 && !e.c.isAnc opId r.1" "ids.contains r.2 && e.c.isAnc r.1 opId"
# Equivalent: a valid child's lease never outlives its parent's (attenuation), so a
# beacon past any ancestor's expiry is also past the cited delegation's own.
mutant equivalent "lease: only the cited delegation's expiry counts" \
  "  (e.chain d).any fun l =>
    match l.expires with" \
  "  [d].any fun l =>
    match l.expires with"
J "lease lapses at the expiry epoch itself" "decide (b.2 > x) && !e.c.isAnc opId b.1" "decide (b.2 ≥ x) && !e.c.isAnc opId b.1"
J "lease ignores causality" "decide (b.2 > x) && !e.c.isAnc opId b.1" "decide (b.2 > x)"
J "anyone may revoke" "op.author == d.issuer || some op.author == root" "true"
J "only the issuer may revoke" "op.author == d.issuer || some op.author == root" "op.author == d.issuer"
J "only the root may revoke" "op.author == d.issuer || some op.author == root" "some op.author == root"
J "policies from a genesis not authored by its audience" \
  "intro d.id op.id &&
          op.author == d.audience then" "intro d.id op.id then"
J "first genesis fixes the policy" \
  "policies.foldl (fun a p => upsert a p.1 p.2) acc" \
  "policies.foldl (fun a p => if (lookup a p.1).isSome then a else upsert a p.1 p.2) acc"
J "root: any valid genesis audience, commitment ignored" \
  "if lookup valid d.id == some .ok && d.audRoot && intro d.id op.id then some d.audience" \
  "if d.sigOk && intro d.id op.id then some d.audience"
J "root: the last genesis wins" \
  "  ordered.findSome? fun op =>
    match op.body with
    | .genesis d _ =>
      if lookup valid d.id" \
  "  ordered.reverse.findSome? fun op =>
    match op.body with
    | .genesis d _ =>
      if lookup valid d.id"
J "beacons from anyone" \
  "if some op.author != root then (acc.1, acc.2 ++ [(op.id, \"unauthorized_beacon\")])" \
  "if false then (acc.1, acc.2 ++ [(op.id, \"unauthorized_beacon\")])"
J "beacon epochs need not increase" "| some n => prior.all fun p => decide (n > p)" "| some _ => true"
J "beacon epochs compared against all beacons, not ancestors" \
  "let prior := (acc.1.filter fun b => c.isAnc b.1 op.id).map fun b => b.2" \
  "let prior := acc.1.map fun b => b.2"
J "an equal beacon epoch is accepted" "| some n => prior.all fun p => decide (n > p)" "| some n => prior.all fun p => decide (n ≥ p)"
J "holder at an operation: latest acquire overall, not the latest it saw" \
  "(acquires.filter fun a => c.isAnc a.opId opId).getLast?" "acquires.getLast?"
J "holder at an operation: the first acquire it saw" \
  "(acquires.filter fun a => c.isAnc a.opId opId).getLast?" "(acquires.filter fun a => c.isAnc a.opId opId).head?"
J "transfer: issuer not checked" \
  "!validAt e.c (e.validOf d.id) st.acquires op.id || op.author != d.issuer ||" \
  "!validAt e.c (e.validOf d.id) st.acquires op.id ||"
J "transfer: role need not be in the delegation" \
  "op.author != d.issuer ||
      !d.roles.contains role then reject st op \"invalid_transfer\"" \
  "op.author != d.issuer then reject st op \"invalid_transfer\""
J "transfer: revocation not checked" \
  "else if e.revokedAsOf op.id d then reject st op \"revoked_capability\"
  else if holderFrom" \
  "else if holderFrom"
J "transfer: author need not hold the role at its position" \
  "else if holderFrom e.c st.acquires op.id != some op.author then
    reject st op \"transfer_not_holder\"" ""
J "transfer: concurrent transfers both win" \
  "else if st.holder != some op.author then reject st op \"double_transfer\"
  else recordAcquire st op d tick" "else recordAcquire st op d tick"
J "transfer: revocation reported before invalidity" \
  "  if !validAt e.c (e.validOf d.id) st.acquires op.id || op.author != d.issuer ||
      !d.roles.contains role then reject st op \"invalid_transfer\"
  else if e.revokedAsOf op.id d then reject st op \"revoked_capability\"" \
  "  if e.revokedAsOf op.id d then reject st op \"revoked_capability\"
  else if !validAt e.c (e.validOf d.id) st.acquires op.id || op.author != d.issuer ||
      !d.roles.contains role then reject st op \"invalid_transfer\""
J "succession: anyone may claim" \
  "if policy.successor != some op.author then reject st op \"unauthorized_succession\"" \
  "if false then reject st op \"unauthorized_succession\""
J "succession: dormancy threshold ignored" \
  "else if n < lastActive e.c st op.id + dt then reject st op \"premature_succession\"" ""
J "succession: threshold off by one" "n < lastActive e.c st op.id + dt" "n ≤ lastActive e.c st op.id + dt"
J "succession: heartbeats do not reset dormancy" \
  "++
    ((st.heartbeats.filter fun h => c.isAnc h.1 opId).map fun h => h.2)).foldl max 0" \
  ").foldl max 0"
J "succession: activity counted whether or not the claim saw it" \
  "(((st.acquires.filter fun a => c.isAnc a.opId opId).map fun a => a.tick) ++" \
  "((st.acquires.map fun a => a.tick) ++"
J "succession: a claim that missed the current acquire still wins" \
  "          if holderAcquireFrom e.c st.acquires op.id != st.acquires.getLast? then
            reject st op \"double_transfer\"
          else if n <" \
  "          if n <"
J "succession: another's self-issue accepted" \
  "!successionDeleg (e.validOf d.id) d.id || op.author != d.audience ||
      op.author != d.issuer ||" \
  "!successionDeleg (e.validOf d.id) d.id ||"
J "succession: revocation not checked" \
  "  else if e.revokedAsOf op.id d then reject st op \"revoked_capability\"
  else match lookup e.policies role with" \
  "  else match lookup e.policies role with"
J "heartbeat from anyone" "if some op.author == holderFrom e.c st.acquires op.id then" "if true then"
J "genesis by someone other than its audience acquires" \
  "else if op.author != d.audience then reject st op \"unauthorized_genesis\"" ""
J "genesis with a parent acquires" "else if d.parent.isSome then reject st op \"invalid_genesis\"
    else if op.author" "else if op.author"
J "an invalid genesis acquires" "else if e.validOf d.id != some .ok then st" ""
J "a transfer for another role enters this timeline" \
  "  | .transfer r d tick =>
    if r != role then st else" \
  "  | .transfer r d tick =>
    if false then st else"
J "candidate genesis: impostor not reported" \
  "| some (.candidate _) => if d.audRoot then none else some (op.id, \"impostor_genesis\")" \
  "| some (.candidate _) => none"
J "malformed ticks not reported" "    | .heartbeat _ .bad => true" "    | .heartbeat _ .bad => false"
J "reason precedence: first reason wins" \
  "((reasons.filter fun r => r.1 == id).getLast?).map fun r => r.2" \
  "((reasons.filter fun r => r.1 == id).head?).map fun r => r.2"
J "tombstones from anyone" "op.kind == .tombstone && some op.author != e.root" "false"
J "command: capability audience not checked" \
  "else if op.author != d.audience then some \"capability_wrong_audience\"" ""
J "command: operation need not be granted" \
  "else if !d.ops.contains op.cmd then some \"operation_not_granted\"" ""
J "command: capability need not be visible" \
  "else if !(opIds.any fun i => e.c.isAnc i op.id) then some \"capability_not_visible\"" ""
J "command: roles need not be granted" \
  "else if !subset op.rolesNeeded d.roles then some \"role_not_granted\"" ""
J "command: revocation not checked" \
  "else if e.revokedAsOf op.id d then some \"revoked_capability\"
    else if e.expiredAsOf" "else if e.expiredAsOf"
J "command: lease not checked" "else if e.expiredAsOf op.id d then some \"lease_expired\"" ""
J "command: lease reported before revocation" \
  "    else if e.revokedAsOf op.id d then some \"revoked_capability\"
    else if e.expiredAsOf op.id d then some \"lease_expired\"" \
  "    else if e.expiredAsOf op.id d then some \"lease_expired\"
    else if e.revokedAsOf op.id d then some \"revoked_capability\""
J "command: a candidate capability is valid before its claim is honored" \
  "  | some (.candidate root) => candidateActivated c acquires root opId
  | _ => false

def lastActive" \
  "  | some (.candidate _) => true
  | _ => false

def lastActive"
J "command: candidate activation ignores causality" \
  "acquires.any fun a => a.delegId == root && c.isAnc a.opId opId" "acquires.any fun a => a.delegId == root"
J "command: holder not required" \
  "if holderFrom e.c tl.acquires op.id != some op.author then some \"not_holder\"" \
  "if false then some \"not_holder\""
J "command: stale holder not detected" "else if staleHolder e.c tl op then some \"stale_holder\"" ""
J "stale holder: any later acquire counts, seen or not" \
  "| some next => !c.isAnc op.id next.opId" "| some _ => true"
J "stale holder: judged from the first matching acquire" \
  "c.isAnc a.1.opId op.id && a.1.holder == op.author).getLast?" \
  "c.isAnc a.1.opId op.id && a.1.holder == op.author).head?"
J "command: authority checked before capability" \
  "(capOk e timelines op).or (authorityOk e timelines op)" "(authorityOk e timelines op).or (capOk e timelines op)"
J "command: only the first needed role is checked" \
  "  op.rolesNeeded.findSome? fun role =>" "  (op.rolesNeeded.take 1).findSome? fun role =>"
J "command: unknown command reported as bad arity" "| .unknown => some \"unknown_command\"" "| .unknown => some \"bad_command_arity\""

exit $bad
