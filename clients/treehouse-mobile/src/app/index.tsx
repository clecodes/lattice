import React from "react";
import { Redirect } from "expo-router";
import { View } from "react-native";
import { onboardingStart } from "../ui/onboarding_view";
import { useSession } from "../ui/SessionProvider";
import { usePalette } from "../ui/theme";

// `/` routes the launch by stage (04 Navigation map, M2.1): onboarding (Welcome, or Choose when this phone
// already has a key), the join ceremony at its saved step, the key-unavailable problem card, or the Threads tab
// (the tabs are named routes, so there is no tabs index). The demo is always the group stage.
export default function Index(): React.JSX.Element {
  const { stage, identity, loading } = useSession();
  const c = usePalette();
  // No stage after connect finished means connect failed: the tabs show the error banner, as before M2.1.
  if (stage === null) return loading ? <View style={{ flex: 1, backgroundColor: c.bg }} /> : <Redirect href="/threads" />;
  if (stage === "key_unavailable" || stage === "key_mismatch") return <Redirect href="/problem" />;
  if (stage === "joining") return <Redirect href="/join" />;
  if (stage === "onboarding") return <Redirect href={onboardingStart(identity ? "available" : "none")} />;
  return <Redirect href="/threads" />;
}
