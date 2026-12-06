import type { CarrierOpFrame, TreehouseProduct } from "@treetopdevs/lattice-client";
import type { RouteConfig } from "@treetopdevs/lattice-shell-kit";
import type { FeedState, HeldProfile, RelayConnection } from "@treetopdevs/lattice-shell-kit/sync";

// The ports of the application layer (03). The session reaches custody, storage, the relay and time only
// through these. Adapters in src/session/memory (tests) and src/native (Expo) implement them.

export type { FeedState, HeldProfile, RouteConfig, TreehouseProduct };

export interface KeyCustody {
  status(): Promise<"none" | "available" | "unavailable">;
  /** Standard base64 of the 32-byte Ed25519 public key, or null when no key is held. */
  publicKey(): Promise<string | null>;
  /** Creates the device key; refuses if one exists. Returns its public key. */
  create(): Promise<string>;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
}

export interface HeldReplica {
  replica: string;
  product: TreehouseProduct;
}

export interface ReplicaStore {
  open(): Promise<void>;
  replicas(): HeldReplica[];
  /** The held frames, outbox and acked ids of one replica, in shell-kit's shape. */
  profile(replica: string): HeldProfile | undefined;
  adopt(replica: string, product: TreehouseProduct): Promise<void>;
  /** Retains one frame this device authored and adds it to the outbox, in one write. */
  appendAuthored(replica: string, frame: CarrierOpFrame): Promise<void>;
  /** The only path for pulled frames. Returns false, writing nothing, when nothing is new. */
  mergeSync(replica: string, pulled: CarrierOpFrame[], ackedIds: string[]): Promise<boolean>;
  /** Sole owner of first-seen times (03): set in the write that first retains or authors a frame. */
  firstSeenMs(replica: string, id: string): number | undefined;
  onChange(listener: (replica: string) => void): () => void;
}

export interface RelayLink {
  configure(config: RouteConfig | null): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  syncNow(): Promise<FeedState>;
  state(): FeedState;
  onState(listener: (state: FeedState) => void): () => void;
  /**
   * Row 625: one authenticated connection to the saved route for `replica` (the same dial, realm and relay-key
   * pin as sync), each request bounded at 30 s, always closed when `run` settles. Only advertise and relay are
   * offered. Rejects with `routes_not_configured` or `unknown_route_replica` before dialling.
   */
  withRoute<T>(replica: string, run: (connection: RouteCopyConnection) => Promise<T>): Promise<T>;
}

/** The two relay requests a held-copy check and send may make (row 625). */
export type RouteCopyConnection = Pick<RelayConnection, "advertise" | "relay">;

/**
 * Moves ceremony artifacts between phones (03). M2.2 has text only: share and paste; showQr and scan come
 * with M2.3. Implemented by src/ui/handoff.ts on the phone.
 */
export interface Handoff {
  share(text: string): Promise<void>;
  /** The clipboard's text, or "" when there is none (or the person declined the paste). */
  paste(): Promise<string>;
}

// SavedGroup stays in src/local (03 lists it under LocalStore): re-exporting it here would make every signing
// module that imports ports reach src/local, which local_store.test's reachability check forbids.

export interface Clock {
  now(): number;
}
