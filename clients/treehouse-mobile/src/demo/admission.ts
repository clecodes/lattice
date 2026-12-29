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
/** The relay's admit answers are a few hundred bytes; a larger reply is not the demo scaffolding's. */
const MAX_REPLY_BYTES = 16_384;
/** A 429's retry-after is honoured up to an hour (a larger one would overflow a 32-bit timer). */
export const MAX_RETRY_AFTER_S = 3_600;

/**
 * The realm the demo relay assigns a key: `"demo-key-"` and the 32 key bytes in url-safe base64 without
 * padding, the relay's `realm_for/1`. Derived here so a server answer naming any other realm is never dialed.
 */
export function demoTransportRealm(publicKeyBase64: string): string {
  if (!STD_BASE64_KEY.test(publicKeyBase64)) throw new Error("invalid_public_key");
  return `demo-key-${publicKeyBase64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`;
}

export type DemoAdmitFailure = "no_demo_access" | "key_in_use" | "full" | "rate_limited" | "refused" | "realm_mismatch" | "unreachable" | "no_key";

/**
 * Answers that do not change by asking again: no demo access, a key the relay already lists (409 `key_in_use`),
 * another refusal (400, 409, 413) and a realm the phone did not derive. Sent once per admission; Reconnect makes
 * a new admission, so asking again is the person's choice.
 */
export const TERMINAL_ADMIT_FAILURES: readonly DemoAdmitFailure[] = ["no_demo_access", "key_in_use", "refused", "realm_mismatch"];

export type DemoAdmitResult =
  | { ok: true; realm: string; budgetLeftBytes: number | null; expiresInS: number }
  | { ok: false; reason: DemoAdmitFailure; status?: number; retryAfterS?: number };

interface BodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

export interface FetchReply {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** A body stream where the runtime has one (Node, browsers, expo/fetch); React Native's own fetch has none. */
  body?: { getReader(): BodyReader } | null;
}

export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; cache?: string }) => Promise<FetchReply>;

/** The UTF-8 length of `text` in bytes (a lone surrogate counts 3, as TextEncoder writes U+FFFD). */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * The reply text, read only up to `maxBytes` (MAX_REPLY_BYTES by default); null when it is larger, or when its size
 * cannot be bounded. With a body stream, reading stops past the bound. Without one, the text is read only when a
 * content-length within the bound announces it; no length is not read at all (fail closed: decided in review round 2,
 * so a relay or proxy that sends no length gives no demo access rather than an unbounded read), unless
 * `readUnannounced` is set. React Native's own fetch (whatwg-fetch over XHR) resolves only after the whole body has
 * downloaded, so for an admit reply there this skips the copy and the parse, not the download; the 10 s abort is the
 * only bound on that download. `readUnannounced` (the public-demo manifest and seed fetches, plan 693: a chunked reply
 * has no length) reads such a body and then bounds it; on a phone those fetches also cap the download as it arrives
 * (manifest.ts, row 732). Text read without a stream is measured in UTF-8 bytes for every reply (row 674).
 */
export async function boundedText(res: FetchReply, maxBytes: number = MAX_REPLY_BYTES, readUnannounced = false): Promise<string | null> {
  const length = res.headers.get("content-length");
  const announced = length !== null && /^\d+$/.test(length.trim()) ? Number(length.trim()) : null;
  if (announced !== null && announced > maxBytes) {
    // Not read: release a stream rather than leave it open, without waiting on the release.
    releaseBody(res);
    return null;
  }
  const reader = typeof TextDecoder === "undefined" ? null : (res.body?.getReader?.() ?? null);
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        // Not awaited: a cancel that never settles (a teed body) must not hold the verdict until the timeout.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  }
  if (announced === null && !readUnannounced) return null;
  const text = await res.text();
  return utf8Bytes(text) > maxBytes ? null : text;
}

/** Cancel a reply's body stream without waiting for it to settle (a body never read is released, not drained). */
export function releaseBody(res: FetchReply): void {
  try {
    void res.body?.getReader?.().cancel().catch(() => undefined);
  } catch {
    // A locked or already-released stream: nothing to release.
  }
}

const nonNegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * One admit request. The status is read first: 404, 405 and 429 never read the body, and any other body is read
 * only up to a small bound (an unbounded or larger one counts as non-JSON). 404, 405 and a non-JSON reply below 500 mean the relay offers no demo access (the caller
 * then dials the offer's realm, so a relay whose operator listed the key still works). 429 is rate_limited with
 * its retry-after; a 5xx `full` is full; any other 5xx, a timeout or a network failure is unreachable. A 409
 * `key_in_use` is a key the relay already lists in its own manifest; any other 4xx is refused.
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
  let text: string | null = null;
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
    if (status === 404 || status === 405 || status === 429) await res.body?.getReader?.().cancel().catch(() => undefined);
    else text = await boundedText(res);
  } catch {
    return { ok: false, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text === null ? null : JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  if (status === 404 || status === 405) return { ok: false, reason: "no_demo_access", status };
  if (status === 429) {
    const seconds = Number.parseInt(retryAfter ?? "", 10);
    return { ok: false, reason: "rate_limited", status, retryAfterS: Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_S) : 60 };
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
      budgetLeftBytes: nonNegative(json.budget_left_bytes) ? json.budget_left_bytes : null,
      expiresInS: nonNegative(json.expires_in_s) ? json.expires_in_s : 0,
    };
  }
  if (status === 409 && json.error === "key_in_use") return { ok: false, reason: "key_in_use", status };
  return { ok: false, reason: "refused", status };
}

export type DemoAdmissionStatus =
  | "idle"
  | "admitting"
  | "admitted"
  | "readmitting"
  | "no_demo_access"
  | "key_in_use"
  | "refused"
  | "full"
  | "rate_limited"
  | "failed";

export interface DemoAdmissionState {
  status: DemoAdmissionStatus;
  /** The derived realm once admitted, else null. */
  realm: string | null;
  /** Null also when the answer named no share. */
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
  /**
   * Admit unless a live admission (more than a minute left) is cached. Single flight with readmit. The last
   * failure is returned without a POST while its window (max(interval, retry-after)) runs, and a terminal one
   * (TERMINAL_ADMIT_FAILURES) always.
   */
  ensure(): Promise<DemoAdmitResult>;
  /**
   * Admit again after the relay forgot this key: one POST at a time, at most one per max(interval, retry-after).
   * A terminal failure is returned without a POST.
   */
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
  /** A 429 holds until this local time, counted from when its reply arrived. */
  let holdUntil = 0;
  let lastFailure: DemoAdmitResult | null = null;
  let closed = false;

  const set = (next: Partial<DemoAdmissionState>) => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener(state);
  };

  const failedStatus = (reason: DemoAdmitFailure): DemoAdmissionStatus => {
    if (reason === "realm_mismatch") return "refused";
    if (reason === "unreachable" || reason === "no_key") return "failed";
    return reason;
  };
  const terminal = (): DemoAdmitResult | null =>
    lastFailure && !lastFailure.ok && TERMINAL_ADMIT_FAILURES.includes(lastFailure.reason) ? lastFailure : null;
  /** Ms until both the minute after the last POST and a 429 hold are over, else 0. */
  const windowLeft = (): number => Math.max(0, lastPostAt === null ? 0 : lastPostAt + minIntervalMs - now(), holdUntil - now());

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
      holdUntil = 0;
      const result = await requestDemoAdmission(opts.origin, key, opts.fetch, abort.signal);
      if (closed) return result;
      lastFailure = result.ok ? null : result;
      if (result.ok) {
        set({ status: "admitted", realm: result.realm, budgetLeftBytes: result.budgetLeftBytes, expiresAtMs: now() + result.expiresInS * 1_000 });
      } else {
        if (result.reason === "rate_limited") holdUntil = now() + (result.retryAfterS ?? 60) * 1_000;
        set({ status: failedStatus(result.reason), realm: null, budgetLeftBytes: null, expiresAtMs: null });
      }
      return result;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  const ensureNow = (): Promise<DemoAdmitResult> => {
    if (state.status === "admitted" && state.expiresAtMs !== null && state.expiresAtMs - now() > LIVE_MARGIN_MS && state.realm !== null)
      return Promise.resolve({
        ok: true,
        realm: state.realm,
        budgetLeftBytes: state.budgetLeftBytes,
        expiresInS: Math.floor((state.expiresAtMs - now()) / 1_000),
      });
    const kept = terminal() ?? (lastFailure && windowLeft() > 0 ? lastFailure : null);
    if (kept) return Promise.resolve(kept);
    // A short-lived admission is reused for its post window too: one POST a minute, success or not.
    if (windowLeft() > 0 && state.status === "admitted" && state.realm !== null && state.expiresAtMs !== null)
      return Promise.resolve({
        ok: true,
        realm: state.realm,
        budgetLeftBytes: state.budgetLeftBytes,
        expiresInS: Math.max(0, Math.floor((state.expiresAtMs - now()) / 1_000)),
      });
    return post("admitting");
  };

  const readmitNow = (): Promise<DemoReadmitResult> => {
    const kept = terminal();
    if (kept) return Promise.resolve(kept);
    const left = windowLeft();
    if (left > 0) return Promise.resolve({ ok: false, reason: "throttled", retryInMs: left });
    return post("readmitting");
  };

  /**
   * Join the request in flight. One that found no key sent nothing, and the key may exist by now (create asks right
   * after making it), so a caller that joined it looks once more.
   */
  const joinOr = <T extends DemoReadmitResult>(body: () => Promise<T>): Promise<T | DemoAdmitResult> =>
    inflight ? inflight.then<T | DemoAdmitResult>((result) => (!result.ok && result.reason === "no_key" && !closed ? (inflight ?? body()) : result)) : body();

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure: () => joinOr(ensureNow),
    readmit: () => joinOr(readmitNow),
    close() {
      closed = true;
      abort.abort();
      listeners.clear();
    },
  };
}
