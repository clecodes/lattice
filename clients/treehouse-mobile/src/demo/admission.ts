// Demo only (row 632, G-1 option (b), phone side): asks a demo relay to let this phone's own key connect.
// The demo relay (scripts/demo_relay_node.exs, row 621) serves `POST /demo/admit` with `{"pubkey": <std base64>}`
// and answers with the transport realm the key must dial under. Being let onto the relay is not being in a
// Group: the relay judges nothing, and only the Group's members' messages are counted by readers. Reached only
// from the composition root behind the demo fence; session, ui and native never import this directory.

export const DEMO_ADMIT_PATH = "/demo/admit";

const ADMIT_TIMEOUT_MS = 10_000;
/** A cached admission is reused only while it has more than this left by the local clock. */
const LIVE_MARGIN_MS = 60_000;
const STD_BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

/**
 * The realm the demo relay assigns a key: `"demo-key-"` and the 32 key bytes in url-safe base64 without
 * padding, the relay's `realm_for/1`. Derived here so a server answer naming any other realm is never dialed.
 */
export function demoTransportRealm(publicKeyBase64: string): string {
  if (!STD_BASE64_KEY.test(publicKeyBase64)) throw new Error("invalid_public_key");
  return `demo-key-${publicKeyBase64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`;
}

export type DemoAdmitFailure = "no_demo_access" | "full" | "rate_limited" | "refused" | "realm_mismatch" | "unreachable" | "no_key";

export type DemoAdmitResult =
  | { ok: true; realm: string; budgetLeftBytes: number; expiresInS: number }
  | { ok: false; reason: DemoAdmitFailure; status?: number; retryAfterS?: number };

type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; cache?: string }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

const nonNegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * One admit request. 404, 405 and a non-JSON reply below 500 mean the relay offers no demo access (the caller
 * then dials the offer's realm, so a relay whose operator listed the key still works). 429 is rate_limited with
 * its retry-after; a 5xx `full` is full; any other 5xx, a timeout or a network failure is unreachable.
 */
export async function requestDemoAdmission(origin: string, publicKeyBase64: string, fetchImpl: FetchLike = fetch as unknown as FetchLike, signal?: AbortSignal): Promise<DemoAdmitResult> {
  let expected: string;
  try {
    expected = demoTransportRealm(publicKeyBase64);
  } catch {
    return { ok: false, reason: "refused" };
  }
  const url = `${origin.replace(/\/$/, "")}${DEMO_ADMIT_PATH}`;
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => abort.abort(), ADMIT_TIMEOUT_MS);
  let status: number;
  let retryAfter: string | null;
  let text: string;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pubkey: publicKeyBase64 }),
      signal: abort.signal,
      cache: "no-store",
    });
    status = res.status;
    retryAfter = res.headers.get("retry-after");
    text = await res.text();
  } catch {
    return { ok: false, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  if (status === 404 || status === 405) return { ok: false, reason: "no_demo_access", status };
  if (status === 429) {
    const seconds = Number.parseInt(retryAfter ?? "", 10);
    return { ok: false, reason: "rate_limited", status, retryAfterS: Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60 };
  }
  if (status >= 500) return { ok: false, reason: json?.error === "full" ? "full" : "unreachable", status };
  if (json === null) return { ok: false, reason: "no_demo_access", status };
  if (status === 200) {
    // A JSON 200 that is not the demo scaffolding's answer is not demo access.
    if (json.scaffolding !== "demo" || typeof json.realm !== "string") return { ok: false, reason: "no_demo_access", status };
    if (json.realm !== expected) return { ok: false, reason: "realm_mismatch", status };
    return {
      ok: true,
      realm: expected,
      budgetLeftBytes: nonNegative(json.budget_left_bytes) ? json.budget_left_bytes : 0,
      expiresInS: nonNegative(json.expires_in_s) ? json.expires_in_s : 0,
    };
  }
  return { ok: false, reason: "refused", status };
}

export type DemoAdmissionStatus = "idle" | "admitting" | "admitted" | "readmitting" | "no_demo_access" | "full" | "rate_limited" | "failed";

export interface DemoAdmissionState {
  status: DemoAdmissionStatus;
  /** The derived realm once admitted, else null. */
  realm: string | null;
  budgetLeftBytes: number | null;
  /** Local clock time the admission lapses, else null. */
  expiresAtMs: number | null;
  /** POSTs sent so far. */
  posts: number;
  /** The last request found no key on this phone. */
  noKey: boolean;
}

export type DemoReadmitResult = DemoAdmitResult | { ok: false; reason: "throttled"; retryInMs: number };

export interface DemoAdmission {
  state(): DemoAdmissionState;
  subscribe(listener: (state: DemoAdmissionState) => void): () => void;
  /** Admit unless a live admission (more than a minute left) is cached. Single flight with readmit. */
  ensure(): Promise<DemoAdmitResult>;
  /** Admit again after the relay forgot this key: one POST at a time, at most one per max(interval, retry-after). */
  readmit(): Promise<DemoReadmitResult>;
  /** Abort a request in flight; nothing is sent after this. */
  close(): void;
}

export interface CreateDemoAdmissionOptions {
  origin: string;
  publicKey(): Promise<string | null>;
  fetch?: FetchLike;
  now?(): number;
  minIntervalMs?: number;
}

export function createDemoAdmission(opts: CreateDemoAdmissionOptions): DemoAdmission {
  const now = opts.now ?? (() => Date.now());
  const minIntervalMs = opts.minIntervalMs ?? 60_000;
  const listeners = new Set<(state: DemoAdmissionState) => void>();
  const abort = new AbortController();
  let state: DemoAdmissionState = { status: "idle", realm: null, budgetLeftBytes: null, expiresAtMs: null, posts: 0, noKey: false };
  let inflight: Promise<DemoAdmitResult> | null = null;
  let lastPostAt: number | null = null;
  let holdMs = 0;
  let closed = false;

  const set = (next: Partial<DemoAdmissionState>) => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener(state);
  };

  const failedStatus = (reason: DemoAdmitFailure): DemoAdmissionStatus =>
    reason === "no_demo_access" || reason === "full" || reason === "rate_limited" ? reason : "failed";

  const post = (during: "admitting" | "readmitting"): Promise<DemoAdmitResult> => {
    if (inflight) return inflight;
    inflight = (async () => {
      const key = await opts.publicKey().catch(() => null);
      if (closed) return { ok: false as const, reason: "unreachable" as const };
      if (key === null) {
        set({ status: "idle", noKey: true });
        return { ok: false as const, reason: "no_key" as const };
      }
      set({ status: during, noKey: false, posts: state.posts + 1 });
      lastPostAt = now();
      holdMs = 0;
      const result = await requestDemoAdmission(opts.origin, key, opts.fetch, abort.signal);
      if (closed) return result;
      if (result.ok) {
        set({ status: "admitted", realm: result.realm, budgetLeftBytes: result.budgetLeftBytes, expiresAtMs: now() + result.expiresInS * 1_000 });
      } else {
        if (result.reason === "rate_limited") holdMs = (result.retryAfterS ?? 60) * 1_000;
        set({ status: failedStatus(result.reason), realm: null, budgetLeftBytes: null, expiresAtMs: null });
      }
      return result;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure() {
      if (inflight) return inflight;
      if (state.status === "admitted" && state.expiresAtMs !== null && state.expiresAtMs - now() > LIVE_MARGIN_MS && state.realm !== null)
        return Promise.resolve({
          ok: true,
          realm: state.realm,
          budgetLeftBytes: state.budgetLeftBytes ?? 0,
          expiresInS: Math.floor((state.expiresAtMs - now()) / 1_000),
        });
      return post("admitting");
    },
    readmit() {
      if (inflight) return inflight;
      if (lastPostAt !== null) {
        const window = Math.max(minIntervalMs, holdMs);
        const elapsed = now() - lastPostAt;
        if (elapsed < window) return Promise.resolve({ ok: false, reason: "throttled", retryInMs: window - elapsed });
      }
      return post("readmitting");
    },
    close() {
      closed = true;
      abort.abort();
      listeners.clear();
    },
  };
}
