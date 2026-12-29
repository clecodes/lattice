import React, { useSyncExternalStore } from "react";
import { Body, Button } from "../ui/OnboardingParts";
import type { JoinStatusSlotProps } from "../ui/SessionProvider";
import { JOIN_STATUS_COPY, ownKeyStopped } from "./copy";
import type { DemoOwnKeyStatus } from "./copy";
import { DEMO_ROLES } from "./identities";

// Demo only (row 675): what the own-key join screen says about this phone's key on the demo relay, with Reconnect
// when the join is stopped, and always a way back to a public demo identity (the join screen has no demo bar).
// Rendered only through the composition root's slot, when the demo is enabled.

/** The current own-key choice, as the slot reads it: null in every other choice. Strings, so stable snapshots. */
export interface JoinStatusSource {
  subscribe(listener: () => void): () => void;
  status(): DemoOwnKeyStatus | null;
  line(): string | null;
}

/** The composition root's join slot: the screen's own props, plus the status and line that follow the own key. */
export function joinStatusSlot(source: JoinStatusSource): React.ComponentType<JoinStatusSlotProps> {
  return function JoinStatusSlot({ failed, hasReconnect, onReconnect, onRole }) {
    const status = useSyncExternalStore(source.subscribe, source.status);
    const line = useSyncExternalStore(source.subscribe, source.line);
    const stopped = status !== null && ownKeyStopped(status);
    return (
      <>
        {(stopped || failed) && line ? <Body muted>{line}</Body> : null}
        {stopped && !hasReconnect ? <Button testID="join-demo-reconnect" label={JOIN_STATUS_COPY.reconnect} onPress={onReconnect} /> : null}
        <Button testID="join-demo-identity" label={JOIN_STATUS_COPY.publicIdentity} onPress={() => onRole(DEMO_ROLES[0])} />
      </>
    );
  };
}
