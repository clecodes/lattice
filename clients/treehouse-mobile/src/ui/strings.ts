import type { AdminStep } from "../session/ceremony/types";
import type { AnyCommandRefusal, CeremonyRefusal } from "../session/outcomes";
import type { AbilityRefusal } from "../session/projections/abilities";
import type { LinkPill, LinkRouteStatus } from "../session/projections/link_status";
import type { IdentityMismatchReason, SessionPhase } from "../session/projections/session_status";
import type { GrantState } from "../session/projections/audit_view";
import type { Delivery, PostRefusalReason, Removed } from "../session/projections/thread_timeline";

// All user-facing text (07 M1a.5), as typed constants. Pure: no react, react-native or expo, so Node tests
// scan the same values the screens render. Every Record below is keyed by a closed union from the session,
// so a new reason, delivery state, pill or phase without copy fails `tsc`. The words follow 01: never
// "delivered", "read" or "seen by", "online" for a person, "encrypted" or "private", "account" or
// "password", or a send time; and none of Plan 178's prohibited phrases. strings.test.mts enforces both.

/** The one approved hosting sentence, short form for cards (01, "Hosting sentence"). */
export const HOSTING_SENTENCE =
  "The relay keeps a readable copy of this group. Its operator can read it and can take the relay offline. " +
  "The relay cannot write messages in your name or change who is a member, and it cannot erase what is already on your phone.";

/** Row 805: a log its root has ended. Each says which one, and that nothing on this phone is lost. */
export const THREAD_ENDED = "This thread has ended. Its history stays on this phone.";
export const GROUP_ENDED = "This group has ended. Its history stays on this phone.";

/** Shown when the relay refuses this phone's key at the hello (04, join step 4; 03 pill "Relay refused this phone"). */
export const NO_RELAY_ACCESS = "The relay does not know this phone yet. Ask the admin to check relay access.";

/** 04 problem screen: a held-history verify failure, shown with its reason code. Nothing syncs. */
export const HISTORY_INVALID = "Saved group data failed its check.";

/** Shown in a build without demo identities, where this phone holds only its own key and no group yet. */
export const NO_GROUP_YET = "This phone is not in a group yet. Join one with an invitation from its admin.";

/** The Group pill (03, "Connection state"). */
export const linkPillLabel: Record<LinkPill, string> = {
  live: "Live",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  partly_connected: "Partly connected",
  relay_refused: "Relay refused this phone",
  offline: "Offline",
};

export const RELAY_REFUSED_PILL = linkPillLabel.relay_refused;

/** Appended to the pill whenever the outbox has unacknowledged ids (03). */
export const waitingSuffix = (count: number): string => `· ${count} waiting`;

/** My message's delivery mark (03, "Message state: two axes"). There is no state for a person having it. */
export const deliveryLabel: Record<Delivery, string> = {
  saved: "Saved on this phone",
  sending: "Sending",
  on_relay: "On relay",
  relay_refused: "Relay did not accept",
  stopped: "Relay is not accepting messages",
};

/** Placeholder text for a removed message (04, Thread screen). */
export const removedPlaceholder: Record<Removed, string> = {
  by_author: "Message deleted",
  by_moderator: "Removed by moderator",
};

export const message = {
  edited: "edited",
  arrivedLate: "Arrived later",
  notCounted: "Not counted",
  /**
   * Row 638: under my not-counted post (revoked_capability) while this key is removed. It states the two facts without
   * linking them or naming who revoked: the starter can revoke too, and the revocation may predate the removal.
   */
  notCountedRemoved: "Not counted. Your posting was taken back, and you are no longer in the group.",
  firstSeen: "First on this phone",
  copyText: "Copy text",
  /** M1b.5: the not-counted bubble's Copy text, as a button and as the bubble's screen-reader action. */
  copyTextHint: "Copies the text so you can post it again",
  /** Said by the screen reader after a copy. */
  copied: "Copied",
  copyFailed: "Could not copy the text. Try again.",
  tryAgain: "Try again",
} as const;

/** Tab titles (04: three tabs). */
export const tabs = {
  threads: "Threads",
  people: "People",
  group: "Group",
} as const;

export const thread = {
  screenTitle: "Thread",
  empty: "No messages yet.",
  post: "Post",
  write: "Write a message",
  cannotPost: "This phone can't post in this thread.",
  notHeld: "Not on this phone yet.",
  noThreads: "No threads yet.",
  // 04 says "Archived. Read only."; 01 never uses "read", so the banner says what it means instead.
  archived: "Archived. No new messages.",
  slotsFull: "This group has used all 12 threads.",
  /** Day separators (M1b.2), from first-seen time on this phone. */
  today: "Today",
  yesterday: "Yesterday",
  /** The composer while a post is being signed and saved. */
  posting: "Posting",
  /** Screen-reader name for the message list. */
  messages: (title: string | number) => `Messages in ${title}`,
  composerLabel: "Message text",
  /** The unread divider (M1b.4): above the first unread id when the thread opened, with the count then. */
  unreadDivider: (count: number) => `${count} unread`,
  unreadDividerLabel: (count: number) => `${count} unread from here`,
} as const;

/** The Threads tab (04, M1b.1). Every row and pill state has words, so colour is never the only signal. */
export const threadsTab = {
  /** This phone's own key, wherever a name is shown. */
  you: "You",
  /** A key with no name on this phone (01: "Key check" is the fingerprint). */
  keyCheck: (fingerprint: string | number) => `Key check ${fingerprint}`,
  preview: (name: string | number, text: string | number) => `${name}: ${text}`,
  unread: (count: number) => `${count} unread`,
  waiting: (count: number) => `${count} waiting to send`,
  routeNotConnected: "Not connected",
  archivedMark: "Archived",
  archivedSection: (count: number) => `Archived threads (${count})`,
  showArchived: "Show archived threads",
  hideArchived: "Hide archived threads",
  openThread: (title: string | number) => `Open ${title}`,
  pillLabel: (label: string | number) => `Connection: ${label}`,
  pillHint: "Shows the relay details on the Group tab",
  /** The Group name row when no Space is held yet. */
  noGroupName: "Group",
} as const;

/**
 * Thread info (04, M1b.6): counts and size against the rollover limits, and Archive for the moderator. 01:
 * Archive closes a thread to new messages, edits and deletes, with no unarchive, so the confirmation says so.
 */
export const threadInfo = {
  screenTitle: "Thread info",
  /** The thread screen's header button. */
  open: "Info",
  openLabel: "Thread info",
  openHint: "Shows this thread's size, and Archive for the moderator",
  messages: "Messages",
  ops: "Signed entries",
  size: "Size",
  ofLimit: (value: string | number, limit: string | number) => `${value} of ${limit}`,
  row: (label: string | number, value: string | number) => `${label}: ${value}`,
  limitsNote: "Near either limit, a thread is continued in a new thread. This app can't do that yet.",
  archive: "Archive thread",
  archiveHint: "Archives this thread: no new messages, edits or deletes for anyone. Asks first.",
  confirmArchive:
    "Archive this thread for the group? No one can post, edit or delete messages in it again. This can't be undone. Its messages stay in the thread.",
  archiveConfirm: "Archive",
} as const;

/** Long-press sheet items and their confirmations (04). */
export const actions = {
  copy: "Copy",
  edit: "Edit",
  delete: "Delete",
  remove: "Remove as moderator",
  details: "Details",
  archive: "Archive",
  confirmDelete:
    "Delete this message for the group? This can't be undone. Copies already synced stay in the group's signed history.",
  confirmRemove:
    "Remove this message for the group? This can't be undone. Copies already synced stay in the group's signed history.",
  /** The confirmation's button for a moderator remove (04: same sentence, "Remove"). */
  removeConfirm: "Remove",
  cancel: "Cancel",
  /** M1b.3: the sheet's title and the bubble's screen-reader action that opens it. */
  sheetTitle: "Message",
  openSheet: "Message actions",
  openSheetHint: "Opens what you can do with this message",
  /** The composer while it edits one of my messages. */
  editing: "Editing message",
  saveEdit: "Save",
  savingEdit: "Saving",
  editLabel: "Edited message text",
} as const;

/**
 * Message details (04, row 702): where a post sits and why. Partial by design: no Verify action, no delivery
 * and no edit-history count yet (row 715). There are no timestamps; posts are ordered by the group's rule.
 */
export const messageDetails = {
  screenTitle: "Message details",
  author: "Author",
  keyCheck: "Key check",
  messageId: "Message ID",
  standing: "Standing",
  counted: "Counted",
  notCountedWhy: (reason: string) => `Not counted: ${reason}`,
  edited: "Edited",
  yes: "Yes",
  no: "No",
  removed: "Removed",
  removedByAuthor: "Deleted by the author",
  removedByModerator: "Removed by a moderator",
  whyTitle: "Why it is here",
  whyDefault: "Posts are ordered by the group's shared rule, not by time, so a post's place does not depend on when it reached this phone.",
  // The read marker records what this phone marked, not what was on screen (row 656), so never "shown".
  whyArrivedLate: "It was unread and sorted above a post this phone had already marked.",
  // 03: my own not-counted posts follow the counted timeline, in the group's order among themselves.
  whyNotCounted: "The group does not count this post, so this phone lists it after the counted posts, not in its place in the group's order.",
  gone: "This message is no longer in the thread.",
} as const;

/** Relay section of the Group tab (04). */
export const relay = {
  title: "Relay",
  syncNow: "Sync now",
  pauseSync: "Pause sync",
  resumeSync: "Turn sync on",
  pauseSyncHint: "While on, this phone keeps new messages here and does not contact the relay",
  address: "Relay address",
  noAddress: "No relay set up on this phone",
  /** The Space's own route, listed before the threads. */
  groupRoute: "Group",
  waitingTotal: (count: number) => `${count} waiting to send`,
  nothingWaiting: "Nothing waiting to send",
  lastSync: (time: string | number) => `Last synced ${time}`,
  /** One route's connection, in words (03: per-route state). */
  connection: {
    idle: "Not connecting",
    connecting: "Connecting",
    live: "Connected",
    reconnecting: "Reconnecting",
    refused: "Relay refused this phone",
    /** shell-kit row 257: the last merge did not fit on this phone; paused until Sync now. */
    full: "Paused: this phone could not hold more. Sync now to try again",
  } satisfies Record<LinkRouteStatus["connection"], string>,
  /** A live route whose last sync failed (row 662): the connection is up, the sync was not. */
  syncFailed: "Connected, last sync failed",
  row: (label: string | number, connection: string | number, waiting: number) =>
    waiting > 0 ? `${label}: ${connection} · ${waiting} waiting` : `${label}: ${connection}`,
} as const;

/**
 * The Safety card (04 Group tab): what is and is not protected, in plain lines. It claims no encryption, no
 * removal from other phones and no availability. For a lost admin phone it says only what Plan 178 says
 * (Founder loss): not survived today, and handing admin over beforehand is the only handoff.
 */
export const safety = {
  title: "Safety",
  relayOperator: "Everything in this group is readable by the relay operator, who can also take the relay offline.",
  phoneLost: "There is no recovery if this phone is lost. Its key can't be brought back.",
  adminLost:
    "If the admin's phone is lost, the group does not survive that today. Handing admin to someone else beforehand is the only handoff.",
  textOnly: "Text only. No photos, files or voice.",
  history: "Delete and Remove take a message out of view for the group. Copies already synced stay in its signed history.",
} as const;

/** The My key card (04 Group tab): key check, where the key is kept, and that it stays on this phone. */
export const myKey = {
  title: "My key",
  keychain: "Kept in this phone's Keychain.",
  demoSeed: "A test key this build loaded. It is not kept in the Keychain.",
  notMovable: "It can't be moved to another phone.",
} as const;

/** The Group tab's summary card (04 GroupSummary): counts and this key's roles, in words. */
export const groupTab = {
  noGroup: "No group on this phone yet.",
  members: (count: number) => (count === 1 ? "1 member" : `${count} members`),
  threads: (used: number, total: number) => `${used} of ${total} threads`,
  roles: (roles: string | number) => `You are ${roles}`,
  noRole: "You hold no role here",
  role: { admin: "admin", moderator: "moderator", member: "a member" },
  exportTitle: "Export",
  exportHint: "Writes this phone's copy of the group's signed history to a file, then opens the share sheet",
} as const;

/** Export on the Group tab (04): the D-31 file. */
export const exportFile = {
  saved: (name: string | number) => `Saved as ${name}`,
  writeFailed: "Could not save the file on this phone, so the share sheet has the text instead.",
} as const;

/**
 * Verify & audit (04 Group tab): per replica, read-only. This is the one screen where protocol words are allowed,
 * so reasons are the judge's raw codes and the facts use the protocol's names.
 */
export const audit = {
  screenTitle: "Verify & audit",
  open: "Verify & audit",
  openHint: "Shows every signed entry count, grant and entry that does not count, per thread",
  intro: "Nothing on this screen can be changed. Protocol terms are used here.",
  groupSection: "Group",
  ops: "Signed entries (ops)",
  frontier: "Frontier",
  noFrontier: "None",
  generation: "Relay generation",
  matchesRelay: "Matches relay",
  yes: "Yes",
  no: "No",
  notCompared: "Not compared yet",
  /** The last comparison no longer describes this phone: a local change, or a sync that did not finish. */
  notCurrent: "Changed since the last comparison. Sync to compare again.",
  grants: "Grants",
  noGrants: "No grants held.",
  grantState: {
    usable: "usable",
    revoked: "revoked",
    lapsed: "lapsed",
    not_usable: "not usable",
  } satisfies Record<GrantState, string>,
  grantLine: (who: string | number, ops: string | number, state: string | number) => `${who} · ${ops} · ${state}`,
  roles: (roles: string | number) => `roles ${roles}`,
  notCounted: "Not counted",
  allCounted: "Every entry counts.",
  notCountedLine: (id: string | number, reason: string | number) => `${id} · ${reason}`,
  fact: (label: string | number, value: string | number) => `${label}: ${value}`,
  empty: "No group data on this phone yet.",
} as const;

/** People tab (04, M2.4). */
export const people = {
  onlyMe: "Just you so far.",
  you: "you",
  startedGroup: "Started this group",
  admin: "Admin",
  moderator: "Moderator",
  removing: "Removing…",
  invite: "Invite",
  inProgress: "Invitations in progress",
  outstanding: "Invitations not yet used",
  resume: "Resume",
  revoke: "Revoke",
  /** An outstanding invitation with no ceremony on this phone (made on another phone, or its ceremony was cancelled). */
  outstandingLine: (name: string | number) => `Invitation for ${name}`,
  personTitle: "Person",
  keyCheckLine: (check: string | number) => `Key check ${check}`,
  nameYouGave: "Name you gave",
  namePlaceholder: "A name only this phone shows",
  save: "Save",
  clear: "Clear",
  saved: "Saved on this phone",
  // Row 638: the Person screen's member actions and their confirmations. Each confirmation says what can't be
  // undone. A removal does not stop the relay from accepting their key or serving them the group (relay admission
  // is unchanged, 05 G-1(c)), so the copy never says they stop receiving messages.
  removeMember: "Remove from group",
  removeMemberConfirm: "Remove",
  makeModerator: "Make moderator",
  makeModeratorConfirm: "Make moderator",
  transferAdmin: "Transfer admin",
  transferAdminConfirm: "Transfer admin",
  actionDone: "Saved on this phone. It reaches the group when it reaches the relay.",
  confirmRemoveMember: (name: string | number) =>
    `Remove ${name} from the group? Their posts already on this phone keep counting. Any this phone has not received yet, and any they make later, stop counting for everyone. ` +
    `This can't be undone: what stops counting stays uncounted. To let them back in, an admin has to send them a new invitation. They keep everything already on their phone, ` +
    `and the relay may still let their key connect.`,
  confirmMakeModerator: (name: string | number) =>
    `Make ${name} the moderator of the group and of every thread on this phone? You stop being moderator. This can't be undone by you: only ${name} can hand it back.`,
  confirmTransferAdmin: (name: string | number) =>
    `Make ${name} the admin? You stop being admin and can no longer invite or remove people. This can't be undone by you: only ${name} can hand it back.`,
} as const;

/** Recovery offers on the problem screens (04): export, and re-sync from the relay into a fresh store. */
export const recovery = {
  export: "Save group data to a file",
  exportTitle: "Treehouse group data",
  resync: "Re-sync from relay",
  resyncTitle: "Re-sync from relay?",
  confirmResync:
    "This phone starts a fresh copy of the group from the relay. The saved data that failed its check stays on this phone and is not used. Messages in it that never reached the relay are not sent, and the saved file does not hold them.",
  confirm: "Re-sync",
  cancel: "Cancel",
  carryOverFailed: "Group data from the earlier version of this app failed its check and was not moved. It stays on this phone.",
} as const;

/** One line per SessionStatus phase (04, Problem screens); empty for the ordinary member phase. */
export const phaseCopy: Record<SessionPhase, string> = {
  no_key: "This phone has no key yet.",
  key_only: NO_GROUP_YET,
  joining: "You are invited. Joining finishes when the admin admits this phone.",
  member: "",
  removed: "You've been removed from this group. What's on this phone stays readable.",
  identity_mismatch: "The key on this phone doesn't match the saved group.",
  history_invalid: HISTORY_INVALID,
};

/**
 * The identity_mismatch problem line by reason (04 Problem screens, M1b.2). Each says what is true on this
 * phone; none offers a reset, since the app never replaces a key or deletes held history on its own.
 */
export const identityMismatchCopy: Record<IdentityMismatchReason, string> = {
  key_unavailable: "This phone's key can't be opened right now. Unlock the phone and open Treehouse again.",
  key_missing: "This phone holds a saved group but not the key that goes with it.",
  outbox_other_key: phaseCopy.identity_mismatch,
};

/**
 * The cannot-post bar (04 Thread screen, M1b.5): replaces the composer with the reason and who can fix it.
 * One line per reason the timeline gives for `post`; a reason without a line fails `tsc`.
 */
export const cannotPostCopy: Record<PostRefusalReason, string> = {
  "thread ended": THREAD_ENDED,
  "group ended": GROUP_ENDED,
  revoked_capability: "The admin took back posting in this thread from you. Only the admin can give it back.",
  lease_expired: "Your posting in this thread didn't renew in time. Ask the admin to renew it.",
  no_capability: "You were not given posting in this thread. Ask the admin.",
  not_holder: "Posting here needs a role that has moved to someone else. Ask the admin.",
  identity_unavailable: "This phone's key can't be opened right now. Unlock the phone and open Treehouse again.",
  "archived thread": thread.archived,
  removed: phaseCopy.removed,
};

/** Every refusal any command or ability can give. */
export type AllRefusalReasons = AnyCommandRefusal | AbilityRefusal;

/** Exactly one line of copy per refusal reason (03, Commands). A reason without copy fails `tsc`. */
export const refusalCopy: Record<AllRefusalReasons, string> = {
  // App-level reasons.
  identity_unavailable: "This phone's key is not available right now.",
  no_capability: "This phone can't do this in this group. Ask the admin.",
  empty_text: "Write something first.",
  text_too_long: "Messages can be up to 4,000 characters.",
  malformed_text: "This text has a character that can't be signed. Remove it and try again.",
  storage_failed: "This phone couldn't save that. Nothing was sent.",
  op_too_large: "This is too large for the relay to take. Nothing was signed or sent.",
  history_invalid: HISTORY_INVALID,
  not_open: "Treehouse is still opening.",
  link_failed: "The relay connection hit an error. Try again.",
  identity_mismatch: "The key on this phone doesn't match the saved group. Nothing was signed or sent.",
  // Export and revoke both refuse no_space; the line covers both.
  no_space: "There is no group data on this phone yet.",
  already_revoked: "That invitation was already revoked.",
  already_admitted: "That invitation was already used: the group admitted them with it.",
  export_failed: "The group data on this phone failed its check, so no file was made.",
  // The six pinned application denials, in 03's wording.
  "missing or not-causal target": "That message isn't on this phone yet.",
  "quarantined target": "That message doesn't count in the group, so it can't be changed.",
  "wrong target kind or thread": "That can't be changed this way.",
  "wrong author": "Only the person who wrote a message can change it.",
  "already tombstoned": "That message was already removed.",
  "archived thread": "This thread is archived. It takes no new messages or changes.",
  // The judge's capability and authority reasons.
  capability_not_visible: "What lets you do this hasn't reached this phone yet. Sync and try again.",
  capability_wrong_audience: "That was given to a different key.",
  invalid_capability: "What lets you do this is not valid.",
  lease_expired: "Your access didn't renew in time. Ask the admin.",
  malformed_command: "This action is not well formed.",
  not_holder: "Only the current holder of that role can do this.",
  operation_not_granted: "You were not given this action in this group.",
  revoked_capability: "The admin took this away from you.",
  role_not_granted: "This needs a role you don't have.",
  stale_holder: "That role has moved to someone else.",
  wrong_replica: "That belongs to another thread or group.",
  quarantined: "The group's rules would not count this.",
  // Row 638: a removed key, member actions and role handovers.
  removed: "You were removed from this group, so this phone signs nothing in it.",
  "thread ended": THREAD_ENDED,
  "group ended": GROUP_ENDED,
  transfer_not_holder: "That role had already moved to someone else.",
  double_transfer: "That role was handed on twice at once. Only one handover counts.",
  invalid_transfer: "That role handover is not valid.",
  unauthorized_revoke: "Only the person who gave that access, or the group's starter, can take it back.",
  self: "You can't do that to yourself.",
  not_a_member: "That key is not in this group.",
  is_root: "The person who started this group can't be removed.",
  holds_role: "Hand their admin or moderator role to someone else first.",
  grant_not_revocable: "Someone else gave this person access, so only they or the group's starter can take it back.",
  grant_has_dependents: "This person passed access on to someone else. Removing them would take that away too, and this app can't do that yet.",
  already_holds_role: "They already have that role.",
  thread_not_available: "A thread in this group is not on this phone yet. Sync and try again.",
  history_changed: "The group changed while this phone was signing. Nothing was saved. Try again.",
  removal_incomplete: "The group changed while this phone was saving the removal. Part of it is saved, and access they were given meanwhile may still count.",
  transfer_incomplete: "The group changed while this phone was saving the handover. Part of it is saved. Try again to finish it.",
};

/** 04 Onboarding: key creation failed. No fallback to a weaker key; Retry only. */
export const KEY_CREATION_FAILED = "This phone could not create a secure key.";

/**
 * Onboarding (04, M2.1): Welcome, the Trust card, key creation and Choose. The trust card is the approved
 * hosting sentence and three plain points. 04's "no account" point is said without that word (01 never
 * uses it): the safety card's lost-phone line already says it plainly.
 */
export const onboarding = {
  welcomeTitle: "Treehouse",
  welcome: "A group is a few people who talk in shared threads, kept in step through one relay.",
  continue: "Continue",
  trustTitle: "Before you start",
  trustPoints: [
    "Your key lives on this phone only. Nobody else holds it, not even the relay.",
    safety.phoneLost,
    safety.textOnly,
  ],
  createKey: "Create this phone's key",
  creatingKey: "Creating key",
  retry: "Retry",
  keyReady: (check: string | number) => `This phone's key is ready. Key check ${check}.`,
  chooseTitle: "Join or start",
  join: "Join a group",
  startTitle: "Start a group",
  startNotHere: "A relay operator sets up new groups for now. Ask the person who runs your relay, then join it here.",
  keyUnavailableTitle: "Key not available",
  keyMismatchTitle: "Key doesn't match",
} as const;

/** The joiner's ceremony screens (04 Join ceremony, M2.2), text hand-offs (Share, Copy, Paste). */
export const joinFlow = {
  screenTitle: "Join a group",
  requestTitle: "Show your join request",
  requestBody: "Send this to the group's admin. It holds only this phone's public key.",
  share: "Share",
  copy: "Copy",
  copied: "Copied",
  next: "Next",
  offerTitle: "Paste the offer",
  offerBody: "The admin sends an offer back. Copy it, then paste it here.",
  paste: "Paste",
  pasteEmpty: "There is no text to paste. Copy the offer first.",
  reviewTitle: "Review",
  reviewGroup: (check: string | number) => `Group check ${check}`,
  reviewRelay: (address: string | number) => `Relay ${address}`,
  reviewThreads: (count: number) => (count === 1 ? "1 thread" : `${count} threads`),
  reviewThread: (check: string | number, archived: boolean) => (archived ? `Thread check ${check} (archived)` : `Thread check ${check}`),
  confirm: "Confirm",
  cancel: "Cancel",
  checkingTitle: "Checking",
  checkingBody: "Fetching the group from the relay and checking the invitation.",
  acceptanceTitle: "Show your acceptance",
  acceptanceBody: "Send this to the admin. It is signed by this phone's key and names only this invitation.",
  waitingTitle: "Waiting to be admitted",
  waitingBody: "The admin admits this phone next. Nothing more is needed here until then.",
  refusedThreads: (checks: string | number, count: number) =>
    `The relay does not let this phone into ${count === 1 ? "thread check" : "thread checks"} ${checks}, so joining cannot finish. Tell the admin, then reconnect.`,
  reconnect: "Reconnect",
  syncNow: "Sync now",
  readyTitle: "You're in",
  readyBody: "This phone is now a member of the group.",
  open: "Open",
  tryAgain: "Try again",
  startOver: "Start over",
  unknownStepBody: "This phone saved an invitation state that this version of the app does not recognise. Discard it to start the join again.",
  updateTitle: "Update the app",
  updateBody:
    "This phone has a group saved with another key, in a state that this version of the app does not recognise. Update the app to continue. Nothing has been deleted.",
  discardSaved: "Discard saved invitation",
  discardGroup: "Leave this invitation",
  discardGroupConfirm:
    "Leave this invitation? This phone stops showing this group and you can join another. Your key stays on this phone and nothing is erased.",
  discardGroupAction: "Leave",
  discardBlocked: "This phone has posts that were not sent, so it cannot leave this group yet.",
  rejoinAction: "Join again",
  rejoinContinue: "Continue joining again",
  rejoinTitle: "Join again",
  rejoinBody:
    "This phone is no longer a member of its group. Send this join request to the admin. When a new offer comes back, copy it, then paste it here. What is on this phone stays.",
  rejoinCancel: "Stop joining again",
  backToGroup: "Back to the group",
  reconnecting: "Connecting to the relay.",
} as const;

/** The admin's Invite ceremony (04 Invite ceremony, M2.4), text hand-offs (Paste, Share, Copy). */
export const inviteFlow = {
  screenTitle: "Invite",
  pasteRequestTitle: "Paste their join request",
  pasteRequestBody: "Ask the person joining to send you the join request their phone shows. Copy it, then paste it here.",
  paste: "Paste",
  pasteEmpty: "There is no text to paste. Copy their text first.",
  confirmTitle: "Is this them?",
  confirmBody: (check: string | number) =>
    `Key check ${check}. Ask them to say the key check their phone shows, and compare the two aloud before you go on.`,
  nameLabel: "Name you give them",
  namePlaceholder: "Their name, shown only on this phone",
  createInvitation: "Create invitation",
  cancel: "Cancel",
  onRelayTitle: "Putting the invitation on the relay",
  onRelayBody: "Their phone can only check the invitation once the relay holds it.",
  offlineLine: "This phone is not connected to the relay. The invitation waits here until it reaches the relay.",
  syncNow: "Sync now",
  offerTitle: "Show the offer",
  offerBody: "Send this offer to them. It names this group's relay and their invitation, and holds no key.",
  share: "Share",
  copy: "Copy",
  copied: "Copied",
  next: "Next",
  pasteAcceptanceTitle: "Paste their acceptance",
  pasteAcceptanceBody: "Their phone shows an acceptance once it has checked the invitation. Copy it, then paste it here.",
  admitTitle: "Admit",
  admitBody: (name: string | number) => `Admit ${name} as a member. They can post in every thread the invitation covers.`,
  levelMember: "Member",
  admit: "Admit",
  doneTitle: "Done",
  doneSaved: "Saved on this phone. Their phone can finish once the relay has the admission.",
  doneOnRelay: "On relay. Their phone can now finish joining.",
  doneRemoved: "They are no longer a member of this group, so their phone cannot finish joining with this invitation.",
  doneStale:
    "This invitation no longer matches the group (a thread was added since, or they can no longer post in one of its threads). If their phone has not finished joining, it cannot finish with this invitation.",
  removedStep: "No longer a member",
  staleStep: "Invitation out of date",
  close: "Close",
  revokeInvitation: "Revoke invitation",
  revokedTitle: "Invitation revoked",
  revokedBody: "This invitation was revoked. Its offer no longer works. Cancel ends this invitation on this phone.",
  // Row 672: a revoke waiting on this phone does not stop another admin's admit; it counts once it reaches the relay.
  confirmRevoke: (name: string | number) =>
    `Revoke the invitation for ${name}? Their offer stops working once the revoke reaches the relay. If another admin admits them first, the admission still counts.`,
  revokeConfirm: "Revoke",
  revokedStep: "Invitation revoked",
  admittedTitle: "Already admitted",
  admittedBody: "The group already admitted them with this invitation, so there is nothing left to do here. Cancel ends it on this phone.",
  admittedStep: "Already admitted",
} as const;

/** Step labels on the People tab's Invitations in progress, one per saved admin step (M2.4). */
export const adminStepLabel: Record<AdminStep, string> = {
  request_scanned: "Is this them?",
  invitation_saved: "Putting the invitation on the relay",
  invitation_on_relay: "Offer ready",
  offer_shown: "Waiting for their acceptance",
  acceptance_scanned: "Ready to admit",
  admission_saved: "Admitted, saved on this phone",
  admission_on_relay: "Admitted, on relay",
};

/**
 * One line per way a ceremony step can stop (03, Enrollment ceremony). A reason without a line fails `tsc`.
 * The artifact errors say what was pasted; the review reasons say what the group's history shows.
 */
export const ceremonyRefusalCopy: Record<CeremonyRefusal, string> = {
  wrong_recipient: "This offer was made for a different phone.",
  revoked: "This invitation was revoked. Ask the admin for a new one.",
  stale_scope: "A thread was added since this invitation. Ask the admin for a new one.",
  offer_scope_mismatch: "The offer's threads do not match the invitation. Ask the admin for a new offer.",
  invitation_not_found: "The invitation is not on the relay yet. Ask the admin to sync, then try again.",
  invitation_not_honored: "The group's rules do not count this invitation.",
  member_removed: "Removed from the group after this invitation was made. A new invitation is needed.",
  already_admitted: "The group already admitted them with an invitation, so there is none to give again.",
  admission_incomplete: "They were let in, but not to every thread yet. Tap Admit again to finish.",
  grant_revoked: "Posting in a thread this invitation covers was taken back, so this invitation can't give it again.",
  grant_expired: "Posting for this phone in a thread did not renew in time.",
  invalid_acceptance: "This acceptance is not signed by the invited phone.",
  thread_key_unavailable: "This phone has no lasting access to pass on for a thread in this group, so it can't admit new members.",
  thread_scope_exceeds_routes: "This group has more threads than an invitation can cover right now.",
  thread_not_available: "A thread in this group is not on this phone yet. Sync and try again.",
  route_replica_mismatch: "The offer's relay addresses do not match its threads.",
  routes_not_configured: "This phone has no relay address for the group.",
  invalid_route: "The offer holds a relay address this app does not accept.",
  invalid_local_realm: "The offer's relay name for this phone is not valid.",
  wrong_replica: "That belongs to a different group.",
  no_capability: "This phone can't do this in this group.",
  not_holder: "Only the current admin can do this. That role has moved to someone else.",
  removed: "You were removed from this group, so this phone signs nothing in it.",
  "thread ended": THREAD_ENDED,
  "group ended": GROUP_ENDED,
  identity_unavailable: "This phone's key is not available right now.",
  identity_mismatch: "The key on this phone doesn't match the saved group. Nothing was signed.",
  history_invalid: HISTORY_INVALID,
  storage_failed: "This phone couldn't save that step. Try again.",
  op_too_large: "That step is too large for the relay to take. Nothing was signed.",
  relay_refused: NO_RELAY_ACCESS,
  not_open: "That step is not open yet.",
  quarantined: "The group's rules would not count this.",
  wrong_product: "That is not the text this step needs. Check you pasted the right one.",
  invalid_artifact_format: "That text is not from Treehouse.",
  unsupported_artifact_version: "That text is from a different version of Treehouse.",
  invalid_artifact_payload: "That text is damaged or incomplete. Copy it again.",
  artifact_too_large: "That text is too long to be a Treehouse invitation step.",
  secret_field: "That text holds a field that must never be shared, so it was refused.",
};
