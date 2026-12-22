export declare function canonicalUint64Text(value: unknown): value is string;
export declare function canonicalUint64Scalar(value: unknown): value is number | string;
export declare function parseCanonicalUint64(value: unknown): bigint;
export declare function canonicalHighUint64Text(value: unknown): value is string;
/** Complete portable wire admission: small values use JSON numbers. */
export declare function portableUint64Scalar(value: unknown): value is number | string;
/** One logical tick as the judge compares it. Evidence kept as JSON holds a number or decimal text. */
export declare function tickBigInt(value: bigint | number | string): bigint;
