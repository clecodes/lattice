import { useCallback, useSyncExternalStore } from "react";
import type { StartGroupPort, StartGroupView } from "./start_group_view";

const NONE: StartGroupView | null = null;

/** The start port's view, re-rendered on every change; null without a port (release). */
export function useStartGroupView(port: StartGroupPort | null): StartGroupView | null {
  const subscribe = useCallback((listener: () => void) => (port ? port.subscribe(() => listener()) : () => undefined), [port]);
  const snapshot = useCallback(() => (port ? port.view() : NONE), [port]);
  return useSyncExternalStore(subscribe, snapshot);
}
