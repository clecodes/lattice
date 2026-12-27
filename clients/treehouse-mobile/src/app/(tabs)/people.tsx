import React, { useCallback, useSyncExternalStore } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import type { AdminCeremonyView } from "../../session/ceremony/admin_saga";
import { Button } from "../../ui/OnboardingParts";
import { peopleScreen } from "../../ui/people_view";
import { keyToParam } from "../../ui/route_param";
import { SessionBanner } from "../../ui/SessionBanner";
import { useSession } from "../../ui/SessionProvider";
import { ceremonyRefusalCopy, inviteFlow, people as peopleCopy, refusalCopy } from "../../ui/strings";
import { usePalette } from "../../ui/theme";
import { useReadModel } from "../../ui/useReadModel";

// People tab (04 People tab, M2.4): the roster (name, Admin and Moderator pills, Started this group, Removing…),
// Invite for a key that can issue an invitation, Invitations in progress (one that can issue or admit; any key at
// the saved admit step), and the Space's invitations not yet used that have no ceremony on this phone. Tapping a
// person opens the Person screen. Member actions are M2.5.

const NONE: AdminCeremonyView[] = [];

export default function PeopleScreen(): React.JSX.Element {
  const c = usePalette();
  const router = useRouter();
  const { displayName, admin, session, setError } = useSession();
  const roster = useReadModel((m) => m.roster);
  const invitations = useReadModel((m) => m.invitations);
  const abilities = useReadModel((m) => m.abilities);
  const group = useReadModel((m) => m.group);
  const subscribe = useCallback((cb: () => void) => admin?.subscribe(() => cb()) ?? (() => undefined), [admin]);
  const ceremonies = useSyncExternalStore(subscribe, () => admin?.state() ?? NONE);
  const screen =
    roster && invitations && abilities
      ? peopleScreen({ roster, invitations, abilities, spaceReplica: group?.replica ?? null }, ceremonies, displayName)
      : null;

  const confirmRevoke = (name: string, revoke: () => Promise<{ ok: boolean; reason?: string }>) =>
    Alert.alert(inviteFlow.revokeInvitation, inviteFlow.confirmRevoke(name), [
      { text: inviteFlow.cancel, style: "cancel" },
      {
        text: inviteFlow.revokeConfirm,
        style: "destructive",
        onPress: () =>
          void revoke().then((r) => {
            if (r.ok || !r.reason) return;
            const copy: Record<string, string> = { ...refusalCopy, ...ceremonyRefusalCopy };
            setError(copy[r.reason] ?? null);
          }),
      },
    ]);

  return (
    <View style={[styles.root, { backgroundColor: c.bg }]}>
      <SessionBanner />
      <ScrollView contentContainerStyle={styles.list} testID="roster">
        {screen?.empty ? <Text style={{ color: c.muted }}>{screen.empty}</Text> : null}
        {(screen?.rows ?? []).map((row) => (
          <Pressable
            key={row.pubkey}
            testID={`person-${row.pubkey.slice(0, 8)}`}
            accessibilityRole="button"
            onPress={() => router.push({ pathname: "/person/[pubkey]", params: { pubkey: keyToParam(row.pubkey) } })}
            style={[styles.row, { backgroundColor: c.surface, borderColor: c.border }]}
          >
            <Text style={[styles.title, { color: c.text }]}>{row.name}</Text>
            <Text style={{ color: c.muted }}>
              {[...row.pills, row.startedGroup ? peopleCopy.startedGroup : null, row.removing ? peopleCopy.removing : null].filter(Boolean).join(" · ")}
            </Text>
          </Pressable>
        ))}
        {screen?.inviteAction ? <Button testID="people-invite" primary label={screen.inviteAction.label} onPress={() => router.push("/invite")} /> : null}
        {screen && screen.inProgress.length > 0 ? <Text style={[styles.heading, { color: c.text }]}>{peopleCopy.inProgress}</Text> : null}
        {(screen?.inProgress ?? []).map((row) => (
          <View key={row.recipient} testID={`in-progress-${row.recipient.slice(0, 8)}`} style={[styles.row, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Text style={[styles.title, { color: c.text }]}>{row.name}</Text>
            <Text style={{ color: c.muted }}>{row.step}</Text>
            <View style={styles.actions}>
              <Button label={peopleCopy.resume} testID="in-progress-resume" onPress={() => router.push({ pathname: "/invite", params: { recipient: keyToParam(row.recipient) } })} />
              {row.revoke && admin ? (
                <Button label={peopleCopy.revoke} testID="in-progress-revoke" onPress={() => confirmRevoke(row.name, () => admin.revoke(row.recipient))} />
              ) : null}
            </View>
          </View>
        ))}
        {screen && screen.outstanding.length > 0 ? <Text style={[styles.heading, { color: c.text }]}>{peopleCopy.outstanding}</Text> : null}
        {(screen?.outstanding ?? []).map((row) => (
          <View key={row.invitationId} style={[styles.row, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Text style={[styles.title, { color: c.text }]}>{peopleCopy.outstandingLine(row.name)}</Text>
            {row.revoke && session ? (
              <Button label={peopleCopy.revoke} onPress={() => confirmRevoke(row.name, () => session.revokeInvitation(row.invitationId))} />
            ) : null}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  list: { padding: 12, gap: 8 },
  row: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 4 },
  title: { fontSize: 15, fontWeight: "600" },
  heading: { fontSize: 13, fontWeight: "600", marginTop: 12, textTransform: "uppercase" },
  actions: { flexDirection: "row", gap: 8, marginTop: 4 },
});
