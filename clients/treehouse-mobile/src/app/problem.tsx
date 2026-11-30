import React from "react";
import { Redirect } from "expo-router";
import { Body, Button, Page } from "../ui/OnboardingParts";
import { useSession } from "../ui/SessionProvider";
import { identityMismatchCopy, onboarding } from "../ui/strings";

// The key problem cards (04, M2.1). key_unavailable: this phone's key store did not answer (locked, or
// failing). key_mismatch: a Group is saved for a key this phone does not hold now (missing, or another key).
// Each says so and offers Retry, which reruns connect; neither creates or replaces a key, nor deletes the
// saved Group (07 STOP 5, 03 Lifecycle).
export default function Problem(): React.JSX.Element {
  const { stage, retry, loading, detail } = useSession();
  if (stage !== null && stage !== "key_unavailable" && stage !== "key_mismatch") return <Redirect href="/" />;
  const mismatch = stage === "key_mismatch";
  return (
    <Page title={mismatch ? onboarding.keyMismatchTitle : onboarding.keyUnavailableTitle} testID={mismatch ? "problem-key-mismatch" : "problem-key-unavailable"}>
      <Body>{mismatch ? (detail ?? identityMismatchCopy.key_missing) : identityMismatchCopy.key_unavailable}</Body>
      <Button primary testID="problem-retry" label={onboarding.retry} disabled={loading} onPress={retry} />
    </Page>
  );
}
