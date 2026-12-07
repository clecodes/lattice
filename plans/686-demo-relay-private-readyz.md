# Plan 686: The public demo relay no longer serves `/readyz` to anonymous callers

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**: `git diff --stat 88d406b6..HEAD -- deploy/fly-demo fly.toml`
> If anything changed, compare the excerpts below with the live files; a mismatch is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `88d406b6`, 2026-12-06; line cites refreshed against `f22b3a17` on 2026-12-07 (PR #289 added slot-limit checks to `rehearse.sh` and a section to `RUNBOOK.md`; nothing about `/readyz` changed)

## Execution note (2026-12-07)

Executed as PR #293 (head `789b0d98`). Review of that change added three things this plan's steps
do not spell out; anyone re-executing must include them:

- Rehearsal scenario C1 compares the old and new Caddy configs, so it must assert the `/readyz`
  route change (old `reverse_proxy`, new static 404) and then exclude that route from its diff.
- Every in-VM readiness probe and every destructive `fly ssh console` command in the runbook is
  pinned with `--machine <id>`; without it `fly ssh` picks the first started machine.
- Snapshot restore and both wipe procedures require an in-VM `/readyz` 204 on the target machine
  before uncordoning, and again after.

## Why this matters

The carrier's readiness endpoint was designed for a loopback-only listener: its own module doc says
operators must restrict access. The Fly demo's Caddy site proxies it to the public internet. Each
`GET /readyz` makes every relay instance re-read its identity file and spawn an `id -u` subprocess,
and one request every five seconds keeps a full-log rehearsal running (signature re-verification
under the same lock that relay persistence takes) on a 1 GB shared-CPU machine. An anonymous caller
can therefore slow or fail real posts. After this plan the public site answers 404 for `/readyz`,
and every script that needs readiness asks from inside the container.

## Current state

- `deploy/fly-demo/Caddyfile:6-14` (the public `:8080` site):

```
:8080 {
  # Carrier health probes
  handle /livez {
    reverse_proxy 127.0.0.1:4200
  }
  handle /readyz {
    reverse_proxy 127.0.0.1:4200
  }
```

- `fly.toml:25-30`: the only Fly health check is `GET /livez`. It does not use `/readyz`.
- `apps/lattice_carrier_server/lib/lattice_carrier_server/health.ex:5-6`: "`/livez` is
  unauthenticated liveness: 200 whenever the VM answers HTTP. `/readyz` is content-free readiness:
  204 only when every manifest instance ..." The identity gate runs on every request
  (`health.ex:171-174`) and `manifest.ex:295` runs `System.cmd("id", ["-u"], ...)`.
- `deploy/fly-demo/entrypoint.sh:118` already asks readiness the right way, from inside:
  `curl -s --max-time 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:4200/readyz`.
- Callers that use the public or Caddy path today:
  - `deploy/fly-demo/rehearse.sh:126-135` (`wait_boot`: "/readyz 204 through Caddy") and the checks
    at lines 291, 393 and 475 (`check "GET /readyz" "$(code GET /readyz)" 204`).
  - `deploy/fly-demo/RUNBOOK.md:155` (`for path in /livez /readyz /demo-endpoints.json /township`)
    and `:499` ("After `/readyz` answers from inside").
- `rehearse.sh` starts with `set -euo pipefail`, uses fixed container names, and has a `code` helper
  that returns an HTTP status through Caddy. Read the helper before editing.

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Shell syntax | `bash -n deploy/fly-demo/rehearse.sh && bash -n deploy/fly-demo/entrypoint.sh` | exit 0 |
| Caddy syntax (needs Docker) | `docker run --rm -v "$PWD/deploy/fly-demo/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile` | `Valid configuration` |
| Rehearsal (needs Docker, slow) | read the usage comment at the top of `deploy/fly-demo/rehearse.sh`, then run it as documented | every `check` line passes |

## Scope

**In scope**: `deploy/fly-demo/Caddyfile`, `deploy/fly-demo/rehearse.sh`, `deploy/fly-demo/RUNBOOK.md`.

**Out of scope**: `health.ex` and any carrier server code (plan 689 covers relay liveness),
`fly.toml` (the check already uses `/livez`), `entrypoint.sh`, and any deploy to Fly. Deploying the
new image is an operator step; this plan ends at the repository.

## Git workflow

- Branch `claude/686-demo-private-readyz` from `origin/main`.
- Commit subject style: `fix(demo): ...`. Do not push or open a PR unless told.

## Steps

### Step 1: Make Caddy refuse public `/readyz`

Replace the `/readyz` block with:

```
  # Readiness is for the operator, from inside the machine (entrypoint.sh, `fly ssh console`).
  # The probe is not cached per request and takes the relay persistence lock, so it is not public.
  handle /readyz {
    respond 404
  }
```

Keep the `/livez` block unchanged.

**Verify**: the Caddy syntax command prints `Valid configuration` (skip with a note if Docker is absent).

### Step 2: Move the rehearsal's readiness checks inside the container

In `rehearse.sh`, add a helper next to `code` that returns the in-container status, using
`docker exec <container> curl -s --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:4200/readyz`
taking the container name as its first argument. There is no single container variable: `wait_boot`
receives a local `name`, and each scenario has its own (`R1`, `R3`, `R7`, `R8` and so on), so pass
the scenario's own variable at every call site and never guess the running container. Use the
helper in `wait_boot` (with `"$name"`), but keep a Caddy wait too: the entrypoint starts Caddy
last, so the internal `/readyz` can answer 204 before the public listener is up. Make the loop
return only when the internal `/readyz` is `204` **and** `"$(code GET /livez)" == "200"` through
Caddy, and update the function's comment to say so. Use the helper also in the three `check "GET /readyz" ...` lines (expected
value stays `204`). Add one new check that the public
path is closed: `check "GET /readyz (public)" "$(code GET /readyz)" 404`.

**Verify**: `bash -n deploy/fly-demo/rehearse.sh` exits 0, and
`grep -n 'code GET /readyz' deploy/fly-demo/rehearse.sh` shows only the new 404 check. `grep -n 'code GET /livez' deploy/fly-demo/rehearse.sh` shows the `wait_boot` line.

### Step 3: Update the runbook

In `RUNBOOK.md`, remove `/readyz` from the public path loop at line 153, and add the sentence:
"Readiness is asked from inside: `fly ssh console -C 'curl -s -o /dev/null -w %{http_code} http://127.0.0.1:4200/readyz'`
answers 204 when ready. The public site answers 404 for `/readyz`." Keep line 437 as it is.

**Verify**: `grep -n 'readyz' deploy/fly-demo/RUNBOOK.md` shows no instruction to fetch it from the public origin.

### Step 4: Run the rehearsal if Docker is available

**Verify**: every `check` line passes. If Docker is absent, say "rehearsal not run" in your report.

## Done criteria

- [ ] `grep -A2 'handle /readyz' deploy/fly-demo/Caddyfile` shows `respond 404` and no `reverse_proxy`
- [ ] `bash -n deploy/fly-demo/rehearse.sh` exits 0
- [ ] `grep -c 'code GET /readyz' deploy/fly-demo/rehearse.sh` prints `1`
- [ ] `git status --short` shows only the three in-scope files

## STOP conditions

- A `/readyz` check sits where no scenario container variable is in scope.
- Any other tracked file fetches `/readyz` from the public origin (`grep -rn 'readyz' scripts clients docs deploy`): list them and stop.
- A Fly check or the entrypoint turns out to depend on `/readyz` through Caddy.

## Maintenance notes

- The change takes effect on the testbed only after an operator deploys the image.
- If a public readiness signal is ever wanted, serve a cached last-known result, never the live probe.
- Related, not done here: the admission and slot endpoints have only global rate limits (recorded on ledger row 643).
