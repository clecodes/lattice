/**
 * Refuse JSON text that holds an unpaired surrogate, written as a character or as an escape, in any
 * string or key, as the BEAM's JSON reader does (row 807). `text` must already have parsed, so that
 * a backslash stands only inside a string. It reads the text, not the value, so a member that a
 * later one of the same name replaces is covered.
 */
export declare function refuseUnpairedSurrogates(text: string): void;
/**
 * Parse one carrier message, refusing every number spelling the BEAM's JSON reader refuses,
 * wherever it stands. The BEAM reads a number written with a fraction or an exponent as a
 * float, which no integer position of an op frame admits; `JSON.parse` folds `3.0` or `1e2` to the
 * integer. In a message that carries op frames such a token is therefore read as a fraction, so
 * every integer position refuses it as the BEAM does. Other messages keep their numbers. Text with
 * an unpaired surrogate is refused whatever the message is.
 */
export declare function parseCarrierMessage(text: string): unknown;
