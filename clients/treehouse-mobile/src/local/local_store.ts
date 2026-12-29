// The LocalStore port (03, 07 M1a.3): device-local facts only. Petnames, drafts, read markers and settings
// live here, never in the replica store and never in a signed op; other members do not see them. First-seen
// times are not held here: ReplicaStore owns them (03). This file imports nothing outside src/local, so the
// session can hold a LocalStore without reaching signing, codecs or frames.

/** A message by lineage: the root post id plus the latest edit id (02). `author_edit` needs both. */
export interface MessageRef {
  root: string;
  latest: string;
}

/** Unsent text for one Thread; `editOf` is set when the draft edits an existing message. */
export interface Draft {
  text: string;
  editOf?: MessageRef;
}

/** Device settings. `syncEnabled: false` is the person turning sync off (the Offline pill in 03). */
export interface Settings {
  syncEnabled: boolean;
  /**
   * Which replica store each key opens, by public key (M1a.7): 0 is the first; a re-sync after history_invalid
   * moves one key to a fresh store and never touches the old one, and so does leaving an unjoined invitation
   * (rows 666, 635). Device-local, never part of a signed op.
   */
  replicaStoreEpochs: Readonly<Record<string, number>>;
  /**
   * Demo builds only (row 645): the demo bar's last choice and the demo origin it was made on. Shape unchecked
   * here; the demo decides what it restores.
   */
  demoChoice: Readonly<{ choice?: string; origin?: string }>;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({ syncEnabled: true, replicaStoreEpochs: Object.freeze({}), demoChoice: Object.freeze({}) });

export type LocalKind = "petname" | "draft" | "read" | "setting" | "ceremony" | "group" | "provision";

/** One relay route plus the product it carries, as the joiner saved it from an offer (plain JSON). */
export interface SavedRoute {
  replica: string;
  url: string;
  expectedPeerRealm: string;
  expectedPeerPubkey: string;
  product: "Treehouse.Space" | "Treehouse.Thread";
}

/** The Group this phone joined (M2.2): its Space, its routes and the transport realm the admin assigned. */
export interface SavedGroup {
  localRealm: string;
  space: string;
  routes: SavedRoute[];
}

/**
 * One enrollment ceremony's saved step (03, Enrollment ceremony). Plain JSON, defined here so src/local imports
 * nothing from the session. Artifacts saved here are public texts (a join request, an offer, an acceptance);
 * no key material is ever part of a record.
 */
export interface CeremonyRecord {
  side: "joiner" | "admin";
  step: string;
  /** Joiner: this phone's key. Admin: the joiner's key (the ceremony id). */
  recipient: string;
  /** Admin: the Space replica and the admin key that started the ceremony; a record lacking either is never read. Joiner: a rejoin's Space. */
  space?: string;
  admin?: string;
  petname?: string;
  joinerRealm?: string;
  invitationId?: string;
  threads?: string[];
  /** Joiner: the confirmed offer text. Admin: the offer text handed out. */
  offer?: string;
  acceptance?: string;
  admitId?: string | null;
  grantIds?: string[];
  /** The last refusal, kept so a relaunch can say why the ceremony stopped. */
  refusal?: string;
  /** Joiner: this key reached `admitted` once, so its Group is never discarded (rows 666, 635). */
  wasMember?: true;
  /** Joiner: a second join of the saved Group (row 636); `space` names it. Never the finished join itself. */
  rejoin?: true;
  /** Joiner: a discard is under way, to this replica store epoch; a relaunch finishes it. */
  discardTo?: number;
}

/**
 * One demo "Start a group" run's saved step (row 641, demo composition only; 03, the start saga). Plain JSON,
 * defined here so src/local imports nothing from the demo. Public data only: the signed frames, the routes the
 * relay answered with, public keys and nonces. Never key material. The step names live with the saga in
 * src/demo; this store keeps the record's shape, not its meaning.
 */
export interface ProvisionRecord {
  step: string;
  /** This phone's public key, the Space root. */
  founder: string;
  /** The demo origin the slots are claimed from. */
  origin: string;
  name: string;
  spaceNonce: string;
  threadNonce: string;
  spaceReplica?: string;
  threadReplica?: string;
  /** The one-shot Thread root's public key (its secret was zeroed once the frames were saved). */
  threadRoot?: string;
  /** Signed frames, as the carrier's JSON frame objects. */
  spaceFrames?: unknown[];
  threadFrames?: unknown[];
  spaceRoute?: SavedRoute;
  threadRoute?: SavedRoute;
  spaceSlot?: number;
  threadSlot?: number;
  /** The Space claim was sent and no plain answer came back yet: the relay may hold it, so Cancel is not offered. */
  spaceClaimSent?: boolean;
}

export interface LocalStore {
  petname(pubkey: string): string | null;
  setPetname(pubkey: string, name: string | null): Promise<void>;
  draft(thread: string): Draft | null;
  saveDraft(thread: string, draft: Draft | null): Promise<void>;
  readIds(thread: string): ReadonlySet<string>;
  markRead(thread: string, ids: readonly string[]): Promise<void>;
  setting<K extends keyof Settings>(key: K): Settings[K];
  setSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void>;
  ceremonies(): CeremonyRecord[];
  ceremony(id: string): CeremonyRecord | null;
  /** Null deletes the record. Resolves only once the write is durable. */
  saveCeremony(id: string, record: CeremonyRecord | null): Promise<void>;
  group(): SavedGroup | null;
  saveGroup(group: SavedGroup | null): Promise<void>;
  /** The demo start record (row 641), or null. */
  provision(): ProvisionRecord | null;
  /** Null deletes the record. Resolves only once the write is durable. */
  saveProvision(record: ProvisionRecord | null): Promise<void>;
  onChange(listener: (kind: LocalKind) => void): () => void;
}

export const PETNAME_MAX = 40;

/** Trims and caps a petname at 40 code points (never splitting a surrogate pair); blank clears it. */
export function normalizePetname(name: string | null): string | null {
  if (name === null) return null;
  const trimmed = name.trim();
  if (trimmed === "") return null;
  const points = Array.from(trimmed);
  return points.length > PETNAME_MAX ? points.slice(0, PETNAME_MAX).join("").trimEnd() : trimmed;
}

function normalizeDraft(draft: Draft | null): Draft | null {
  if (draft === null) return null;
  const out: Draft = { text: String(draft.text) };
  if (draft.editOf) out.editOf = { root: draft.editOf.root, latest: draft.editOf.latest };
  return out;
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const sameDraft = (a: Draft | null, b: Draft | null) => JSON.stringify(a) === JSON.stringify(b);

/** Everything a LocalStore holds, as loaded from its durable backend on open. */
export interface LocalSnapshot {
  petnames: Record<string, string>;
  drafts: Record<string, Draft>;
  read: Record<string, string[]>;
  settings: Partial<Settings>;
  ceremonies?: Record<string, CeremonyRecord>;
  group?: SavedGroup | null;
  provision?: ProvisionRecord | null;
}

/** The durable side of a LocalStore. Each method is one write; it resolves only once the write is durable. */
export interface LocalBackend {
  putPetname(pubkey: string, name: string | null): Promise<void>;
  putDraft(thread: string, draft: Draft | null): Promise<void>;
  /** Adds ids (all new to this thread) to its read marker. */
  addRead(thread: string, ids: string[]): Promise<void>;
  putSetting(key: keyof Settings, value: Settings[keyof Settings]): Promise<void>;
  putCeremony(id: string, record: CeremonyRecord | null): Promise<void>;
  putGroup(group: SavedGroup | null): Promise<void>;
  putProvision(record: ProvisionRecord | null): Promise<void>;
}

/**
 * Synchronous reads over an in-memory cache, writes serialised through one queue so saves land in call order.
 * Each write is durable before the cache changes and listeners fire; an unchanged value writes nothing.
 * Read sets are replaced, never mutated, so a caller can compare them by identity.
 */
export function createCachedLocalStore(snapshot: LocalSnapshot, backend: LocalBackend): LocalStore {
  const petnames = new Map(Object.entries(snapshot.petnames));
  const drafts = new Map(Object.entries(snapshot.drafts).map(([t, d]) => [t, normalizeDraft(d)!]));
  const read = new Map<string, ReadonlySet<string>>(Object.entries(snapshot.read).map(([t, ids]) => [t, new Set(ids)]));
  const settings: Settings = { ...DEFAULT_SETTINGS, ...snapshot.settings };
  const ceremonies = new Map(Object.entries(snapshot.ceremonies ?? {}).map(([id, r]) => [id, copy(r)]));
  let group: SavedGroup | null = snapshot.group ? copy(snapshot.group) : null;
  let provision: ProvisionRecord | null = snapshot.provision ? copy(snapshot.provision) : null;
  const listeners = new Set<(kind: LocalKind) => void>();
  const EMPTY: ReadonlySet<string> = new Set();
  let queue: Promise<unknown> = Promise.resolve();

  function write(kind: LocalKind, step: () => Promise<boolean>): Promise<void> {
    const run = queue.then(step);
    queue = run.catch(() => undefined);
    return run.then((changed) => {
      if (!changed) return;
      // The write is already durable and cached: a listener that throws must not turn it into a failed write,
      // nor keep the remaining listeners from hearing of it.
      for (const listener of [...listeners]) {
        try {
          listener(kind);
        } catch (error) {
          console.error("local store listener failed", error);
        }
      }
    });
  }

  return {
    petname: (pubkey) => petnames.get(pubkey) ?? null,
    setPetname(pubkey, name) {
      return write("petname", async () => {
        const next = normalizePetname(name);
        if ((petnames.get(pubkey) ?? null) === next) return false;
        await backend.putPetname(pubkey, next);
        if (next === null) petnames.delete(pubkey);
        else petnames.set(pubkey, next);
        return true;
      });
    },
    draft(thread) {
      const draft = drafts.get(thread);
      return draft ? normalizeDraft(draft) : null;
    },
    saveDraft(thread, draft) {
      return write("draft", async () => {
        const next = normalizeDraft(draft);
        if (sameDraft(drafts.get(thread) ?? null, next)) return false;
        await backend.putDraft(thread, next);
        if (next === null) drafts.delete(thread);
        else drafts.set(thread, next);
        return true;
      });
    },
    readIds: (thread) => read.get(thread) ?? EMPTY,
    markRead(thread, ids) {
      return write("read", async () => {
        const current = read.get(thread) ?? EMPTY;
        const fresh = [...new Set(ids)].filter((id) => !current.has(id));
        if (fresh.length === 0) return false;
        await backend.addRead(thread, fresh);
        read.set(thread, new Set([...current, ...fresh]));
        return true;
      });
    },
    setting: (key) => settings[key],
    setSetting(key, value) {
      return write("setting", async () => {
        if (settings[key] === value) return false;
        await backend.putSetting(key, value);
        settings[key] = value;
        return true;
      });
    },
    ceremonies: () => [...ceremonies.values()].map(copy),
    ceremony: (id) => {
      const record = ceremonies.get(id);
      return record ? copy(record) : null;
    },
    saveCeremony(id, record) {
      return write("ceremony", async () => {
        const next = record === null ? null : copy(record);
        if (JSON.stringify(ceremonies.get(id) ?? null) === JSON.stringify(next)) return false;
        await backend.putCeremony(id, next);
        if (next === null) ceremonies.delete(id);
        else ceremonies.set(id, next);
        return true;
      });
    },
    group: () => (group ? copy(group) : null),
    saveGroup(next) {
      return write("group", async () => {
        const value = next === null ? null : copy(next);
        if (JSON.stringify(group) === JSON.stringify(value)) return false;
        await backend.putGroup(value);
        group = value;
        return true;
      });
    },
    provision: () => (provision ? copy(provision) : null),
    saveProvision(next) {
      return write("provision", async () => {
        const value = next === null ? null : copy(next);
        if (JSON.stringify(provision) === JSON.stringify(value)) return false;
        await backend.putProvision(value);
        provision = value;
        return true;
      });
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * One identity's view of a shared LocalStore: drafts and read markers are kept per key, so a second identity on
 * this phone (the demo's role switch) never sees or submits the first one's draft, nor finds its messages read.
 * Petnames and settings stay device-wide (the re-sync pointer is already per key). Every other member passes
 * through unchanged, so the view is the inner store's object with only these four replaced.
 */
export function identityLocalStore(inner: LocalStore, publicKeyBase64: string): LocalStore {
  // A base64 key never contains "#", so the prefix cannot collide with another key's.
  const scoped = (thread: string) => `${publicKeyBase64}#${thread}`;
  return {
    ...inner,
    draft: (thread) => inner.draft(scoped(thread)),
    saveDraft: (thread, draft) => inner.saveDraft(scoped(thread), draft),
    readIds: (thread) => inner.readIds(scoped(thread)),
    markRead: (thread, ids) => inner.markRead(scoped(thread), ids),
  };
}

/** Durable state shared by every memory LocalStore opened on it, so a test can reopen over the same "disk". */
export class MemoryLocalDisk {
  snapshot: LocalSnapshot = { petnames: {}, drafts: {}, read: {}, settings: {}, ceremonies: {}, group: null, provision: null };
}

/** The in-memory backend over a disk: each write replaces the disk's snapshot, so a reopen sees it. */
export function memoryLocalBackend(disk: MemoryLocalDisk): LocalBackend {
  return {
    async putPetname(pubkey, name) {
      const petnames = { ...disk.snapshot.petnames };
      if (name === null) delete petnames[pubkey];
      else petnames[pubkey] = name;
      disk.snapshot = { ...disk.snapshot, petnames };
    },
    async putDraft(thread, draft) {
      const drafts = { ...disk.snapshot.drafts };
      if (draft === null) delete drafts[thread];
      else drafts[thread] = copy(draft);
      disk.snapshot = { ...disk.snapshot, drafts };
    },
    async addRead(thread, ids) {
      const read = { ...disk.snapshot.read, [thread]: [...(disk.snapshot.read[thread] ?? []), ...ids] };
      disk.snapshot = { ...disk.snapshot, read };
    },
    async putSetting(key, value) {
      disk.snapshot = { ...disk.snapshot, settings: { ...disk.snapshot.settings, [key]: value } };
    },
    async putCeremony(id, record) {
      const ceremonies = { ...(disk.snapshot.ceremonies ?? {}) };
      if (record === null) delete ceremonies[id];
      else ceremonies[id] = copy(record);
      disk.snapshot = { ...disk.snapshot, ceremonies };
    },
    async putGroup(group) {
      disk.snapshot = { ...disk.snapshot, group: group === null ? null : copy(group) };
    },
    async putProvision(record) {
      disk.snapshot = { ...disk.snapshot, provision: record === null ? null : copy(record) };
    },
  };
}

/** The in-memory adapter, used by Core tests. */
export async function openMemoryLocalStore(disk: MemoryLocalDisk = new MemoryLocalDisk()): Promise<LocalStore> {
  return createCachedLocalStore(copy(disk.snapshot), memoryLocalBackend(disk));
}
