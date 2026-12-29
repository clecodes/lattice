import { useCallback, useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

/**
 * A ceremony screen's short notice ("Copied"), shown and announced only at the `place` (its panel) it was set for:
 * a step that arrives by itself, such as an admission, takes the last step's notice away (row 838).
 */
export function useNotice(place: string): [string | null, (text: string | null) => void] {
  const [held, setHeld] = useState<{ place: string; text: string } | null>(null);
  // Compared here too, so a notice set after the screen moved on (a slow copy) never shows.
  const notice = held?.place === place ? held.text : null;
  const setNotice = useCallback((text: string | null) => setHeld(text === null ? null : { place, text }), [place]);
  useEffect(() => setHeld(null), [place]);
  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);
  return [notice, setNotice];
}
