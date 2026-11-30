import React, { useEffect, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { Redirect } from "expo-router";
import { Body, Button, ErrorLine, Page } from "../../ui/OnboardingParts";
import { useSession } from "../../ui/SessionProvider";
import { startRoute, startScreen } from "../../ui/start_group_view";
import type { StartGroupView } from "../../ui/start_group_view";
import { usePalette } from "../../ui/theme";
import { useStartGroupView } from "../../ui/useStartGroup";

// Start a group (04, row 641): only with the demo's start port. The name, the disclosure (who can read, who can hold
// messages back, slots are never given back), Start or Continue, Cancel only before anything is claimed, one
// progress line per saved step and the refusal line. Every word comes from the port. When the run saves the Group,
// the demo reconnects, which opens it: this route waits on a blank page until the launch says group, then goes to the
// Threads tab (startRoute). Without a port (a release build) this route goes back to the start.
export default function Start(): React.JSX.Element {
  const { startGroup, demo, stage } = useSession();
  const view = useStartGroupView(startGroup);
  const c = usePalette();
  const [name, setName] = useState("");
  // Reconnect is fired from the result of the call made here, never from `view.done`, so a new port over a saved
  // record does not loop.
  const [finished, setFinished] = useState(false);
  useEffect(() => {
    if (finished) demo?.reconnect();
  }, [finished, demo]);
  const route = startRoute({ stage, hasPort: startGroup !== null && view !== null, finished });
  if (route === "group") return <Redirect href="/threads" />;
  if (route === "wait") return <View testID="onboarding-start-opening" style={{ flex: 1, backgroundColor: c.bg }} />;
  if (route === "home" || !startGroup || !view) return <Redirect href="/" />;
  const screen = startScreen(view, startGroup.copy);
  const settle = (result: StartGroupView) => {
    if (result.done) setFinished(true);
  };
  const primary = () => {
    const run = view.step === null ? startGroup.start(name) : startGroup.resume();
    run.then(settle, () => undefined);
  };
  return (
    <Page title={screen.title} testID="onboarding-start">
      <Body>{screen.disclosure}</Body>
      {screen.nameEditable ? (
        <>
          <Text style={[styles.label, { color: c.muted }]}>{screen.nameLabel}</Text>
          <TextInput
            testID="start-name"
            value={name}
            onChangeText={setName}
            autoCorrect={false}
            maxLength={240}
            style={[styles.input, { color: c.text, borderColor: c.border, backgroundColor: c.surface }]}
          />
        </>
      ) : (
        <Body>{view.name}</Body>
      )}
      {screen.progress ? <Body muted>{screen.progress}</Body> : null}
      <ErrorLine text={screen.refusal} />
      <Button primary testID="start-primary" label={screen.primary.label} disabled={screen.primary.disabled} onPress={primary} />
      {screen.cancel ? (
        <Button testID="start-cancel" label={screen.cancel.label} disabled={screen.cancel.disabled} onPress={() => void startGroup.cancel()} />
      ) : null}
    </Page>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 15 },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 17 },
});
