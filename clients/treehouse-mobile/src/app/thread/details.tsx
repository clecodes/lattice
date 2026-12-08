import React, { useMemo, useSyncExternalStore } from "react";
import { Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { heldLate, messageDetailsFor, readDetailsParams, threadIn } from "../../ui/message_details_view";
import { SessionBanner } from "../../ui/SessionBanner";
import { useSession } from "../../ui/SessionProvider";
import { messageDetails as copy, thread as threadCopy } from "../../ui/strings";
import { usePalette } from "../../ui/theme";
import { useReadModel } from "../../ui/useReadModel";

// Message details (04, row 702): where a post sits and why. Thin: every fact and sentence comes from
// src/ui/message_details_view.ts. Partial (row 715): no Verify action, no delivery, an edited flag. The route
// takes the replica, the message id and the thread's merged late-arrival flag as parameters. Route wiring is not
// render-tested (the package has no render harness); the logic is covered by Core tests.

export default function MessageDetailsScreen(): React.JSX.Element {
  const c = usePalette();
  const bottom = useSafeAreaInsets().bottom;
  // The route's late flag is a snapshot from when Details opened; the sentence is decided from the live thread.
  const { replica, id } = readDetailsParams(useLocalSearchParams<{ replica: string; id: string; late: string }>());
  const { session, displayName } = useSession();
  // Selects the session's own timeline object (a stable reference); the details are derived from it below.
  const timeline = useReadModel((m) => threadIn(m.timelines, replica), [replica]);
  const members = useReadModel((m) => m.roster.members, []);
  // The thread screen below publishes its captions after it commits, so re-derive when a hold changes.
  const held = useSyncExternalStore(heldLate.subscribe, heldLate.version);
  const details = useMemo(
    // The projection's flag, or a caption the thread screen holds under this session; never for my own post.
    () => messageDetailsFor(timeline, id, session, heldLate, members ?? [], displayName),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [timeline, id, session, held, members, displayName],
  );

  return (
    <View style={[styles.root, { backgroundColor: c.bg }]}>
      <Stack.Screen options={{ title: copy.screenTitle, headerBackTitle: threadCopy.screenTitle }} />
      <SessionBanner />
      <ScrollView testID="message-details" contentContainerStyle={[styles.content, { paddingBottom: 24 + bottom }]}>
        {details ? (
          <>
            {details.rows.map((r) => (
              <View key={r.key} style={styles.fact} accessible accessibilityLabel={`${r.label}: ${r.value}`}>
                <Text style={[styles.label, { color: c.muted }]}>{r.label}</Text>
                <Text selectable={r.mono} style={[styles.value, r.mono && styles.mono, { color: c.text }]}>
                  {r.value}
                </Text>
              </View>
            ))}
            <Text accessibilityRole="header" style={[styles.title, { color: c.text }]}>
              {details.whyTitle}
            </Text>
            <Text style={[styles.value, { color: c.text }]}>{details.why}</Text>
          </>
        ) : (
          <Text style={[styles.value, { color: c.muted }]}>{copy.gone}</Text>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, gap: 12 },
  fact: { gap: 2 },
  label: { fontSize: 13, fontWeight: "600" },
  value: { fontSize: 16 },
  mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
  title: { fontSize: 17, fontWeight: "600", marginTop: 12 },
});
