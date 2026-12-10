import React, { useState } from "react";
import { router } from "expo-router";
import { Body, Button, ErrorLine, Page } from "../../ui/OnboardingParts";
import { keyCreationView, trustCardLines } from "../../ui/onboarding_view";
import type { KeyCreation } from "../../ui/onboarding_view";
import { useSession } from "../../ui/SessionProvider";
import { onboarding } from "../../ui/strings";

// Trust card (04 Onboarding): the approved hosting sentence and three plain points, then the one explicit key
// creation. A failure says so and offers Retry; there is no fallback to a weaker key.
export default function Trust(): React.JSX.Element {
  const { joiner, keyCreated } = useSession();
  const [creation, setCreation] = useState<KeyCreation>({ state: "idle" });
  const view = keyCreationView(creation);
  const create = async () => {
    if (!joiner) return;
    setCreation({ state: "creating" });
    const created = await joiner.createKey();
    if (created.ok || created.reason === "key_exists") {
      keyCreated();
      setCreation({ state: "idle" });
      router.replace("/onboarding/choose");
    } else setCreation({ state: "failed" });
  };
  return (
    <Page title={onboarding.trustTitle} testID="onboarding-trust">
      {trustCardLines().map((line) => (
        <Body key={line}>{line}</Body>
      ))}
      <ErrorLine text={view.error} />
      <Button primary testID="trust-create-key" label={view.button} disabled={view.disabled || !joiner} onPress={() => void create()} />
    </Page>
  );
}
