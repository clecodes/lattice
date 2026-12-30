import { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";

/**
 * A ceremony screen's short notice ("Copied"), shown and announced only at the `place` (its panel) it was set for:
 * a step that arrives by itself, such as an admission, takes the last step's notice away (row 838).
 */
export function useNotice(place: string): [string | null, (text: string | null) => void] {
  const [held, setHeld] = useState<{ place: string; text: string } | null>(null);
  const current = useRef(place);
  current.current = place;
  // Dropped, not only hidden, so it does not come back with its step.
  if (held && held.place !== place) setHeld(null);
  const notice = held?.place === place ? held.text : null;
  const setNotice = useCallback(
    (text: string | null) => {
      // What an earlier step's action has to say late (a slow copy) neither shows nor replaces this step's notice.
      if (current.current === place) setHeld(text === null ? null : { place, text });
    },
    [place],
  );
  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);
  return [notice, setNotice];
}
