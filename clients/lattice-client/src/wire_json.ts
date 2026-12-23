const number = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** Where the string that opens at `open` ends: after the first quote an even run of backslashes precedes. */
function stringEnd(text: string, open: number): number {
  for (let quote = text.indexOf("\"", open + 1); ; quote = text.indexOf("\"", quote + 1)) {
    let run = quote;
    while (text[run - 1] === "\\") run -= 1;
    if ((quote - run) % 2 === 0) return quote + 1;
  }
}

/** Rewrites the number tokens of valid JSON text, leaving whatever is inside a string alone. */
function mapNumbers(text: string, map: (token: string) => string): string {
  const parts: string[] = [];
  for (let at = 0; at < text.length;) {
    const open = text.indexOf("\"", at);
    const end = open === -1 ? text.length : open;
    parts.push(text.slice(at, end).replace(number, map));
    at = open === -1 ? end : stringEnd(text, open);
    parts.push(text.slice(end, at));
  }
  return parts.join("");
}

const maxIntegerSpelling = 1024;

/** Jason refuses a fraction or exponent spelling no float holds, and an integer longer than this. */
function readableNumber(token: string): boolean {
  return /[.eE]/.test(token) ? Number.isFinite(Number(token)) : token.length <= maxIntegerSpelling;
}

const unpairedCharacter = /[\uD800-\uDFFF]/u;
// Every escape of valid JSON text in order; a surrogate escape takes the low one that follows it.
const stringEscape = /\\(?:u([dD][89a-fA-F][0-9a-fA-F]{2})(\\u[dD][c-fC-F][0-9a-fA-F]{2})?|[^])/g;

/**
 * The frame readers' rule for text escapes (row 807): no unpaired surrogate, as a character or as
 * an escape, in any string or key. `text` must already have parsed, so that a backslash stands only
 * inside a string.
 */
export function refuseUnpairedSurrogates(text: string): void {
  const refuse = (): never => { throw new Error("unpaired surrogate in JSON text"); };
  if (unpairedCharacter.test(text)) refuse();
  for (const [, first, low] of text.matchAll(stringEscape)) {
    if (first !== undefined && (low === undefined || !/^.[89abAB]/.test(first))) refuse();
  }
}

/** `JSON.parse` for text from outside the process, under the frame readers' rule for text escapes. */
export function parseOutsideJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  refuseUnpairedSurrogates(text);
  return value;
}

/**
 * Parse one carrier message, refusing every number spelling the BEAM's JSON reader refuses,
 * wherever it stands. The BEAM reads a number written with a fraction or an exponent as a
 * float, which no integer position of an op frame admits; `JSON.parse` folds `3.0` or `1e2` to the
 * integer. In a message that carries op frames such a token is therefore read as a fraction, so
 * every integer position refuses it as the BEAM does. Other messages keep their numbers.
 */
export function parseCarrierMessage(text: string): unknown {
  const message = parseOutsideJson(text);
  const carriesOps = message !== null && typeof message === "object" && (message as { type?: unknown }).type === "ops";
  let folded = false;
  const spelled = mapNumbers(text, (token) => {
    if (!readableNumber(token)) throw new Error("unsupported number spelling");
    if (!carriesOps || !/[.eE]/.test(token) || !Number.isInteger(Number(token))) return token;
    folded = true;
    return "0.5";
  });
  return folded ? JSON.parse(spelled) : message;
}
