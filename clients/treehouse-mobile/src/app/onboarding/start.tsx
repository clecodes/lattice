import React, { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { Redirect, router } from "expo-router";
import { Body, Button, ErrorLine, Page } from "../../ui/OnboardingParts";
import { useSession } from "../../ui/SessionProvider";
import { startRoute, startScreen } from "../../ui/start_group_view";
import type { StartGroupCopy, StartGroupPort, StartGroupView } from "../../ui/start_group_view";
import { onboarding } from "../../ui/strings";
import { usePalette } from "../../ui/theme";
import { useStartGroupView } from "../../ui/useStartGroup";

// Start a group (04, row 641): only with the demo's start port. The name, the disclosure (who can read, who can hold
// messages back, slots are never given back), Start or Continue, Cancel only before anything is claimed, Back to
// Choose (which keeps the saved run), one progress line per saved step and the refusal line. Every word on the
// screen comes from the port. When the run saves the Group, the session reconnects on its active origin (retry,
// review round 3), which opens it: this route waits on a blank page while that reconnect runs, then goes to the
// Threads tab, to `/` (a problem stage's card), or to a failure page with Retry (startRoute). Without a port (a
// release build) this route goes back to the start.
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function Start(): React.JSX.Element {
  const { startGroup, stage, retry, loading, error } = useSession();
  const view = useStartGroupView(startGroup);
  const c = usePalette();
  const [name, setName] = useState("");
  // A run that threw something other than a refusal (a store write that failed): said, never swallowed.
  const [failure, setFailure] = useState<string | null>(null);
  // Reconnect is fired from the result of the call made here, never from `view.done`, so a new port over a saved
  // record does not loop.
  const [finished, setFinished] = useState(false);
  // The port that finished, and whether its reconnect was seen loading: the reconnect has ended once the port was
  // replaced (connect always drops it) or loading was seen, and loading is over.
  const finishedPort = useRef<StartGroupPort | null>(null);
  const copy = useRef<StartGroupCopy | null>(startGroup?.copy ?? null);
  if (startGroup) copy.current = startGroup.copy;
  const [sawLoading, setSawLoading] = useState(false);
  useEffect(() => {
    if (finished) retry();
  }, [finished, retry]);
  useEffect(() => {
    if (finished && loading) setSawLoading(true);
  }, [finished, loading]);
  const settled = finished && !loading && (sawLoading || startGroup !== finishedPort.current);
  const route = startRoute({ stage, hasPort: startGroup !== null && view !== null, finished, settled });
  if (route === "group") return <Redirect href="/threads" />;
  if (route === "wait") return <View testID="onboarding-start-opening" style={{ flex: 1, backgroundColor: c.bg }} />;
  if (route === "failed")
    return (
      <Page title={copy.current?.title ?? ""} testID="onboarding-start-failed">
        <Body>{copy.current?.openFailed ?? ""}</Body>
        <ErrorLine text={error} />
        <Button
          primary
          testID="start-retry"
          label={onboarding.retry}
          disabled={loading}
          onPress={() => {
            setSawLoading(false);
            retry();
          }}
        />
      </Page>
    );
  if (route === "home" || !startGroup || !view) return <Redirect href="/" />;
  const screen = startScreen(view, startGroup.copy);
  const fail = (e: unknown) => setFailure(errorText(e));
  const primary = () => {
    setFailure(null);
    const run = view.step === null ? startGroup.start(name) : startGroup.resume();
    run.then((result: StartGroupView) => {
      if (!result.done) return;
      finishedPort.current = startGroup;
      setFinished(true);
    }, fail);
  };
  const cancel = () => {
    setFailure(null);
    startGroup.cancel().then((result) => {
      // Nothing is saved any more: back to Choose, where Join is offered again (review round 3).
      if (result.step === null && result.refusal === null) router.replace("/onboarding/choose");
    }, fail);
  };
  return (
    <Page title={screen.title} testID="onboarding-start">
      <Body>{screen.disclosure}</Body>
      {screen.nameEditable ? (
        <>
          <Text style={[styles.label, { color: c.muted }]}>{screen.nameLabel}</Text>
          <TextInput
            testID="start-name"
            accessibilityLabel={screen.nameLabel}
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
      <ErrorLine text={failure ?? screen.refusal} />
      <Button primary testID="start-primary" label={screen.primary.label} disabled={screen.primary.disabled} onPress={primary} />
      {screen.cancel ? <Button testID="start-cancel" label={screen.cancel.label} disabled={screen.cancel.disabled} onPress={cancel} /> : null}
      <Button testID="start-back" label={screen.back.label} disabled={screen.back.disabled} onPress={() => router.replace("/onboarding/choose")} />
    </Page>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 15 },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 17 },
});
