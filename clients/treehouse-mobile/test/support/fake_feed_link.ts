import type { CarrierAvailability, CarrierAvailabilitySubscription, CarrierOpFrame } from "@treetopdevs/lattice-client";
import { FakeClock, FakeRelay } from "@treetopdevs/lattice-shell-kit/testing";
import { createFeedController } from "@treetopdevs/lattice-shell-kit/sync";
import type { FeedController, FeedState, ShellHost } from "@treetopdevs/lattice-shell-kit/sync";
import type { RelayLink, RouteConfig } from "../../src/session/ports";
import type { SessionHost } from "../../src/session/session";

// A RelayLink over shell-kit's real feed controller, with one in-process FakeRelay per replica in place
// of the socket (the Tauri shell's test/feed.ts pattern). The availability subscription hints and the poll
// ticks only when a test says so, so otherwise every sync is the baseline sync or an explicit syncNow. Route state (live, refused,
// submitStopped) is therefore shell-kit's own, never written by this file.

class SilentHints implements CarrierAvailabilitySubscription {
  readonly baseline: CarrierAvailability = { generation: 1, frontier: [], frontierTruncated: false };
  private resolve: ((hint: CarrierAvailability) => void) | null = null;
  private reject: ((error: unknown) => void) | null = null;
  next(): Promise<CarrierAvailability> {
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
  hint(generation: number) {
    this.resolve?.({ ...this.baseline, generation });
    this.resolve = null;
  }
  async unsubscribe() {
    this.fail();
  }
  fail() {
    this.reject?.(new Error("carrier websocket closed"));
    this.reject = null;
  }
}

export interface FakeFeed {
  clock: FakeClock;
  relays: Map<string, FakeRelay>;
  relay(replica: string): FakeRelay;
  seed(replica: string, frames: readonly CarrierOpFrame[]): void;
  link(host: SessionHost): RelayLink;
  /** End this replica's open subscriptions, as a closed socket does: the feed reconnects by itself. */
  drop(replica: string): void;
  /** Hold this replica's next feed connects until the returned release is called. */
  holdConnect(replica: string): () => void;
  /** Send the open subscriptions of this replica one availability hint. */
  hint(replica: string): void;
  /** Run one poll tick of every running feed. */
  poll(): void;
  /** This replica's subscriptions that no feed has closed. */
  open(replica: string): number;
  /** Poll timers not yet cleared. */
  polls(): number;
}

export function createFakeFeed(): FakeFeed {
  const clock = new FakeClock();
  const relays = new Map<string, FakeRelay>();
  const relay = (replica: string) => {
    if (!relays.has(replica)) {
      const fake = new FakeRelay(clock, replica);
      fake.rateLimit = false;
      relays.set(replica, fake);
    }
    return relays.get(replica)!;
  };
  const subscriptions = new Map<string, Set<SilentHints>>();
  const gates = new Map<string, Promise<void>>();
  const ticks = new Set<() => void>();
  let generation = 1;
  return {
    clock,
    relays,
    relay,
    holdConnect(replica) {
      let release!: () => void;
      gates.set(replica, new Promise((resolve) => (release = resolve)));
      return () => {
        gates.delete(replica);
        release();
      };
    },
    hint(replica) {
      generation++;
      for (const hints of subscriptions.get(replica) ?? []) hints.hint(generation);
    },
    poll() {
      for (const tick of ticks) tick();
    },
    open: (replica) => subscriptions.get(replica)?.size ?? 0,
    polls: () => ticks.size,
    drop(replica) {
      for (const hints of subscriptions.get(replica) ?? []) hints.fail();
    },
    seed(replica, frames) {
      const fake = relay(replica);
      for (const frame of frames) fake.log.set(frame.id, structuredClone(frame));
    },
    link(host) {
      let config: RouteConfig | null = null;
      let feed: FeedController | null = null;
      const listeners = new Set<(state: FeedState) => void>();
      const shellHost: ShellHost = { ...host, relay: () => config };
      const emit = (state: FeedState) => {
        for (const listener of [...listeners]) listener(state);
      };
      const build = (onState: (state: FeedState) => void) =>
        createFeedController({
          host: shellHost,
          sync: { connect: async (route) => relay(route.replica).connect(), verifier: host.verifier, sleep: clock.sleep },
          connect: async (route) => {
            await gates.get(route.replica);
            const hints = new SilentHints();
            if (!subscriptions.has(route.replica)) subscriptions.set(route.replica, new Set());
            subscriptions.get(route.replica)!.add(hints);
            const close = () => {
              subscriptions.get(route.replica)!.delete(hints);
              hints.fail();
            };
            return { subscribeAvailability: async () => hints, close };
          },
          timers: {
            set: (fn) => (ticks.add(fn), fn),
            clear: (fn) => ticks.delete(fn as () => void),
          },
          autosyncOnMount: true,
          onState,
        });
      const idle = build(() => undefined);
      const state = () => (feed ?? idle).state();
      return {
        async configure(next) {
          config = next;
          if (feed) await feed.reconfigure();
          emit(state());
        },
        async start() {
          if (feed) return;
          feed = build(emit);
          await feed.start();
        },
        async stop() {
          const running = feed;
          feed = null;
          if (running) await running.stop();
          emit(state());
        },
        async syncNow() {
          return feed ? feed.syncNow() : state();
        },
        state,
        onState(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async withRoute(replica, run) {
          if (config === null) throw new Error("routes_not_configured");
          if (!config.routes.some((r) => r.replica === replica)) throw new Error("unknown_route_replica");
          const connection = relay(replica).connect();
          try {
            return await run(connection);
          } finally {
            connection.close();
          }
        },
      };
    },
  };
}

/** A route set for a group on loopback; FakeRelay never dials, so the URLs are only shapes. */
export function loopbackRoutes(replicas: string[], localRealm: string): RouteConfig {
  const relayKey = Buffer.alloc(32, 7).toString("base64");
  return {
    localRealm,
    routes: replicas.map((replica, i) => ({
      replica,
      url: `ws://127.0.0.1:${48300 + i}`,
      expectedPeerRealm: "relay",
      expectedPeerPubkey: relayKey,
    })),
  };
}
