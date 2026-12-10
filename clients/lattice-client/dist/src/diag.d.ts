export type DiagEntry = {
    site: string;
    cls?: string | undefined;
    msg?: string | undefined;
    stack?: string | undefined;
    mem?: number;
    rss?: number;
    t: number;
    note?: string | undefined;
};
export declare function diag(site: string, err?: unknown, note?: string): void;
export declare function diagDump(): DiagEntry[];
export declare function diagReset(): void;
