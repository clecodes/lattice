/**
 * Parse one carrier message, refusing every number spelling the BEAM's JSON reader refuses,
 * wherever it stands. The BEAM reads a number written with a fraction or an exponent as a
 * float, which no integer position of an op frame admits; `JSON.parse` folds `3.0` or `1e2` to the
 * integer. In a message that carries op frames such a token is therefore read as a fraction, so
 * every integer position refuses it as the BEAM does. Other messages keep their numbers.
 */
export declare function parseCarrierMessage(text: string): unknown;
