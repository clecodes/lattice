import type { LocalStore } from "../../local/local_store";
import { ok, refuse } from "../outcomes";
import type { LinkRefusal, Outcome } from "../outcomes";
import type { FeedState, RelayLink } from "../ports";

// Link commands (03): goOnline, goOffline, syncNow over the RelayLink. The person's choice is the
// `syncEnabled` setting (the Offline pill). History that failed its check never goes online, so nothing more
// is merged into it. Route states stay shell-kit's; a refused or reconnecting route is not a refusal here.

export interface LinkContext {
  link: RelayLink;
  local: LocalStore;
  historyOk(): boolean;
  /** False when the key and the held history disagree (02 Invariant 8): nothing goes online. */
  identityOk(): boolean;
  /**
   * True while the session keeps the link stopped for a reason that is not the person's choice: the app is in
   * the background, or the session has closed. goOnline asks after its settings write, so a stop that landed
   * during the write is not undone by the start that follows it.
   */
  stopped(): boolean;
}

async function attempt(step: () => Promise<FeedState>): Promise<Outcome<FeedState, LinkRefusal>> {
  try {
    return ok(await step());
  } catch {
    return refuse("link_failed");
  }
}

async function setSync(ctx: LinkContext, enabled: boolean): Promise<LinkRefusal | null> {
  try {
    await ctx.local.setSetting("syncEnabled", enabled);
    return null;
  } catch {
    return "storage_failed";
  }
}

/** Turn sync on: start the link (its feed syncs on start). */
export async function goOnline(ctx: LinkContext): Promise<Outcome<FeedState, LinkRefusal>> {
  if (!ctx.historyOk()) return refuse("history_invalid");
  if (!ctx.identityOk()) return refuse("identity_mismatch");
  const failed = await setSync(ctx, true);
  if (failed) return refuse(failed);
  // The app went to the background, or the session closed, while the setting was being saved: the link stays
  // stopped. The choice is saved, so the next foreground (or the next session) starts it.
  if (ctx.stopped()) return ok(ctx.link.state());
  return attempt(async () => {
    await ctx.link.start();
    return ctx.link.state();
  });
}

/** Turn sync off: stop the link and close its sockets. Saved posts stay on this phone. */
export async function goOffline(ctx: LinkContext): Promise<Outcome<FeedState, LinkRefusal>> {
  const failed = await setSync(ctx, false);
  if (failed) return refuse(failed);
  return attempt(async () => {
    await ctx.link.stop();
    return ctx.link.state();
  });
}

/**
 * Lifecycle (03): the app came to the foreground. Start the feed and sync once, but only when the person has
 * sync on and the history and key allow it; otherwise report the idle state. Never writes `syncEnabled`.
 */
export async function foreground(ctx: LinkContext): Promise<Outcome<FeedState, LinkRefusal>> {
  if (!ctx.historyOk() || !ctx.identityOk() || !ctx.local.setting("syncEnabled")) return ok(ctx.link.state());
  return attempt(async () => {
    await ctx.link.start();
    return ctx.link.syncNow();
  });
}

/** Lifecycle (03): the app went to the background. Stop the feed and close sockets; `syncEnabled` stays. */
export async function background(ctx: LinkContext): Promise<Outcome<FeedState, LinkRefusal>> {
  return attempt(async () => {
    await ctx.link.stop();
    return ctx.link.state();
  });
}

/**
 * Sync now. While sync is off the link dials nothing and reports its idle state. While sync is on, the feed is
 * started first, as on foreground: a start that failed (goOnline or foreground with the relay unreachable) left
 * `syncEnabled` on and no feed, and Sync now is how the person retries it. start() does nothing to a running feed.
 */
export async function syncNow(ctx: LinkContext): Promise<Outcome<FeedState, LinkRefusal>> {
  if (!ctx.historyOk()) return refuse("history_invalid");
  if (!ctx.identityOk()) return refuse("identity_mismatch");
  if (!ctx.local.setting("syncEnabled")) return ok(ctx.link.state());
  // In the background, or closed: the link stays stopped (no background work). The next foreground starts it.
  if (ctx.stopped()) return ok(ctx.link.state());
  return attempt(async () => {
    await ctx.link.start();
    return ctx.link.syncNow();
  });
}
