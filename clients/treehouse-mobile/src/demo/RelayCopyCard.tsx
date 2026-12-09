import React, { useLayoutEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { RelayCopyCheck, TreehouseSession } from "../session/session";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import type { Palette } from "../ui/theme";
import { RELAY_COPY, relayCopyConfirmSentence, relayCopyRefusalLine, relayCopyResultLine, relayCopyRouteLine, relayCopySameLine, relayCopyUnroutedLine } from "./copy";

// Demo only (row 625, AF-1 relay loss): the Relay card's "the relay lost its copy" section. It checks, per route,
// how much of what this phone holds the relay advertises, and when the relay holds nothing this phone lacks it
// offers to send this phone's held copy back, after a confirmation that names who can read it and who can
// withhold it (Plan 177 D1). All words live in ./copy, so a release bundle holds none of them. The mechanism is
// the session's checkRelayCopy and sendHeldCopyToRelay.

export interface RelayCopyProps {
  session: TreehouseSession | null;
  colors: Palette;
  /** The relay addresses the session dials (the Relay card's). */
  addresses: readonly string[];
}

type Phase = "idle" | "checking" | "confirm" | "sending";

export function RelayCopyCard({ session, colors: c, addresses }: RelayCopyProps): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>("idle");
  const [check, setCheck] = useState<RelayCopyCheck | null>(null);
  const [line, setLine] = useState<string | null>(null);
  // A role switch or a re-sync is another session: start over (state reset during render, not in an effect).
  const [owner, setOwner] = useState(session);
  // The session results belong to: a reply that arrives after a role switch or re-sync is dropped.
  const current = useRef(session);
  // The session a check or send is running on, set before the first await: a second tap before React commits
  // the busy phase is ignored, so it never clobbers the running one's state (row 625 review).
  const inFlight = useRef<TreehouseSession | null>(null);
  // A layout effect runs during the commit, before any pending reply can settle, and never for a render React
  // discards (a render-phase write could strand a reply of the session still shown) (row 625 review).
  useLayoutEffect(() => {
    current.current = session;
  }, [session]);
  if (owner !== session) {
    setOwner(session);
    setPhase("idle");
    setCheck(null);
    setLine(null);
  }

  const nameOf = (replica: string, product: string) => {
    if (product === "Treehouse.Space") return "Group";
    const title = session?.read().threads.threads.find((t) => t.replica === replica)?.title;
    return title || "A thread";
  };
  const items = check ? check.routes.reduce((n, r) => n + r.missingOnRelay, 0) : 0;

  /** Run `work` once at a time on `session`; null when another is running or the session changed meanwhile. */
  const once = async <T,>(work: (s: TreehouseSession) => Promise<T>): Promise<T | null> => {
    if (!session || inFlight.current === session) return null;
    inFlight.current = session;
    try {
      const value = await work(session);
      return current.current === session ? value : null;
    } finally {
      if (inFlight.current === session) inFlight.current = null;
    }
  };

  const runCheck = async () => {
    if (!session || phase !== "idle" || inFlight.current === session) return;
    setPhase("checking");
    setLine(null);
    const outcome = await once((s) => s.checkRelayCopy());
    if (outcome === null) return;
    setPhase("idle");
    if (!outcome.ok) {
      setCheck(null);
      setLine(relayCopyRefusalLine(outcome.reason));
      return;
    }
    setCheck(outcome.value);
    const { overall, unrouted } = outcome.value;
    // Held threads or groups with no route are never checked: the line says so rather than claiming everything.
    setLine(
      overall === "relay_differs"
        ? RELAY_COPY.differs
        : overall === "nothing_to_send"
          ? relayCopySameLine(unrouted.length)
          : unrouted.length > 0
            ? relayCopyUnroutedLine(unrouted.length)
            : null,
    );
  };
  const runSend = async () => {
    if (!session || inFlight.current === session) return;
    setPhase("sending");
    // Only the frames the confirmation counted: one authored since the check stays on this phone (row 625 review).
    const approved = check ? check.routes.flatMap((r) => r.missingIds) : [];
    const outcome = await once((s) => s.sendHeldCopyToRelay(approved));
    if (outcome === null) return;
    setPhase("idle");
    setCheck(null);
    if (!outcome.ok) {
      // The send's own check's unrouted count, not the displayed check's (row 681).
      setLine(relayCopyRefusalLine(outcome.reason, "unrouted" in outcome ? outcome.unrouted : 0));
      return;
    }
    const sent = outcome.value.routes.reduce((n, r) => n + r.offered, 0);
    const complete = outcome.value.routes.length > 0 && outcome.value.routes.every((r) => r.complete);
    setLine(relayCopyResultLine(sent, complete, outcome.value.stopped, outcome.value.unrouted.length));
  };

  const busy = phase === "checking" || phase === "sending";
  return (
    <View testID="relay-copy" style={[styles.section, { borderColor: c.border }]}>
      <Text accessibilityRole="header" style={[styles.title, { color: c.text }]}>
        {RELAY_COPY.title}
      </Text>
      <Text style={[styles.body, { color: c.muted }]}>{RELAY_COPY.intro}</Text>
      {phase === "confirm" ? (
        <ConfirmDialog
          sentence={relayCopyConfirmSentence(items, addresses.join(", ") || "-")}
          confirm={RELAY_COPY.confirm}
          busy={false}
          colors={c}
          onCancel={() => setPhase("idle")}
          onConfirm={() => void runSend()}
        />
      ) : (
        <>
          <Pressable
            testID="relay-copy-check"
            accessibilityRole="button"
            accessibilityLabel={RELAY_COPY.check}
            disabled={!session || busy}
            onPress={() => void runCheck()}
            style={[styles.button, { backgroundColor: c.surfaceAlt, borderColor: c.border, opacity: !session || busy ? 0.5 : 1 }]}
          >
            <Text style={[styles.buttonText, { color: c.text }]}>{phase === "checking" ? RELAY_COPY.checking : RELAY_COPY.check}</Text>
          </Pressable>
          {check ? (
            <View testID="relay-copy-routes" style={styles.rows}>
              {check.routes.map((r) => (
                <Text key={r.replica} style={[styles.body, { color: c.text }]}>
                  {relayCopyRouteLine(nameOf(r.replica, r.product), r)}
                </Text>
              ))}
            </View>
          ) : null}
          {check?.overall === "can_send" ? (
            <Pressable
              testID="relay-copy-send"
              accessibilityRole="button"
              accessibilityLabel={RELAY_COPY.send}
              disabled={busy}
              onPress={() => setPhase("confirm")}
              style={[styles.button, { backgroundColor: c.surfaceAlt, borderColor: c.border, opacity: busy ? 0.5 : 1 }]}
            >
              <Text style={[styles.buttonText, { color: c.text }]}>{phase === "sending" ? RELAY_COPY.sending : RELAY_COPY.send}</Text>
            </Pressable>
          ) : null}
          {phase === "sending" ? <Text style={[styles.body, { color: c.muted }]}>{RELAY_COPY.sending}</Text> : null}
        </>
      )}
      {line ? (
        <Text testID="relay-copy-result" accessibilityLiveRegion="polite" style={[styles.body, { color: c.text }]}>
          {line}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10, gap: 8 },
  title: { fontSize: 15, fontWeight: "700" },
  body: { fontSize: 15, lineHeight: 21 },
  rows: { gap: 4 },
  button: { borderWidth: 1, borderRadius: 8, paddingVertical: 11, paddingHorizontal: 12, alignItems: "center" },
  buttonText: { fontSize: 15, fontWeight: "600" },
});
