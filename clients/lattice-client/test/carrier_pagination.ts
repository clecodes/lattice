import assert from "node:assert/strict";
import { CarrierPeerError, CarrierWebSocketClient } from "../src/index";

type Envelope = Record<string, unknown>;

class ScriptedPageSocket {
  readonly sent: Envelope[] = [];
  private readonly listeners = new Map<string, ((event?: unknown) => void)[]>();

  constructor(private readonly respond: (request: Envelope, index: number) => Envelope) {}

  send(data: string): void {
    const request = JSON.parse(data) as Envelope;
    this.sent.push(request);
    queueMicrotask(() => this.emit("message", {
      data: JSON.stringify(this.respond(request, this.sent.length - 1)),
    }));
  }

  close(): void { this.emit("close"); }

  addEventListener(type: "open", listener: () => void, options?: { once?: boolean }): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void, options?: { once?: boolean }): void;
  addEventListener(type: "close", listener: () => void, options?: { once?: boolean }): void;
  addEventListener(type: string, listener: unknown): void {
    if (typeof listener !== "function") throw new Error("listener must be a function");
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener as (event?: unknown) => void);
    this.listeners.set(type, listeners);
  }

  private emit(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const id = (index: number) => String(index).padStart(43, "0");
const snapshot = "a".repeat(64);
const haveDigest = "b".repeat(64);
const cursor = (offset: number) => ({
  version: 1, offset, after: id(offset), snapshot, have: haveDigest,
});

const socket = new ScriptedPageSocket((_request, index) => index === 0
  ? { type: "ops", ops: [{ id: id(1) }], next_cursor: cursor(1) }
  : { type: "ops", ops: [{ id: id(2) }] });
const client = new CarrierWebSocketClient(socket);
assert.deepEqual(await client.pull([]), [{ id: id(1) }, { id: id(2) }]);
assert.deepEqual(socket.sent, [
  { type: "pull", have: [] },
  { type: "pull", have: [], cursor: cursor(1) },
]);
client.close();

console.log("PASS carrier pagination consumes every page before success");

{
  const { have: _have, ...frontierCursor } = cursor(1);
  const socket = new ScriptedPageSocket((_request, index) => index === 0
    ? { type: "frontier_result", ids: [id(1)], next_cursor: frontierCursor }
    : { type: "frontier_result", ids: [id(2)] });
  const client = new CarrierWebSocketClient(socket);
  assert.deepEqual(await client.advertise(), [id(1), id(2)]);
  assert.deepEqual(socket.sent[1], { type: "frontier", cursor: frontierCursor });
  client.close();
}

for (const [name, reply, expected] of [
  ["empty continuation", { type: "ops", ops: [], next_cursor: cursor(1) }, /made no progress/],
  ["wrong offset", { type: "ops", ops: [{ id: id(1) }], next_cursor: cursor(2) }, /made no progress/],
  ["wrong last ID", { type: "ops", ops: [{ id: id(2) }], next_cursor: cursor(1) }, /made no progress/],
  ["null cursor", { type: "ops", ops: [{ id: id(1) }], next_cursor: null }, /malformed.*cursor/],
  ["extra cursor field", { type: "ops", ops: [{ id: id(1) }], next_cursor: { ...cursor(1), extra: true } }, /malformed.*cursor/],
  ["wrong cursor type", { type: "ops", ops: [{ id: id(1) }], next_cursor: { ...cursor(1), offset: "1" } }, /malformed.*cursor/],
  ["oversized cursor", { type: "ops", ops: [{ id: id(1) }], next_cursor: { ...cursor(1), snapshot: "s".repeat(513) } }, /malformed.*cursor/],
] as const) {
  const socket = new ScriptedPageSocket(() => reply);
  const client = new CarrierWebSocketClient(socket);
  await assert.rejects(client.pull([]), expected, name);
  assert.equal(socket.sent.length, 1, name);
  client.close();
}

for (const [name, second, expected] of [
  ["duplicate terminal page", { type: "ops", ops: [{ id: id(1) }] }, /made no progress/],
  ["changed snapshot", { type: "ops", ops: [{ id: id(2) }], next_cursor: { ...cursor(2), snapshot: "c".repeat(64) } }, /snapshot changed/],
  ["changed filter", { type: "ops", ops: [{ id: id(2) }], next_cursor: { ...cursor(2), have: "c".repeat(64) } }, /snapshot changed/],
] as const) {
  const socket = new ScriptedPageSocket((_request, index) => index === 0
    ? { type: "ops", ops: [{ id: id(1) }], next_cursor: cursor(1) }
    : index === 1 ? second : { type: "ops", ops: [{ id: id(3) }] });
  const client = new CarrierWebSocketClient(socket);
  await assert.rejects(client.pull([]), expected, name);
  assert.deepEqual(await client.pull([]), [{ id: id(3) }], `${name} discards partial results`);
  assert.deepEqual(socket.sent[2], { type: "pull", have: [] });
  client.close();
}

{
  const socket = new ScriptedPageSocket((_request, index) => ({
    type: "ops", ops: [{ id: id(index + 1) }], next_cursor: cursor(index + 1),
  }));
  const client = new CarrierWebSocketClient(socket);
  await assert.rejects(client.pull([]), /pagination page limit exceeded/);
  assert.equal(socket.sent.length, 1_024);
  client.close();
}

{
  const socket = new ScriptedPageSocket(() => ({ type: "ops", ops: [] }));
  const client = new CarrierWebSocketClient(socket);
  assert.deepEqual(await client.pull(Array.from({ length: 2_000 }, (_value, index) => id(index))), []);
  assert.deepEqual(socket.sent[0], { type: "pull", have: [] });
  client.close();
}

{
  const socket = new ScriptedPageSocket(() => ({
    type: "ops", ops: [{ id: id(1), body: "x".repeat(64_000) }],
  }));
  const client = new CarrierWebSocketClient(socket);
  await assert.rejects(client.pull([]), /page exceeds frame budget/);
  client.close();
}

{
  const socket = new ScriptedPageSocket((request) => request.type === "pull"
    ? { type: "ops", ops: [{ id: "legacy-id" }] }
    : { type: "frontier_result", ids: ["z", "a"] });
  const client = new CarrierWebSocketClient(socket);
  assert.deepEqual(await client.pull([]), [{ id: "legacy-id" }]);
  assert.deepEqual(await client.advertise(), ["z", "a"]);
  client.close();
}

console.log("PASS carrier pagination bounds cursors, progress, requests, failures and legacy peers");

const limited = { type: "error", reason: "rate_limited" };
const isRateLimited = (error: unknown) =>
  error instanceof CarrierPeerError && error.reason === "rate_limited";

// Records each delay and wakes at once, so no test waits on a clock.
function immediateBackoff(delays: number[]) {
  return {
    scheduleReadBackoff: (wake: () => void, ms: number) => {
      delays.push(ms);
      queueMicrotask(wake);
      return () => {};
    },
  };
}

// Holds the delay open until the test wakes it.
function heldBackoff() {
  const held = { wake: undefined as (() => void) | undefined, cancelled: 0 };
  return {
    held,
    options: {
      scheduleReadBackoff: (wake: () => void, _ms: number) => {
        held.wake = wake;
        return () => { held.cancelled += 1; };
      },
    },
  };
}

const until = async (ready: () => boolean) => {
  for (let turn = 0; turn < 100 && !ready(); turn++) await Promise.resolve();
  assert.ok(ready(), "condition never held");
};

{
  const delays: number[] = [];
  const socket = new ScriptedPageSocket((_request, index) =>
    index === 0 ? { type: "ops", ops: [{ id: id(1) }], next_cursor: cursor(1) }
      : index < 3 ? limited : { type: "ops", ops: [{ id: id(2) }] });
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  assert.deepEqual(await client.pull([]), [{ id: id(1) }, { id: id(2) }]);
  assert.deepEqual(socket.sent.slice(1), Array(3).fill({ type: "pull", have: [], cursor: cursor(1) }));
  assert.deepEqual(delays, [250, 500]);
  client.close();
}

{
  const { have: _have, ...frontierCursor } = cursor(1);
  const delays: number[] = [];
  const socket = new ScriptedPageSocket((_request, index) =>
    index === 0 ? { type: "frontier_result", ids: [id(1)], next_cursor: frontierCursor }
      : index < 3 ? limited : { type: "frontier_result", ids: [id(2)] });
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  assert.deepEqual(await client.advertise(), [id(1), id(2)]);
  assert.deepEqual(socket.sent.slice(1), Array(3).fill({ type: "frontier", cursor: frontierCursor }));
  assert.deepEqual(delays, [250, 500]);
  client.close();
}

{
  const delays: number[] = [];
  const socket = new ScriptedPageSocket((_request, index) => index < 2 ? limited : {
    type: "state_result", state_b64: "", op_ids: [], frontier: [], log_size: 0,
    structural_quarantine: [], authority_quarantine: [],
  });
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  await client.stateReport();
  assert.deepEqual(socket.sent, Array(3).fill({ type: "state" }));
  assert.deepEqual(delays, [250, 500]);
  client.close();
}

{
  const delays: number[] = [];
  const socket = new ScriptedPageSocket(() => limited);
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  await assert.rejects(client.pull([]), isRateLimited);
  assert.deepEqual(delays, [250, 500, 1_000, 2_000, 4_000]);
  assert.equal(socket.sent.length, 6);
  delays.length = 0;
  await assert.rejects(client.advertise(), isRateLimited);
  assert.deepEqual(delays, [250, 500, 1_000, 2_000, 4_000], "each call starts with a fresh allowance");
  client.close();
}

{
  // Every page is refused four times before it is served, so the third page spends the call budget.
  const delays: number[] = [];
  let page = 0;
  let refusals = 0;
  const socket = new ScriptedPageSocket(() => {
    if (refusals++ < 4) return limited;
    refusals = 0;
    page += 1;
    return { type: "ops", ops: [{ id: id(page) }], next_cursor: cursor(page) };
  });
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  await assert.rejects(client.pull([]), isRateLimited);
  assert.deepEqual(delays, [250, 500, 1_000, 2_000, 250, 500, 1_000, 2_000, 250, 500, 1_000]);
  client.close();
}

{
  // Every page is refused once, so the smallest delays add up to exactly the 10 s one call may sleep.
  const delays: number[] = [];
  let sends = 0;
  const socket = new ScriptedPageSocket(() => sends++ % 2 === 0 ? limited
    : { type: "ops", ops: [{ id: id(sends / 2) }], next_cursor: cursor(sends / 2) });
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  await assert.rejects(client.pull([]), isRateLimited);
  assert.deepEqual(delays, Array(40).fill(250));
  client.close();
}

{
  const { held, options } = heldBackoff();
  const socket = new ScriptedPageSocket(() => limited);
  const client = new CarrierWebSocketClient(socket, options);
  const read = assert.rejects(client.pull([]), /carrier websocket closed/);
  await until(() => held.wake !== undefined);
  await assert.rejects(client.advertise(), /already in flight/);
  await assert.rejects(client.request({ type: "status" }), /already in flight/);
  await assert.rejects(client.receiveServerNonce(1, 1), /already in flight/);
  assert.equal(socket.sent.length, 1);
  client.close();
  await read;
  assert.equal(held.cancelled, 1);
  held.wake!();
  await Promise.resolve();
  assert.equal(socket.sent.length, 1, "a late wake sends nothing");
}

{
  const delays: number[] = [];
  const socket = new ScriptedPageSocket((request) =>
    request.type === "relay" ? limited : { type: "error", reason: "unavailable" });
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  await assert.rejects(client.relay({} as never), isRateLimited);
  assert.equal(socket.sent.length, 1);
  await assert.rejects(client.pull([]), /peer error: unavailable/);
  assert.equal(socket.sent.length, 2);
  assert.deepEqual(delays, []);
  client.close();
}

{
  // The default timer: one refusal costs one real 250 ms delay.
  const socket = new ScriptedPageSocket((_request, index) =>
    index === 0 ? limited : { type: "ops", ops: [] });
  const client = new CarrierWebSocketClient(socket);
  const started = Date.now();
  assert.deepEqual(await client.pull([]), []);
  assert.ok(Date.now() - started >= 200);
  client.close();
}

{
  // Closing during a delay clears the default timer.
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const before = timers();
  const client = new CarrierWebSocketClient(new ScriptedPageSocket(() => limited));
  const read = assert.rejects(client.pull([]), /carrier websocket closed/);
  await until(() => timers() > before);
  // Let the refusal reach the backoff: the request timer is gone and the delay timer is pending.
  for (let turn = 0; turn < 100; turn++) await Promise.resolve();
  assert.equal(timers(), before + 1);
  client.close();
  await read;
  assert.equal(timers(), before);
}

console.log("PASS carrier reads retry a rate limit within one bounded call");

// Row 803: the log changed between pages. The read starts again from the first page, holding nothing.
const stale = { type: "error", reason: "stale_cursor" };

{
  const replies = [
    { type: "ops", ops: [{ id: id(1) }], next_cursor: cursor(1) },
    stale,
    { type: "ops", ops: [{ id: id(1) }], next_cursor: cursor(1) },
    { type: "ops", ops: [{ id: id(2) }] },
  ];
  const socket = new ScriptedPageSocket((_request, index) => replies[index]!);
  const client = new CarrierWebSocketClient(socket);
  assert.deepEqual(await client.pull([]), [{ id: id(1) }, { id: id(2) }]);
  assert.deepEqual(socket.sent[2], { type: "pull", have: [] }, "the restart sends no cursor");
  assert.equal(socket.sent.length, 4);
  client.close();
}

{
  const { have: _have, ...frontierCursor } = cursor(1);
  const socket = new ScriptedPageSocket((request) => request.cursor
    ? stale
    : { type: "frontier_result", ids: [id(1)], next_cursor: frontierCursor });
  const client = new CarrierWebSocketClient(socket);
  await assert.rejects(client.advertise(), /peer error: stale_cursor/);
  assert.equal(socket.sent.filter((request) => !request.cursor).length, 3, "three first pages in all");
  assert.equal(socket.sent.length, 6);
  client.close();
}

{
  // One rate-limit allowance covers the whole call, restarts included.
  const delays: number[] = [];
  const replies = [limited, limited, limited, limited, limited, stale, limited];
  const socket = new ScriptedPageSocket((_request, index) => replies[index] ?? limited);
  const client = new CarrierWebSocketClient(socket, immediateBackoff(delays));
  await assert.rejects(client.pull([]), isRateLimited);
  assert.deepEqual(delays, [250, 500, 1_000, 2_000, 4_000, 250, 500, 1_000]);
  client.close();
}

console.log("PASS carrier reads restart a stale cursor at most twice");
