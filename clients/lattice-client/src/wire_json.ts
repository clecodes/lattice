// A string, so that nothing inside one is taken for a number, or a number token.
const stringOrNumber = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/**
 * Parse one carrier message. The BEAM reads a number written with a fraction or an exponent as a
 * float, which no integer position of an op frame admits; `JSON.parse` folds `3.0` or `1e2` to the
 * integer. In a message that carries op frames such a token is therefore read as a fraction, so
 * every integer position refuses it as the BEAM does. Other messages keep their numbers.
 */
export function parseCarrierMessage(text: string): unknown {
  const message: unknown = JSON.parse(text);
  if (message === null || typeof message !== "object" || (message as { type?: unknown }).type !== "ops") return message;
  let folded = false;
  const spelled = text.replace(stringOrNumber, (token) => {
    if (token[0] === '"' || !/[.eE]/.test(token) || !Number.isInteger(Number(token))) return token;
    folded = true;
    return "0.5";
  });
  return folded ? JSON.parse(spelled) : message;
}
