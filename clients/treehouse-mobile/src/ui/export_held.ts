import type { TreehouseSession } from "../session/session";
import { exportFile, recovery, refusalCopy } from "./strings";

// Export (04 recovery and Group tab, M1b.7), without React or a native import so Core tests can run it: write the
// held Space frames to a file and share that file. The export belongs to the app session it started from. Once
// that session is replaced (a demo role or origin switch, a re-sync), nothing more is written, shared or
// reported, so the old key's file and share sheet never appear over the new one.

/** React Native's Share content, as this export uses it. */
export type ExportShareContent = { url: string; title: string } | { message: string; title: string };

export interface ExportHeldDeps {
  session: Pick<TreehouseSession, "exportSpaceFrames">;
  /** False once the app session this export started from is no longer the installed one. */
  current(): boolean;
  /** Share's `url` is iOS only (reactnative.dev/docs/share); Android shares the same text as `message`. */
  ios: boolean;
  /** Writes the file and returns its URI; throws when the write fails. */
  write(fileName: string, text: string): Promise<{ uri: string }>;
  share(content: ExportShareContent, options: { subject: string }): Promise<unknown>;
  /** Null clears the banner: a new export starts without the previous one's error. */
  setError(text: string | null): void;
}

/**
 * Resolves to the file name written and shared, or null when nothing was saved under a name the caller may show:
 * a refusal, a failed write (the D-31 text is shared instead, so the export is never lost), or a superseded
 * export.
 */
export async function runExportHeld(deps: ExportHeldDeps): Promise<string | null> {
  deps.setError(null);
  try {
    const exported = await deps.session.exportSpaceFrames();
    if (!deps.current()) return null;
    if (!exported.ok) {
      deps.setError(refusalCopy[exported.reason]);
      return null;
    }
    const { fileName, text } = exported.value;
    let written: { uri: string } | null = null;
    try {
      written = await deps.write(fileName, text);
    } catch {
      written = null;
    }
    if (!deps.current()) return null;
    if (written) {
      await deps.share(deps.ios ? { url: written.uri, title: fileName } : { message: text, title: fileName }, { subject: recovery.exportTitle });
      return deps.current() ? fileName : null;
    }
    // The file could not be written: say so, then share the same D-31 text so the export is not lost.
    deps.setError(exportFile.writeFailed);
    await deps.share({ message: text, title: fileName }, { subject: recovery.exportTitle });
    return null;
  } catch (err) {
    if (deps.current()) deps.setError(err instanceof Error ? err.message : String(err));
    return null;
  }
}
