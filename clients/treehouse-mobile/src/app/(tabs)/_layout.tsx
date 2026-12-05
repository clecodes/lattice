import React from "react";
import { Redirect, Tabs } from "expo-router";
import { tabsLeaveFor } from "../../ui/onboarding_view";
import { useSession } from "../../ui/SessionProvider";
import { tabs } from "../../ui/strings";
import { usePalette } from "../../ui/theme";

// The three tabs (04): Threads, People, Group.

export default function TabLayout(): React.JSX.Element {
  const c = usePalette();
  const { stage } = useSession();
  // A launch whose connect failed lands here with no stage (the error banner). When the retry on the next
  // foreground finds onboarding, a join in progress or a key problem, `/` routes it; the tabs are the Group's.
  if (tabsLeaveFor(stage)) return <Redirect href="/" />;
  return (
    <Tabs screenOptions={{ tabBarActiveTintColor: c.accent, tabBarIcon: () => null }}>
      {/* M1b.1: the Threads tab draws its own header (Group name and the pill, 04), which grows with dynamic type. */}
      <Tabs.Screen name="threads" options={{ title: tabs.threads, headerShown: false }} />
      <Tabs.Screen name="people" options={{ title: tabs.people }} />
      <Tabs.Screen name="group" options={{ title: tabs.group }} />
    </Tabs>
  );
}
