export declare function hashEvidenceFile(path: string): string;
export declare function writeJsonEvidence(path: string, value: unknown): {
    path: string;
    bytes: number;
    sha256: string;
};
