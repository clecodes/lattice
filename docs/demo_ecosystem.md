# Lattice Multi-App Demo Ecosystem (Assisted Local Shortcut)

This guide runs **all three Lattice products** (**Treehouse**, **Township**, and **Toolshed**) live against a **single shared `LatticeCarrierServer` relay**, mixing native desktop, Phoenix LiveView, and browser clients on one signed op-log substrate.

> **Honesty & scope notice:** This is an **assisted local demo**. It uses a plaintext loopback relay, static route configuration, and browser IndexedDB demo custody (`clients/lattice-browser-starter`). It does **not** claim production E2EE, catalog replacement trust (R11c), native mobile custody, or physical-device evidence.

---

## Prerequisites

Prepare the shared TypeScript packages once:

```sh
npm --prefix clients/lattice-client ci
npm --prefix clients/lattice-client run build
npm --prefix clients/lattice-browser-starter install
```

## One-Command Launch

Start the shared relay (`127.0.0.1:4200..4205`), the live **Township Phoenix LiveView** instrument (`http://localhost:4120/township`), and the **Lattice Browser Starter** (`http://127.0.0.1:5180/`):

```sh
scripts/demo_ecosystem_up.sh --reset
```

`--reset` regenerates the fixture and **discards the demo logs** from any earlier run. To keep them, run `scripts/demo_ecosystem_up.sh` without `--reset`.

Then open:

- **Tab 1 (Steward — delegated clerk / steward / custody / moderator, not the root):** `http://127.0.0.1:5180/?role=steward`
- **Tab 2 (Neighbor — member / resident / borrower):** `http://127.0.0.1:5180/?role=neighbor`
- **Tab 3 (Township Phoenix LiveView + Vue Causal Replay):** `http://localhost:4120/township`

The launcher prints these addresses only once the browser starter and the LiveView answer, and it stops all three services if any one of them exits. It does not move to another port when one is taken; pass `--web-port` or `--liveview-port` instead.

Each identity can be open in one tab at a time while the browser provides IndexedDB and Web Locks: a second tab for the same role reports `namespace_in_use`, because both would write the same stored profile. When IndexedDB is unavailable (a private window or a storage policy), the starter falls back to memory: each page then holds its own independent profile, no tab is refused, and local writes do not survive a reload. The launchers run `$MIX` when set, else the asdf shim when present, else `mix` on `PATH`.

The fixture directory records the relay base port it was prepared for. To move the relay, pass `--reset --base-port <port>` to `scripts/demo_ecosystem_relay.sh` (this discards the demo logs); a different `--base-port` without `--reset` is refused.

### Optional: Connect the Native Treehouse Desktop App

While the relay is running, launch a Treehouse desktop demo instance wired to the exact same `steward` or `neighbor` identity and routes. Every fixture key is random: the root (the key that signs genesis in every log) and the five server keys are never served, and the steward, neighbor and observer act through grants and roles the root delegated. `--derive-keys` (repeatable local keys that are a hash of a public string) is for local fixtures only and refuses `--export-demo-seeds` and a public origin:

```sh
scripts/demo_ecosystem_treehouse.sh steward
# or in another terminal:
scripts/demo_ecosystem_treehouse.sh neighbor
```

Paste the printed `treehouse-routes-<role>.json` into Treehouse's Enrollment panel to interoperate live with the browser tabs.

This launcher is macOS-only (it builds and runs the `.app` bundle). It rebuilds the dev-trace variant whenever the bundle on disk is not the one it built, since every Treehouse build variant writes to the same bundle path.

---

## Things to Try Live

1. **Offline Authoring & Partition/Heal (Treehouse):**
   - In the `neighbor` tab, click **Online (Live Push)** to switch to **Offline (Local Outbox)**.
   - Post a message in Treehouse — notice `outbox pending: 1`.
   - Switch back to **Online** — watch the outbox drain and the `steward` tab converge immediately via `ops_available` push.
2. **Cross-Surface Real-Time Audit (Township → Phoenix LiveView):**
   - Post a comment or toggle **Close Matter** in the Township tab.
   - Watch `http://localhost:4120/township` update automatically via `TownshipWeb.CarrierProjection` (`feed: :server_push`).
   - Click **Test Unauthorized Close (Quarantine)** as `neighbor` and observe the quarantine verdict in both the browser DAG Inspector and LiveView.
3. **Dual-Signed Tool Custody, Leases & Overdue Computation (Toolshed):**
   - In the `neighbor` tab under **Toolshed**, click **Request Borrow (:inbox)**, then click **Sign Borrow Consent (Recipient)** and copy the base64 ADR 0007 consent signature.
   - In the `steward` tab, click **Test Unconsented (Quarantine)** first to see `missing_consent` quarantine live.
   - Paste the consent signature, set a due epoch (e.g. `4`), and click **Complete Dual-Signed Handoff**.
   - The beacon is signed only by the unpublished replica root, so **Advance Beacon Epoch (+1)** is disabled for the steward; the live gate (`npm run test:live`) signs it with its own disposable fixture's root and relays it through the steward. A lease therefore never lapses in a manual run.
   - Have `neighbor` click **Request Return (:inbox)** and `steward` click **Resolve Return (Tool Home)**.

---

## Automated Verification

```sh
# Fast unit checks (IndexedDB/memory custody, Toolshed ADR 0007 + leases, Township/Shed quarantine)
npm --prefix clients/lattice-browser-starter test

# Full live multi-app gate (real BEAM carrier server + Phoenix LiveView push + 2 TS hosts + BEAM oracle)
npm --prefix clients/lattice-browser-starter run test:live

# Typecheck + production Vite bundle
npm --prefix clients/lattice-browser-starter run build
```
