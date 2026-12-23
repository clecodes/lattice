import { setTimeout as delay } from "node:timers/promises";

// The two ways a relay that is only slow answers one read: no connection within the dial timeout, or a log
// holder too busy to reply. Any other error is a real failure.
const SLOW = /^(carrier connect timeout|carrier peer error: unavailable)$/;

/**
 * Ask `missing` until it returns "" (nothing is missing), for at most `ms`. A slow relay read counts as "not
 * yet" (row 816), and how many there were is always reported, so a slow relay does not go unseen.
 */
export async function pollUntil(
  what: string,
  missing: () => Promise<string>,
  { ms = 60_000, every = 250, log = console.log }: { ms?: number; every?: number; log?: (line: string) => void } = {},
): Promise<void> {
  const deadline = Date.now() + ms;
  let slow = 0;
  for (;;) {
    let why: string;
    try {
      why = await missing();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!SLOW.test(message)) throw error;
      slow += 1;
      why = message;
    }
    if (why === "") {
      if (slow > 0) log(`NOTE ${what}: ${slow} slow relay ${slow === 1 ? "read" : "reads"} retried`);
      return;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${why} (${slow} slow relay reads)`);
    await delay(every);
  }
}
