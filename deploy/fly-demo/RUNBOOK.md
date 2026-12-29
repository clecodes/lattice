# Fly demo testbed: demo admission and demo slots deploy and rollback runbook (rows 621/630, 623)

Demo scaffolding. This runbook enables `POST /demo/admit` on the Fly testbed app
`lattice-demo-wss`. Merging the wiring does not deploy anything; the deploy below is a separate,
operator-run step.

**What it adds.** When `DEMO_ADMISSION=1`, anyone on the internet can admit a fresh public key
to the two Treehouse routes (`treehouse_space`, `treehouse_thread`). An admitted key can read
those logs and relay signed operations into them. It gains no semantic authority: readers
quarantine its uncapable posts as `no_capability`.

**Who can read and who can withhold.**
- The testbed operator (whoever holds Fly access to `lattice-demo-wss`) can read every stored
  operation and the volume, and can withhold, drop or roll back any of them.
- Every admitted key can read both Treehouse logs. These are public demo data, not private
  conversation.

**Bounds.** None of these numbers has been measured on the Fly machine.

Held in memory and reset on every machine restart (admitted keys too):
- 32 KiB of log growth per key, measured as the exact bytes each op would add to the log
  before it is written; relays on different scoped logs at once may each spend up to the
  budget, so one key can add at most 64 KiB in all across the two Treehouse logs, and at most
  32 KiB x 18 = 576 KiB with demo slots on (two Treehouse logs plus 16 slot logs; see
  "Demo slots (row 623)" below). The 576 KiB is the budget of one demo-key row: it does not
  cover a claimant relaying as `demo-slot-root` on its own slot, which is bounded by that slot's
  ceiling (512 KiB or 500 entries);
- a 1,024-row admission table;
- 10 new keys per minute, burst 10;
- 24 h per key.

Persistent, measured from each Treehouse log on `/data`:
- Admitted keys go `read_only` when an op would take a log past 1,000 entries or 4 MiB, so
  they never pass that cutoff.
- The manifest's steward and neighbor keep relaying until 2,000 entries or 8 MiB, after which
  every relay is `read_only`. That check runs before the write, so their last op may pass the
  ceiling by its own growth.
- Only a snapshot restore (step 8) or a wipe (step 9) clears either bound.
- These are the Treehouse logs' bounds. Demo slots have their own lower limits and a hard cap
  (see "Demo slots (row 623)" below).

**What abuse can and cannot do.**
- It can exhaust admitted keys as a class: about 25 fresh keys, a few minutes at 10 per minute,
  reach the 1,000-entry cutoff, and admitted keys then stay `read_only` until an operator
  restore or wipe. The rate limits are a speed bump; the cutoff is the protection.
- It can fill the admission table for 24 h.
- Anyone holding a published persona seed (steward, neighbor or observer, served at
  `/demo-seed/steward|neighbor|observer`; every other `/demo-seed/*` path is a 404) can spend
  the reserve of every relay-enabled demo log, Township and Toolshed included, within that
  persona's grants. Plan 762's caps bound it. No root key is published: the key that signs
  genesis in the five logs and the five server keys are random, made at the first prepare and
  kept on the volume, and are never served. A published steward can hand a role it holds to
  another key and can archive the shared thread; either lasts until the next reset. It cannot
  revoke the seeded neighbor, and no published key can sign a beacon.
- Admitted keys cannot lock the steward and neighbor out of the Treehouse logs, and cannot grow
  either Treehouse log past the 1,000-entry / 4 MiB cutoff, so the volume growth from
  admission is bounded.

**Per-source and per-peer limits (row 703).** The relay learns a visitor's address from
`X-Lattice-Source`, which Caddy sets on every proxy to the admit port and the carrier ports,
replacing anything the client sent. On Fly the value is `Fly-Client-IP`. IPv6 is counted by /64.
A missing or unreadable value puts the request in one shared `unknown` bucket. None of these is
measured on the Fly machine.

| Bound | Default | Refusal |
|---|---|---|
| New keys per source | 8 at once, refilled at 8 per minute | 429 `rate_limited` with `retry-after` |
| Live keys per source | 48 | 429 `rate_limited` with `retry-after` |
| New slot claims per source | 4 per hour | 429 `rate_limited` with `retry-after` |
| Slots held per source | 6, kept across restarts | 503 `full` |
| Authenticated connections per peer | 32 | `unavailable` |
| Authenticated connections per source, across logs | 64 | `unavailable` |
| Holder reads per peer, across sockets | 16,384, refilled at 800 a second | `rate_limited` |

These limits are on because the entrypoint sets the source header. A relay started without it keeps
only the global bounds, unless it sets a limit itself.

A peer is a demo key across all logs, or, for a manifest persona, one log, persona and source.
The global bounds below still apply. Admit and claim rate buckets are held in memory. A group
start takes 2 admits and 2 claims on the starting phone and 1 admit per joining phone, so more
than 8 phones behind one address are admitted over about a minute, and one address can start 3
groups until a slot reset.

Check after a deploy that the address header is not client controlled (operator only, not run).
On an idle relay, send 9 admits with fresh keys within a few seconds, each with a different
made-up `Fly-Client-IP` header. The 9th must answer 429. A 200 means the client controls the
value: keep slots off.

```sh
for n in 1 2 3 4 5 6 7 8 9; do
  curl -s -o /dev/null -w "%{http_code}\n" -X POST -H 'content-type: application/json' \
    -H "Fly-Client-IP: 198.51.100.$n" \
    -d "{\"pubkey\":\"$(head -c 32 /dev/urandom | base64)\"}" \
    https://lattice-demo-wss.fly.dev/demo/admit
done
```

**Evidence tier.** The rehearsal below runs the real images in local Docker containers. That
is Simulator-tier evidence of the wiring and log compatibility, not a Fly run. It runs arm64
on a Mac, while Fly runs amd64, so the amd64 build is first exercised by step 2.

Fixed values:
- admit listener: `127.0.0.1:4210` inside the VM, reached only through Caddy at `/demo/admit`;
- Caddy body limit: 256 bytes;
- only `entrypoint.sh` and the `Caddyfile` read `DEMO_ADMISSION`. An exact `1` turns admission
  on; `0`, empty or unset turns it off; any other value logs a warning and stays off.

Expected `POST /demo/admit` answers by image:

| Image / setting | Answer |
|---|---|
| New image, `DEMO_ADMISSION=1` | 200 JSON with `realm: demo-key-…` (400 bad key, 413 over 256 B) |
| New image, admission off | 404 |
| Today's live image, or after a rollback | 405 (the SPA catch-all) |

Clients must treat 404, 405 and any non-JSON reply as "no demo admission".

## 0. Pre-flight (read-only on Fly)

1. `deploy/fly-demo/rehearse.sh` must end with `REHEARSAL OK`. It needs Docker; on macOS run
   `open -a Docker` first if `docker info` fails.
2. Record the current state:

   ```sh
   fly status -a lattice-demo-wss
   fly volumes list -a lattice-demo-wss
   fly releases -a lattice-demo-wss --image
   ```

   Expected (checked 2026-11-30):

   | Item | Expected value |
   |---|---|
   | Image | `registry.fly.io/lattice-demo-wss:deployment-01M872JPSH4SGMSFTRFWZFR3RQ` (release v1) |
   | Volume | `vol_vly3o1jlg856jxp4` (`lattice_demo_data`, 1 GB, encrypted) |
   | Machine | `85762e9f022508` (iad) |

3. Record the log sizes and op counts with this read-only in-VM one-liner. The rehearsal runs
   the same Elixir line.

   ```sh
   fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C "elixir -e 'for p <- Enum.sort(Path.wildcard(~S(/data/demo_ecosystem/logs/*.log))), do: (({:lattice_log_dump_v1, l} = :erlang.binary_to_term(File.read!(p))); IO.inspect({Path.basename(p), File.stat!(p).size, map_size(l.ops), length(l.quarantine)}))'"
   ```

   Each line is `{log, bytes, ops, quarantined}`. On 2026-11-30 it printed:

   ```
   {"toolshed_shed.log", 4129, 6, 0}
   {"toolshed_tool.log", 3039, 4, 0}
   {"township_matter.log", 5296, 8, 0}
   {"treehouse_space.log", 4560, 5, 0}
   {"treehouse_thread.log", 7628, 10, 0}
   ```

4. Optional: the deploy ships every commit since the live image (`91f68015a`), core and server
   changes included, not just this wiring. Fetch the five logs and rehearse with them. Since
   row 763 the new image refuses that volume and the reset replaces its logs, so the rehearsal
   only restores them onto the old image's volume and prints their op counts; it no longer
   reads them with the new core. The logs are public demo data. Never fetch `identities/`.

   ```sh
   mkdir -p /tmp/live-logs && cd /tmp/live-logs
   for log in treehouse_space treehouse_thread township_matter toolshed_shed toolshed_tool; do
     fly ssh sftp get -a lattice-demo-wss "/data/demo_ecosystem/logs/${log}.log" "${log}.log"
   done
   cd - && deploy/fly-demo/rehearse.sh --live-logs /tmp/live-logs
   ```

## 1. Snapshot

Re-run the step 0 op-count one-liner immediately before the snapshot and record its output as
the snapshot's floor. Writers are not paused, so an op relayed between the count and the snapshot
can be in the snapshot too: the logs are append-only, so the snapshot holds at least these counts
per replica, never fewer. Step 8 checks a restore against that floor, not for equality.

```sh
fly volumes snapshots create vol_vly3o1jlg856jxp4 -a lattice-demo-wss
fly volumes snapshots list vol_vly3o1jlg856jxp4 -a lattice-demo-wss
```

Record the new snapshot id.

## 2. Build without releasing

```sh
fly deploy -a lattice-demo-wss --build-only --push
```

Record the pushed image ref (`registry.fly.io/lattice-demo-wss:deployment-…`). This is the first
amd64 build of the new image.

## 3. Deploy that exact image

```sh
fly deploy -a lattice-demo-wss --image <new ref>
```

Expect a short outage: one volume means one machine. `fly.toml` sets `DEMO_ADMISSION = "1"`.

**The first deploy of the row 763 image does not use this command.** The volume then holds the old
fixture, which the new image refuses, so this command leaves the machine down. Use section 10: it
gives the deploy command with `DEMO_FIXTURE_RESET_TOKEN` and its own checks. Every later deploy
uses the command above.

## 4. Health checks

```sh
for path in /livez /demo-endpoints.json /township; do
  printf '%s ' "$path"; curl -s -o /dev/null -w '%{http_code}\n' "https://lattice-demo-wss.fly.dev${path}"
done
```

Expect 200, 200, 200.

Readiness is asked from inside, never from the public origin. Name the machine that serves
public traffic (`85762e9f022508`, or the new id after a restore): without `--machine`, `fly ssh`
picks the first started machine, which can be a cordoned clone left by an interrupted restore.

```sh
fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C 'curl -s --max-time 15 -o /dev/null -w %{http_code} http://127.0.0.1:4200/readyz'
```

Expect 204. The public site answers 404 for `/readyz` (row 686). Confirm the new Caddy config is
live; this request never reaches the carrier on the new image:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://lattice-demo-wss.fly.dev/readyz
```

Expect 404. A 204 means the image still proxies readiness publicly: the deploy did not take.

- `fly logs -a lattice-demo-wss` shows these lines:
  - "Demo admission ON";
  - "Demo admit listener ready".
- `fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C 'cat /data/demo_ecosystem/.prepared.json'` shows
  `"keys":"random"` and the `reset_token` of the latest reset (`null` only if the fixture was never
  reset under a token; a deploy without a token keeps the one already recorded).
- Re-run the op-count one-liner from step 0. Every count must be at least step 0's: the logs
  are append-only and public writers are live, so a higher count is a relayed op, not a fault.
  A lower count, or a quarantined count that grew, is a fault. This comparison does not apply to a
  deploy that resets the fixture (section 10): the reset replaces every log, so the counts start
  again from the seeded ops and section 10's checks take its place.

## 5. Admit smoke with a throwaway key

This smoke writes no relay log (`--no-post`), but it is not read-only: it admits one fresh
disposable key, which holds one admission row and its share of the admission capacity until the
row expires or the relay restarts. Do not loop it. It runs in the VM over loopback, through Caddy,
on the serving machine (`85762e9f022508`, or the new id after a restore):

```sh
fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C "setpriv --reuid=1000 --regid=1000 --clear-groups -- sh -c 'cd /app && HOME=/home/lattice MIX_ENV=prod SECRET_KEY_BASE=\$(openssl rand -hex 48) LIVE_VIEW_SIGNING_SALT=\$(openssl rand -hex 16) mix run --no-compile --no-start scripts/demo_admit_smoke.exs --dir /data/demo_ecosystem --admit-url http://127.0.0.1:8080/demo/admit --routes-origin http://127.0.0.1:8080 --no-post'"
```

`config/runtime.exs` requires `SECRET_KEY_BASE` and `LIVE_VIEW_SIGNING_SALT` under `MIX_ENV=prod`.
The smoke starts no endpoint, so the command passes throwaway values generated in the VM (the
`\$` keeps the laptop shell from expanding them).

It must print `ADMITTED demo-key-…`, the SPACE and THREAD frontier lines, and the pulled counts.
The live fixture's routes are `wss://` (hosted), so the smoke refuses to post (exit 64) unless
`--no-post` is given.

A public check from the laptop, with a fresh disposable key:

```sh
curl -s -X POST -H 'content-type: application/json' \
  -d "{\"pubkey\":\"$(head -c 32 /dev/urandom | base64)\"}" \
  https://lattice-demo-wss.fly.dev/demo/admit
```

It returns 200 with a `demo-key-…` realm. Do not post to the shared thread without the
operator's go-ahead.

## 6. Rollback

```sh
fly deploy -a lattice-demo-wss \
  --image registry.fly.io/lattice-demo-wss:deployment-01M872JPSH4SGMSFTRFWZFR3RQ \
  -e DEMO_ADMISSION=0
```

This can run from any checkout:
- the old entrypoint ignores the variable;
- the old image does not serve `/demo/admit`, so it answers 405;
- the rest of `fly.toml` is byte-identical to `91f68015a`.

Rollback reopens public readiness: the pinned image's Caddy proxies `/readyz` to the carrier on
port 4200, whatever `DEMO_ADMISSION` says, so anonymous callers can again trigger the full
readiness probe (row 686). Treat the rollback as temporary and redeploy an image built from row
686 or later once the fault is fixed.

**After the row 763 reset this rollback is not supported.** The reset (section 10) regenerates
every key and replica id and removes the demo slots. The pinned old image's prepare script does
nothing when `manifest.json` and `demo-endpoints.json` exist (read from `91f68015a`, not run), so
it probably starts on the regenerated fixture; but its Caddyfile has no steward route, so the
starter's default persona does not load, and it has none of the caps of plan 762. On an empty
volume it would instead recreate the old fixture, whose keys are computed from public strings,
and publish the root key again. Never run the old image on an empty volume or on a snapshot taken
before the reset. If the new image must come down, fix forward, or use the off switches (section 7
and the slots switch).

The rehearsal's R6 boots the old image on the regenerated volume and checks that, whether it starts
or stops, it changes no log, writes no founder seed and serves none.

Rollback does not undo ops that admitted keys relayed: they stay in the logs. To remove them,
restore the step 1 snapshot (step 8).

## 7. Off switch without a rollback

```sh
fly deploy -a lattice-demo-wss --image <new ref> -e DEMO_ADMISSION=0
```

Afterwards `/demo/admit` answers 404, and admitted keys are unauthenticated when they
reconnect.

The `-e` override is temporary. A later plain `fly deploy` from `fly.toml` turns admission back
on, so also commit `DEMO_ADMISSION = "0"` to `fly.toml`.

## 8. Snapshot restore (operator only, not rehearsed)

```sh
fly volumes create lattice_demo_data --snapshot-id <id> -r iad -s 1 -a lattice-demo-wss
```

A Fly machine keeps the volume it was created with, so the restored volume cannot be swapped
onto machine `85762e9f022508`. Replace the machine instead.

1. Fence the old machine. `fly.toml` sets `auto_start_machines = true`, so a stopped machine
   alone is not enough: the next public request would start it again on the old volume, and
   anything it acknowledged would vanish with that volume. Cordon it first so Fly Proxy neither
   routes to it nor starts it, then stop it and confirm it stays stopped:

   ```sh
   fly machine cordon 85762e9f022508 -a lattice-demo-wss
   fly machine stop 85762e9f022508 -a lattice-demo-wss
   fly machine status 85762e9f022508 -a lattice-demo-wss
   ```

2. Count the restored volume before anything can serve it. Run a throwaway inspector on it with
   no `--port`, so it has no services and Fly Proxy never routes to it, and with `sleep` as its
   entrypoint, so no relay starts and nothing can write:

   ```sh
   fly machine run <old machine image> --volume <new volume id>:/data --entrypoint sleep -r iad --restart no -a lattice-demo-wss inf
   fly machine status <inspector id> -a lattice-demo-wss
   ```

   `<old machine image>` is the Image line of `fly machine status 85762e9f022508`, so the
   inspector has the same Elixir. `fly machine status` must list no services for the inspector. Re-run the step 0 op-count
   one-liner with `--machine <inspector id>` in place of `--machine 85762e9f022508`. These are the
   snapshot's exact counts: each must be at least the step 1 floor, and they are the counts the
   restore is judged by. Then free the volume:

   ```sh
   fly machine destroy <inspector id> --force -a lattice-demo-wss
   ```

3. Clone the old machine onto the restored volume, record the new machine id, and cordon it at
   once (a clone may or may not carry the cordon over; cordoning a cordoned machine changes
   nothing), then confirm the status says so:

   ```sh
   fly machine clone 85762e9f022508 --attach-volume <new volume id>:/data -r iad -a lattice-demo-wss
   fly machine cordon <new machine id> -a lattice-demo-wss
   fly machine status <new machine id> -a lattice-demo-wss
   ```

   The clone runs the old machine's image: the new image after step 3, the pre-admission image
   after step 6. The volume's contents were checked in step 2, before the clone existed, so what
   is left to check on the clone is only its image and admission mode, which a write cannot
   change. The clone can still answer for the seconds before its cordon lands; with the old
   machine fenced, an op it accepts then is a real post-restore write on the checked log, and it
   shows up below as a count above step 2's.

4. Validate the new machine from inside, naming it on every command so nothing lands on the old
   machine. Two volumes now share the name `lattice_demo_data`; `fly volumes list` must show the
   restored volume attached to the new machine.
   - Re-run the step 0 op-count one-liner with `--machine <new machine id>`. Every count must be
     at least step 2's; a higher count is a write from the window above.
   - Ask readiness from inside the new machine; the public loop cannot see it (row 686):

     ```sh
     fly ssh console -a lattice-demo-wss --machine <new machine id> -C 'curl -s --max-time 15 -o /dev/null -w %{http_code} http://127.0.0.1:4200/readyz'
     ```

     It must answer 204 on either image; on 204, continue with the restored clone. If the probe
     does not print 204 (503 when a log is not writable), the restore stops here: do not
     uncordon, and keep both volumes until you know which history is newest. Destroy neither the
     clone nor its volume. The old machine is fenced and its volume is the snapshot's predecessor,
     but the clone may have answered for the seconds before its cordon landed. Connections opened
     before the cordon stay up until a restart, so a write can still land after a count is read.
     Restart the clone first, and keep it cordoned until the decision is made:

     ```sh
     fly machine restart <new machine id> -a lattice-demo-wss
     ```

     Then re-run the step 0 op-count one-liner with `--machine <new machine id>` and compare it
     with step 2's counts, which are the snapshot's exact counts:
     - Every count equals step 2's: no accepted op shows in the clone's main logs. The one-liner
       reads only `logs/*.log`, not slot state, so this says nothing about demo slots. If
       `DEMO_SLOTS=1` is set on this deployment, a slot claim or slot write on the clone is
       invisible to it: treat the clone as possibly having served (below). Only with demo slots
       off and every count equal to step 2's, resume on the old machine.
     - Any count above step 2's: the clone served, and returning traffic to the old volume would
       drop what it acknowledged.
     - The one-liner cannot run: the runbook has no other reliable check for writes (the logs
       are not one), so treat the clone as having served.

     If the clone served, possibly served, or you cannot tell, do not return traffic to the old
     volume. Keep the app cordoned, preserve the clone's volume as the newest history, and stop
     for the maintainer.
   - The checks that depend on the image:

     | Clone runs | Check |
     |---|---|
     | New image (after step 3) | `fly logs -a lattice-demo-wss --machine <new machine id>` shows "Demo admission ON" or "Demo admission off." as set; `.prepared.json` exists and says `"keys":"random"` (a snapshot from before the row 763 reset holds the old fixture, which the new image refuses without a reset token; section 10); run the step 5 in-VM smoke with `--machine <new machine id>` if admission is on. |
     | Pre-admission image (after step 6) | No admission lines, no marker check and no step 5 smoke: that image has neither the smoke script nor the admit endpoint, and a pre-deploy snapshot has no `.prepared.json`. The op counts are the whole check. |

5. Let the new machine serve: this uncordon is the cutover:

   ```sh
   fly machine uncordon <new machine id> -a lattice-demo-wss
   ```

   Then run the step 4 public health loop (expect 200, 200, 200) and the public
   `POST /demo/admit` check. Its answer must match the image table at the top: 200 or 404 on the
   new image, 405 on the pre-admission image. With the old machine cordoned, every public answer
   comes from the new machine. Re-run the in-VM readiness command from step 4 of this section,
   with `--machine <new machine id>`: it must still answer 204. If it does not, the clone is
   already serving public traffic: cordon it again first
   (`fly machine cordon <new machine id> -a lattice-demo-wss`), then stop, and use the step 4
   recovery note to decide which volume to keep, since the clone has by now served. Do not go on
   to step 6.

6. Only then destroy the old machine and then the old volume:

   ```sh
   fly machine destroy 85762e9f022508 -a lattice-demo-wss
   fly volumes destroy vol_vly3o1jlg856jxp4 -a lattice-demo-wss
   ```

The machine and volume ids in this runbook then change; record the new ones from
`fly status` and `fly volumes list`.

A snapshot taken before the row 763 reset holds the old fixture, whose keys are computed from
public strings. The new image refuses it without a reset token, and restoring it brings back keys
anyone can compute, the old root included. Restore such a snapshot only to read its logs, never to
serve, and deploy with a new `DEMO_FIXTURE_RESET_TOKEN` (section 10) right after.

## 9. Wipe and reset (operator only, not rehearsed)

The brief this row was built from points the wipe at an earlier brief that is not in this
repository, so this procedure is written fresh for this runbook and has not been rehearsed.

A wipe is a reset. The prepare script makes the root key, the five server keys and the three
persona seeds at random, so after a wipe every `peer_pubkey`, every replica id and every demo
seed is new, and the demo slots are gone with the directory. A client or phone that holds a
group or routes from the old fixture cannot connect: it must fetch `/demo-endpoints.json` and
the persona seed again. Ops relayed since the last prepare are gone. (The same reset happens
without `ssh` when the image is deployed with a new `DEMO_FIXTURE_RESET_TOKEN`; section 10.)

If a first boot was interrupted between writing the identities and writing the completion marker,
the directory holds fixture files but no marker and the prepare script refuses it. The recovery is
this reset procedure: remove `/data/demo_ecosystem` (step 3) or deploy with a new reset token.
`--reset` on a partly written directory also works from a shell: it accepts a directory whose every
entry is one the fixture writes, and refuses one that holds anything else.

With demo slots on, turn them off between step 2 and step 3: run steps 3 and 4 of the slot-only
reset under "Demo slots (row 623)" below, then use the machine id read there in steps 3 and 4
here. Never remove the directory while the slot owner and slot listeners run. Turn slots back on
only after the fixture is back: once step 4 answers 204, run steps 6 and 7 of that reset. This
slots-off form is not rehearsed.

1. Take a snapshot (step 1). Ops relayed after it are lost with the wipe, as intended.
2. Fence the machine from public routing before touching its state, so no new client reaches a
   relay whose fixture is being removed, and an interruption before step 4 leaves nothing public
   serving against missing state. Note the image it runs (the Image line of the status); with
   demo slots on, the deploys below need it:

   ```sh
   fly machine cordon 85762e9f022508 -a lattice-demo-wss
   fly machine status 85762e9f022508 -a lattice-demo-wss
   ```

   Connections already open stay up until the restart; anything they write after this point is
   discarded with the fixture.
3. Remove the fixture and restart at once, on the machine just cordoned (`85762e9f022508`, or
   the new id after a restore): without `--machine`, `fly ssh` could delete a started clone's
   data instead. This also removes every demo slot
   (`/data/demo_ecosystem/slots`): their claims, transport identities and logs. To reset the
   slots only, see "Demo slots (row 623)" below.

   ```sh
   fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C 'rm -rf /data/demo_ecosystem'
   fly machine restart 85762e9f022508 -a lattice-demo-wss
   ```

   The entrypoint then prepares a fresh fixture with new random keys and writes its completion
   marker.
4. Check the fresh fixture from inside (the step 0 op-count one-liner, with the same
   `--machine`, shows only the fixture's
   initial ops; `fly logs` shows the prepare and the relay start), then ask readiness from inside
   the machine; the public loop cannot see it (row 686):

   ```sh
   fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C 'curl -s --max-time 15 -o /dev/null -w %{http_code} http://127.0.0.1:4200/readyz'
   ```

   It must answer 204. Any other answer (503 when a log is not writable) means the wipe did not
   leave a serving relay: keep the machine cordoned and do not go on. Only after the 204, return
   the machine to public routing and run the step 4 public health loop (expect 200, 200, 200).
   If slots were on before the wipe, do not run the uncordon below: run steps 6 and 7 of the
   slot-only reset instead, then the health loop.

   ```sh
   fly machine uncordon 85762e9f022508 -a lattice-demo-wss
   ```

   Then re-run the in-VM readiness command above: it must still answer 204. On any other
   answer, cordon the machine again (`fly machine cordon 85762e9f022508 -a lattice-demo-wss`)
   before you stop, because Fly only monitors `/livez` and will keep routing to it.

## 10. Deploy order for the row 763 reset (operator only, not rehearsed on Fly)

The new image refuses the old fixture, and a machine that does not boot cannot be reached with
`fly ssh`, so the reset cannot follow the deploy. It runs at the first boot of the new image,
requested by a new `DEMO_FIXTURE_RESET_TOKEN`. The prepare script regenerates the fixture once
per token, records the token in the marker, and keeps the fixture on every later boot with the
same token or none. A crash mid-reset leaves no marker, so the next boot under the same token
repeats or finishes the reset.

1. Rehearsal: `deploy/fly-demo/rehearse.sh` ends with `REHEARSAL OK` (section 0; needs Docker).
   R3 (old volume refused, then reset under a token) and R9 (in-image fixture check and publication
   refresh) are the only coverage of the token reset on a real old-image volume. On the first run,
   watch R9: it runs the refresh with `mix run --no-compile` (no `--no-start`) inside the running R8
   container, so if the image sets `PHX_SERVER` the started apps could collide with the live listeners.
2. Snapshot (section 1). It holds derivable keys: keep it to read, never to serve.
3. Record the five current `peer_pubkey` values:
   `curl -s https://lattice-demo-wss.fly.dev/demo-endpoints.json | jq -c '[.endpoints[].peer_pubkey]'`.
4. List the fixture directory on the serving machine, before the deploy, while it can still be
   reached:

   ```sh
   fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C 'ls -A /data/demo_ecosystem'
   ```

   The reset deletes the directory only when it recognizes every entry, and refuses it untouched
   otherwise, which leaves the new machine down and out of reach of `fly ssh`. Every name listed
   must be one of: `manifest.json`, `demo-endpoints.json`, `identities`, `logs`, `public_seeds`,
   `slots` (a directory), `.prepared.json`, `manifest.json.tmp`, `demo-endpoints.json.tmp`, or a
   file named `treehouse-routes-<name>.json` or `township-pairing-<name>.json`. If anything else
   is there, stop: move it out of the directory (it is in the snapshot) and list again.
5. Deploy with a token nobody used before, for example the date and time. The marker remembers
   only the latest token, so a token used for an earlier reset regenerates the fixture again and
   discards everything relayed since. `-e` lasts for that deploy only; a later plain `fly deploy`
   has no token, which keeps the fixture:

   ```sh
   fly deploy -a lattice-demo-wss --image <new ref> -e DEMO_FIXTURE_RESET_TOKEN=<new value>
   ```

6. Checks, in this order. Stop at the first that fails.
   - `/livez` answers 200 (section 4 loop), and the in-VM `/readyz` answers 204.
   - `/demo-seed/founder` answers 404 (not 200 with the SPA page); `/demo-seed/steward`,
     `/demo-seed/neighbor` and `/demo-seed/observer` answer 200.
   - `/demo-endpoints.json` holds no filesystem path (no `manifest_path` or `seed_file` field and no
     string starting with `/data`) and five `peer_pubkey` values that all differ from step 3.
   - The marker shows the new token and `"keys":"random"` (section 4).
   - The in-VM fixture check prints `DEMO_FIXTURE_CHECK OK`. It is read-only and prints no key:

     ```sh
     fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C "setpriv --reuid=1000 --regid=1000 --clear-groups -- sh -c 'cd /app && HOME=/home/lattice MIX_ENV=prod SECRET_KEY_BASE=\$(openssl rand -hex 48) LIVE_VIEW_SIGNING_SALT=\$(openssl rand -hex 16) mix run --no-compile --no-start scripts/demo_fixture_check.exs --dir /data/demo_ecosystem --require-exports'"
     ```

     It checks that the marker says random keys; that every log has one root, the key in
     `identities/root.seed`, and every replica id is bound to it; that the root is in no peer list,
     relay list or export and is not a persona or a server key; that each export is exactly its
     identity file; that each persona key matches the grants in the logs (the steward holds a role
     in every log, the observer none); that no seeded op is quarantined; and that the endpoint file
     holds no path.
   - Plan 762's cap check passes on all five instances.
   - Then the starter and mobile smokes (their own docs); never against another host.
7. A phone or browser profile that holds a group or routes from the old fixture cannot connect
   until it fetches the endpoint file and the persona seed again. That is expected.

Rollback is not supported after the reset (section 6).

## Relay limits

Every relay-enabled log has these limits (`LatticeCarrierServer.RelayBounds`). Configuration
(`:relay_limits`) can only lower the per-log ones.

| Limit | Value | Refusal on the socket |
|---|---|---|
| One operation, as its JSON frame | 63,450 bytes | `malformed` |
| Stored log file | 16,777,216 bytes (16 MiB) | `log_full` |
| Wire bytes a pull serves | 31,728,500 | `log_full` |
| Entries (operations plus quarantine entries) | 4,000 | `log_full` |
| Quarantine entries | 64 | `malformed` |

The demo ceilings and admitted cutoffs below are lower, are checked first, and answer
`read_only`, so a full demo log or slot does not say `log_full`. `read_only` also answers a key
with no relay right and a log blocked by a stored operation too large to serve. A log that
answers `log_full` has no in-place repair (row 774). Clients author no operation over the frame
limit, except one that takes something away (a tombstone, revocation, role handover or claim,
beacon, invitation, member, neighbour, listing or content removal, a catalog key replacement,
a leave, lock, archive or close, or a custody handoff) and the two fixed-size inbox receipts
(delivered, and answered without a result, for a ref of at most 256 bytes; the registry ignores
a request with any other ref): those, in their usual form and citing at most one delegation id
as cap, are authored whatever their size, take local effect, and the relay may refuse them.

## Demo slots (row 623)

Demo scaffolding, server half only. A labelled pool of 16 demo slots lets a phone holding a
demo-admitted key start its own bounded Treehouse Space or Thread on the testbed. No mobile
client uses it yet.

**Switch.** `DEMO_SLOTS` is parsed exactly like `DEMO_ADMISSION`: only an exact `1` turns it
on, any other value logs a warning and stays off, and `DEMO_SLOTS=1` with admission off logs
`DEMO_SLOTS=1 needs DEMO_ADMISSION=1; demo slots stay off.` `fly.toml` does not set it, so a
plain deploy leaves slots off. When it is on, the entrypoint passes `--slots-dir
/data/demo_ecosystem/slots --slot-base-port 4220` (plus `--slot-public-origin` when the public
origin is known) and logs `Demo slots ON`.

**Endpoint.** `POST /demo/slots/claim` with `{"genesis": <carrier op frame>}`: the genesis of a
bounded Space or Thread whose replica id commits to the author's key, signed by that key, and
that key must already be admitted through `/demo/admit`. Caddy limits the body to 8 KiB and
routes each slot at `/ws/slot/01` .. `/ws/slot/16` to `127.0.0.1:4221` .. `4236`. A 200 reply
is `{scaffolding: "demo", slot, product, replica, url, peer_realm, peer_pubkey, root_realm:
"demo-slot-root", ends_at}`; the claimant then dials the slot's `url` as `demo-slot-root`.
`ends_at` is a unix time in seconds.

`GET /demo/slots/lease?slot=N&peer=<key>` tells a phone whether the slot it knows is still open.
`<key>` is the `peer_pubkey` it dials, in URL-safe base64. The reply is `{scaffolding: "demo",
slot, state: "open", ends_at}` or `{scaffolding: "demo", slot, state: "ended"}`; 400 for a
malformed query, 503 `unavailable` for a claimed slot that did not start (whichever key asks, until its 7 days are over) or a relay too busy to
answer, 404 with slots off. An image without this route answers 200 with the web app's HTML, so
a client must take anything but this JSON as "unknown", never as ended. A slot that crashed after it started still answers `open`. `ended`
means the slot is free, due, or running under another key, so it is also the answer after a
slot-only reset. No mobile client asks yet.

| Image / setting | `POST /demo/slots/claim` answers |
|---|---|
| New image, `DEMO_ADMISSION=1 DEMO_SLOTS=1` | 200 JSON; 400 `malformed`, `bad_genesis`, `not_bound` or `unsupported_family`; 403 `not_admitted`; 409 `key_claimed` or `replica_claimed`; 413 over 8 KiB; 429 `rate_limited` with `retry-after`; 503 `full` or `unavailable` |
| New image, slots off | 404 (and 404 on every `/ws/slot/NN`) |
| Today's live image, or after a rollback | 405 (the SPA catch-all) |

**Bounds** (configuration may only lower them; none measured on the Fly machine):
- 16 slots, one loopback listener each.
- A slot ends 7 days after its claim, in use or not (row 819, D-1043). The relay stops the
  slot, deletes its directory (transport identity and log, with no copy kept) and drops its entry
  from `slots/claims.json`; it prints `DEMO_SLOT_ENDED NN`. Anyone may claim the slot next. The
  claim time is wall-clock time in `claims.json`, so a restart does not extend it, and a slot
  that ran out while the relay was off ends at boot. An entry with no claim time (written by an
  older image) or a future one gets a full 7 days from that boot. If the files cannot be deleted
  (`demo slot NN not cleared`), the slot stays claimed and down, and the relay tries again after
  a minute. The relay trusts the machine clock at boot: a clock far ahead then ends every
  slot that has a claim time, and the logs cannot be recovered; a clock behind rewrites later claim
  times to its own, so those slots end early after the next correct boot. A clock change while it
  runs has no effect until the next boot. If the claim times cannot be written at boot (`demo slots
  claim times not written`) and no later claim or end writes them, the next boot starts those
  leases again. An older image rolled back onto the volume does not end slots.
- One claim per key, recorded in `slots/claims.json`, so it survives restarts. A repeat claim
  of the same replica by the same key returns the same slot.
- 6 new claims per hour, bucket starts full (held in memory, so a restart refills it), and per
  source 4 per hour and 6 held slots (row 703, above).
- Each slot log has its own, lower limits (row 642): a ceiling of 512 KiB or 500 entries,
  whichever comes first, and an admitted cutoff of 256 KiB or 250 entries (always at most half
  the ceiling). The per-key budget (32 KiB) is the one shared with the Treehouse logs. Each
  effective slot limit is the smaller of the slot limit and the Treehouse limit, so lowering
  the shared limits also lowers the slots. The claimant is in the manifest-realm class and
  keeps the reserve; every other key must be admitted.
- On a slot the ceiling is a hard cap for every key, the claimant included: before the write
  the relay measures the exact bytes and entries the log would hold after the op, and refuses
  `read_only` when that would pass the ceiling. A claim whose empty log would already pass it
  answers 503 and writes nothing. A boot that finds a claimed slot log above the effective
  ceiling is refused (`slot_log_exceeds_ceiling`) with every file left as it is, so a running
  relay never holds a slot log above 512 KiB / 500 entries. The admitted cutoff is enforced
  the same way as the ceiling on relays.
- Upgrading from the row 623 image: its slots had the 8 MiB / 2,000-entry Treehouse ceiling,
  so any slot log already above 512 KiB / 500 entries refuses the new boot. Take a snapshot
  and do the slot-only reset below before the upgrade (or turn `DEMO_SLOTS` off).
- Worst-case volume: all slot files together are at most about 8.13 MiB at rest (8,524,800 B:
  16 logs at the ceiling, their identities and `claims.json`) and about 16.3 MiB at peak
  (17,048,576 B: plus one temp or crash orphan log per slot and the `claims.json` temp; every
  boot removes orphaned `claims.json` temps before serving a claim, so crashes do not pile
  them up, and removes every slot directory above the configured slot count, so a claim that
  crashed before `claims.json` recorded it does not sit outside a lowered slot count). The
  relay prints both as `DEMO_SLOT_LIMITS ceiling=524288B/500 cutoff=262144B/250
  pool_at_rest=8524800B pool_peak=17048576B` just before `DEMO_SLOTS_READY`. Add the 2
  Treehouse logs at 2 x (8 MiB + one op), on the 1 GB volume.
- Rewrite cost, local macOS, not Fly: one more relay through the real holder took a median of
  91 to 106 ms (max 268 ms) on a 522,302 B / 500-entry slot log and a median of 100 to 115 ms
  (max 141 ms) on an 8,356,180 B / 1,999-entry Treehouse-shaped log, over four runs on a
  laptop whose load average was above 200. The persistence deadline that fences a holder is
  4 s. The Fly figure is not measured.
- One source holds at most 6 slots. Claimants at three or more addresses fill all 16 slots in
  under 3 hours (6 claims per hour in all). The limits slow this; the slots end after 7 days,
  and earlier recovery is the slot-only reset below.

**What an abuser can and cannot do to a slot.**

It can:
- Cut off joiners on every slot in about a minute. Through the documented budget race one key
  spends up to 32 KiB on every scoped log at once, so 8 fresh keys (within one address's burst
  of 8) reach the 256 KiB cutoff on all 16 slots. Joiners then stay `read_only` until the
  reset.
- From three or more addresses, be the root of all 16 slots (6 per address, 6 claims per hour
  in all) and fill each to its 512 KiB hard cap. The pool bound above is therefore what such an
  abuser can reach.
- Fill its own slot to the cap, after which that slot is `read_only` for everyone.
- Slow the pool for everyone with requests: `/demo/slots/lease` has no rate limit, and one process
  answers every claim and lease question. While that process ends a slot on slow storage, claims
  wait and lease questions answer 503 after 5 seconds.
- Claim a slot again as soon as its own ends. The 7 days bound how old a slot can get, not how
  long one person can keep holding one.
- Possibly fence slots. Locally (macOS, load average above 200, not Fly), filling all 16 slots
  at once from empty with about 40 KB ops to the 512 KiB cap made some relays pass the 4 s
  persistence deadline (`persistence_timeout`) in each of three runs; such a slot then answers
  `unavailable` until it has proven its storage again (below). The same fill with a 64 KiB
  ceiling did not time out in three runs, and one slot at a time stayed near 100 ms per relay. The cause is not isolated
  and it is not measured on Fly.

It cannot:
- lock a root out of its own slot's reserve (256 KiB / 250 entries);
- grow any slot log past 512 KiB / 500 entries;
- put more than about 16.3 MiB of slot data on the volume;
- reach a slot as the public steward or neighbor;
- author or approve semantic authority (readers decide what is honored).

A slot fenced by a persistence timeout recovers by itself once its storage answers: it retries after
1 s, doubling to 60 s, and accepts writes again when its file matches what it serves (or the one
unacknowledged write) and has been rewritten durably. The log says `persistence fenced` and then
`persistence recovered`; `/readyz` does not cover slots. A slot that stays fenced (its file holds
another history, or storage keeps failing) needs a plain restart, which restores it from its claim
and log without deleting either. Clearing slots that reached their cap, or taking slots back
from a holder before their 7 days are over, needs the pool-wide slot-only reset below (remove `slots` with slots off); there is no
per-slot reset.

**Who can read and who can withhold.**
- The testbed operator (whoever holds Fly access to `lattice-demo-wss`) can read every
  operation stored in every slot and the volume, and can withhold, drop or roll back any of
  them. Slot carrier seeds are the relay's own transport identities; the relay holds no
  participant key and authors nothing (a claim writes an empty log).
- Every admitted key can read every slot. Slot contents are public demo data, not private
  conversation.
- The public steward and neighbor seeds cannot reach a slot: they are in no slot's trusted
  peers, and `/demo/admit` refuses their keys (`key_in_use`).
- Whether any op in a slot is honored is decided by readers alone; the claim records only
  which public key may dial the slot as `demo-slot-root`.

**Down slots.** A claimed slot whose identity or log fails to restore at boot stays down: the
relay logs `DEMO_SLOT_DOWN NN <reason>`, the slot still counts as claimed, and it is not
recreated or reassigned before its 7 days are over. A crashed slot stays down until the next boot. `/readyz` does not
cover slots; only the log reports a down slot. Boot prints `DEMO_SLOTS_READY <claimed>/16`.
An unreadable `slots/claims.json` refuses the whole relay boot (`demo_slots_refused`), main
demo included; recover with the slot-only reset below, or turn `DEMO_SLOTS` off. Boot is also
refused when the slots directory, or any directory above it up to `/`, cannot be synced
(`slots_dir_unsynced`), or when a claimed slot
number is above the configured slot count (`claims_exceed_slots`), when a claimed slot log is
above the effective slot ceiling (`slot_log_exceeds_ceiling`), when an orphaned
`claims.json` temp cannot be removed (`claims_temp_cleanup`), or when a slot directory above the
configured slot count cannot be removed (`uncommitted_slot_cleanup`), or when demo admission is configured but its
limits table cannot be read during a slot-owner restart (`admission_limits_unavailable`); the claims are left as they
are. It is also refused when any slot port (base+1 .. base+slots) is already bound by another
listener (`slot_port_in_use`), checked at boot before any claim; this takes the main demo down too, so
fix the base port (`--slot-base-port`) or turn `DEMO_SLOTS` off. A claimed slot whose log decodes into
a malformed structure stays down (`DEMO_SLOT_DOWN NN <reason>`) while the other slots and the main demo
start. So does a claimed slot whose directory cannot be synced after boot removes its leftover log
temps (`DEMO_SLOT_DOWN NN slot_dir_unsynced`). If the directory sync fails after a claim is recorded, that claim answers 503, its slot
stays claimed and down (`DEMO_SLOTS_FENCED NN <reason>`), and every new claim answers 503 until
the next boot. A directory sync that fails while ending slots or writing claim times
(`DEMO_SLOTS_FENCED ended slots` or `claim times`) refuses new claims the same way.

**Slot-only reset** (operator only, not rehearsed on Fly). It leaves the main demo logs alone.
The slot files are removed only while the machine runs with slots off, so no slot owner or
listener holds them. This also recovers a `demo_slots_refused` boot caused by the claims or logs
on disk (`claims_unreadable`, `claims_exceed_slots`, `slot_log_exceeds_ceiling`). Do not count on
it for any other refusal, such as `slot_port_in_use`, `invalid_config` or `slots_dir_unsynced`.

1. Take a snapshot (step 1).
2. Fence the machine from public routing first (as in the wipe above), so no client is handed a
   route to a slot about to vanish, and note the image it runs (the Image line of the status):

   ```sh
   fly machine cordon 85762e9f022508 -a lattice-demo-wss
   fly machine status 85762e9f022508 -a lattice-demo-wss
   ```

3. Deploy that same image with slots off. `<current ref>` is
   `registry.fly.io/lattice-demo-wss:deployment-...`, the image noted in step 2. A deploy drops
   the `-e` overrides of earlier deploys, so add any that must stay.

   ```sh
   fly deploy -a lattice-demo-wss --image <current ref> -e DEMO_SLOTS=0
   ```

4. Whether a deploy keeps the cordon or the machine id is not known. Read the machine id again
   (`fly status -a lattice-demo-wss`), cordon it again and confirm, and check that
   `fly logs -a lattice-demo-wss` shows `Demo slots off.` for this boot. If it does not, stop.
   Claims or slot writes accepted before this boot are discarded with the slots.
5. Remove the slots on that machine:

   ```sh
   fly ssh console -a lattice-demo-wss --machine <machine id> -C 'rm -rf /data/demo_ecosystem/slots'
   ```

6. Deploy the same image with slots on, then read the machine id again and cordon it again as
   in step 4:

   ```sh
   fly deploy -a lattice-demo-wss --image <current ref> -e DEMO_SLOTS=1
   ```

   The log must show `DEMO_SLOTS_READY 0/16`.
7. Only after the section 4 in-VM readiness probe (with `--machine <machine id>`) prints 204,
   return the machine to public routing; any other status keeps it cordoned:
   `fly machine uncordon <machine id> -a lattice-demo-wss`.

**In-VM smoke** (uses 2 slots and 2 hourly claim tokens; through the loopback Caddy only, on the
serving machine `85762e9f022508`, or the new id after a restore):

```sh
fly ssh console -a lattice-demo-wss --machine 85762e9f022508 -C "setpriv --reuid=1000 --regid=1000 --clear-groups -- sh -c 'cd /app && HOME=/home/lattice MIX_ENV=prod SECRET_KEY_BASE=\$(openssl rand -hex 48) LIVE_VIEW_SIGNING_SALT=\$(openssl rand -hex 16) mix run --no-compile --no-start scripts/demo_slot_smoke.exs --dir /data/demo_ecosystem --claim-url http://127.0.0.1:8080/demo/slots/claim --admit-url http://127.0.0.1:8080/demo/admit --routes-origin http://127.0.0.1:8080'"
```

It prints `CLAIMED space NN`, `CLAIMED thread NN`, `JOINED`, `POSTED accepted <id>`,
`VERDICT honored`, `STEWARD unauthenticated` and `DEMO_SLOT_SMOKE_OK`. The local rehearsal
(`deploy/fly-demo/rehearse.sh`, R7 and R8) runs the same smoke in Docker; that is
Simulator-tier evidence, not a Fly run.
