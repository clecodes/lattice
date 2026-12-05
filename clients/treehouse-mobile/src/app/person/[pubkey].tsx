import React, { useEffect, useState } from "react";
import { StyleSheet, Text, TextInput } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { normalizePetname } from "../../session/petname";
import { pubkeyFingerprint } from "../../session/key_check";
import { keyFromParam } from "../../ui/route_param";
import { Body, Button, ErrorLine, Page } from "../../ui/OnboardingParts";
import { useSession } from "../../ui/SessionProvider";
import { people as peopleCopy, refusalCopy } from "../../ui/strings";
import { usePalette } from "../../ui/theme";
import { useReadModel } from "../../ui/useReadModel";

// Person (04 People tab, M2.4): the key check to compare aloud, roles, "Started this group", and the name this
// phone gives them (a petname, device-local). Save sets it, Clear removes it. Member actions are M2.5.

export default function Person(): React.JSX.Element {
  const c = usePalette();
  const { pubkey } = useLocalSearchParams<{ pubkey: string }>();
  const key = typeof pubkey === "string" ? keyFromParam(pubkey) : "";
  const { session, displayName } = useSession();
  const entry = useReadModel((m) => m.roster.members.find((member) => member.pubkey === key) ?? null, [key]);
  const [draft, setDraft] = useState(entry?.petname ?? "");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(entry?.petname ?? "");
  }, [entry?.petname]);

  const save = async (name: string | null) => {
    if (!session) return;
    setNotice(null);
    setError(null);
    // The field shows what the LocalStore keeps (trimmed, at most 40 code points), never text it discarded.
    const value = normalizePetname(name);
    const saved = await session.setPetname(key, value);
    if (saved.ok) {
      setDraft(value ?? "");
      setNotice(peopleCopy.saved);
    } else setError(refusalCopy[saved.reason]);
  };

  const roles = [
    ...(entry?.roles.includes("admin") ? [peopleCopy.admin] : []),
    ...(entry?.roles.includes("moderator") ? [peopleCopy.moderator] : []),
    ...(entry?.isRoot ? [peopleCopy.startedGroup] : []),
  ];
  return (
    <Page title={displayName(key, entry?.petname ?? null)} testID="person">
      <Body>{peopleCopy.keyCheckLine(pubkeyFingerprint(key))}</Body>
      {roles.length > 0 ? <Body muted>{roles.join(" · ")}</Body> : null}
      {/* A name is given only to someone in this group's roster, never to an empty or unknown key, nor to yourself. */}
      {!key || entry === null || entry.isMe ? null : (
        <>
          <Text style={[styles.label, { color: c.muted }]}>{peopleCopy.nameYouGave}</Text>
          <TextInput
            testID="person-name"
            value={draft}
            onChangeText={setDraft}
            placeholder={peopleCopy.namePlaceholder}
            placeholderTextColor={c.muted}
            autoCorrect={false}
            style={[styles.input, { color: c.text, borderColor: c.border, backgroundColor: c.surface }]}
          />
          <Button testID="person-save" primary label={peopleCopy.save} onPress={() => void save(draft)} />
          <Button testID="person-clear" label={peopleCopy.clear} onPress={() => void save(null)} />
        </>
      )}
      <ErrorLine text={error} />
      {notice ? <Body muted>{notice}</Body> : null}
    </Page>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 15 },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 17 },
});
