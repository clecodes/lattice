import assert from "node:assert/strict";
import { pollUntil } from "./support/poll";

const answers = (...list: (string | Error)[]) => async () => {
  const next = list.length > 1 ? list.shift()! : list[0]!;
  if (next instanceof Error) throw next;
  return next;
};
const lines: string[] = [];
const quick = { ms: 1_000, every: 1, log: (line: string) => void lines.push(line) };
const slow = [new Error("carrier connect timeout"), new Error("carrier peer error: unavailable")];

await pollUntil("ids", answers(...slow, "one missing", ""), quick);
assert.deepEqual(lines, ["NOTE ids: 2 slow relay reads retried"]);
await pollUntil("ids", answers("one missing", ""), quick);
assert.equal(lines.length, 1, "nothing is reported when no read was slow");

for (const message of ["carrier peer error: unauthenticated", "carrier hello: wrong key", "x carrier connect timeout"])
  await assert.rejects(pollUntil("ids", answers(new Error(message), ""), quick), { message });

await assert.rejects(pollUntil("ids", answers(slow[1]!), { ...quick, ms: 20 }),
  /^Error: timed out waiting for ids: carrier peer error: unavailable \(\d+ slow relay reads\)$/);
await assert.rejects(pollUntil("ids", answers("one missing"), { ...quick, ms: 20 }), /ids: one missing \(0 slow relay reads\)/);
console.log("PASS polling retries only slow relay reads, within its deadline, and reports them");
