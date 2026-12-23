/**
 * The frame readers' rule for text escapes (row 807): no unpaired surrogate, as a character or as
 * an escape, in any string or key. `text` must already have parsed, so that a backslash stands only
 * inside a string.
 */
export declare function refuseUnpairedSurrogates(text: string): void;
/** `JSON.parse` for text from outside the process, under the frame readers' rule for text escapes. */
export declare function parseOutsideJson(text: string): unknown;
/**
 * Parse one carrier message, refusing every number spelling the BEAM's JSON reader refuses,
 * wherever it stands. The BEAM reads a number written with a fraction or an exponent as a
 * float, which no integer position of an op frame admits; `JSON.parse` folds `3.0` or `1e2` to the
 * integer. In a message that carries op frames such a token is therefore read as a fraction, so
 * every integer position refuses it as the BEAM does. Other messages keep their numbers.
 */
export declare function parseCarrierMessage(text: string): unknown;
