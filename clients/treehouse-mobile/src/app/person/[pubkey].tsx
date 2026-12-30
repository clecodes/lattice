import React, { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Modal, StyleSheet, Text, TextInput, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { normalizePetname } from "../../session/petname";
import { pubkeyFingerprint } from "../../session/key_check";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { personActions } from "../../ui/person_view";
import type { PersonAction } from "../../ui/person_view";
import { keyFromParam } from "../../ui/route_param";
import { Body, Button, ErrorLine, Page } from "../../ui/OnboardingParts";
import { petnameField } from "../../ui/people_view";
import { useSession } from "../../ui/SessionProvider";
import { people as peopleCopy, refusalCopy } from "../../ui/strings";
import { usePalette } from "../../ui/theme";
import { useReadModel } from "../../ui/useReadModel";

// Person (04 People tab, M2.4): the key check to compare aloud, roles, "Started this group", and the name this
// phone gives them (a petname, device-local). Save sets it, Clear removes it. While a Save is writing, the field and
// both buttons are disabled (row 673): the saved name's sync then never replaces text typed meanwhile. M2.5 (row 638):
// Remove from group, Make moderator and Transfer admin, each offered only where src/ui/person_view.ts allows it and each
// behind a confirmation that says what can't be undone. The outcome's refusal is shown in words; nothing else is decided here.

export default function Person(): React.JSX.Element {
  const c = usePalette();
  const { pubkey } = useLocalSearchParams<{ pubkey: string }>();
  const key = typeof pubkey === "string" ? keyFromParam(pubkey) : "";
  const { session, displayName } = useSession();
  const entry = useReadModel((m) => m.roster.members.find((member) => member.pubkey === key) ?? null, [key]);
  const [field, dispatch] = useReducer(petnameField, { draft: entry?.petname ?? "", pending: false });
  const abilities = useReadModel((m) => m.abilities, []);
  const space = useReadModel((m) => m.group?.replica ?? null, []) ?? null;
  const threadModerators = useReadModel((m) => m.roster.threadModerators, []);
  const missingThreads = useReadModel((m) => m.roster.missingThreads, []);
  const phase = useReadModel((m) => m.status.phase, []) ?? "member";
  const me = useReadModel((m) => m.roster.members.find((member) => member.isMe)?.pubkey ?? null, []) ?? null;
  const bottom = useSafeAreaInsets().bottom;
  const [confirming, setConfirming] = useState<PersonAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A second tap before the state update renders never starts a second write.
  const writing = useRef(false);

  useEffect(() => {
    dispatch({ type: "synced", petname: entry?.petname ?? null });
  }, [entry?.petname]);

  const save = async (name: string | null) => {
    if (!session || writing.current) return;
    writing.current = true;
    dispatch({ type: "save_started" });
    setNotice(null);
    setError(null);
    // The field shows what the LocalStore keeps (trimmed, at most 40 code points), never text it discarded.
    const value = normalizePetname(name);
    let shown: string | undefined;
    try {
      const saved = await session.setPetname(key, value);
      if (saved.ok) {
        shown = value ?? "";
        setNotice(peopleCopy.saved);
      } else setError(refusalCopy[saved.reason]);
    } finally {
      writing.current = false;
      dispatch({ type: "save_finished", saved: shown });
    }
  };

  const name = displayName(key, entry?.petname ?? null);
  const actions = useMemo(
    () =>
      abilities && threadModerators && missingThreads
        ? personActions({ entry, abilities, space, threadModerators, missingThreads, myKey: me, phase, name })
        : [],
    [entry, abilities, space, threadModerators, missingThreads, me, phase, name],
  );
  // Like Thread info, an open confirmation closes when its action is no longer offered (the read model moved).
  useEffect(() => {
    if (confirming && !busy && !actions.some((a) => a.id === confirming.id)) setConfirming(null);
  }, [confirming, busy, actions]);

  const run = async (action: PersonAction) => {
    if (!session || busy) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const outcome =
        action.id === "remove"
          ? await session.removeMember(key)
          : action.id === "make_moderator"
            ? await session.changeModerator(key)
            : await session.transferAdmin(key);
      if (outcome.ok) setNotice(peopleCopy.actionDone);
      else setError(refusalCopy[outcome.reason]);
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  const roles = [
    ...(entry?.roles.includes("admin") ? [peopleCopy.admin] : []),
    ...(entry?.roles.includes("moderator") ? [peopleCopy.moderator] : []),
    ...(entry?.isRoot ? [peopleCopy.startedGroup] : []),
  ];
  return (
    <Page title={name} testID="person">
      <Body>{peopleCopy.keyCheckLine(pubkeyFingerprint(key))}</Body>
      {roles.length > 0 ? <Body muted>{roles.join(" · ")}</Body> : null}
      {/* A name is given only to someone in this group's roster, never to an empty or unknown key, nor to yourself. */}
      {!key || entry === null || entry.isMe ? null : (
        <>
          <Text style={[styles.label, { color: c.muted }]}>{peopleCopy.nameYouGave}</Text>
          <TextInput
            testID="person-name"
            accessibilityLabel={peopleCopy.nameYouGave}
            value={field.draft}
            onChangeText={(text) => dispatch({ type: "type", text })}
            editable={!field.pending}
            placeholder={peopleCopy.namePlaceholder}
            placeholderTextColor={c.muted}
            autoCorrect={false}
            style={[styles.input, { color: c.text, borderColor: c.border, backgroundColor: c.surface }]}
          />
          <Button testID="person-save" primary label={peopleCopy.save} disabled={field.pending} onPress={() => void save(field.draft)} />
          <Button testID="person-clear" label={peopleCopy.clear} disabled={field.pending} onPress={() => void save(null)} />
        </>
      )}
      {actions.map((action) => (
        <Button key={action.id} testID={`person-${action.id}`} label={action.label} onPress={() => setConfirming(action)} />
      ))}
      <ErrorLine text={error} />
      {notice ? <Body muted>{notice}</Body> : null}
      <Modal visible={confirming !== null} transparent animationType="fade" onRequestClose={busy ? () => undefined : () => setConfirming(null)}>
        <View style={styles.modalRoot} accessibilityViewIsModal onAccessibilityEscape={busy ? undefined : () => setConfirming(null)}>
          <View style={styles.backdrop} accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden />
          <View style={[styles.holder, { paddingBottom: 12 + bottom }]}>
            {confirming ? (
              <ConfirmDialog
                sentence={confirming.confirm}
                confirm={confirming.confirmLabel}
                busy={busy}
                colors={c}
                onCancel={() => setConfirming(null)}
                onConfirm={() => void run(confirming)}
              />
            ) : null}
          </View>
        </View>
      </Modal>
    </Page>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 15 },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 17 },
  modalRoot: { flex: 1, justifyContent: "flex-end" },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0,0,0,0.4)" },
  holder: { paddingHorizontal: 12 },
});
