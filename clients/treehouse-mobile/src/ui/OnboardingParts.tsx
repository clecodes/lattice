import React from "react";
import type { ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePalette } from "./theme";

// Shared parts of the onboarding and join screens (M2.1): a scrolling page with a title, and one button style.
// Scrolls, so large text sizes never clip.

export function Page({ title, children, testID }: { title: string; children: ReactNode; testID?: string }): React.JSX.Element {
  const c = usePalette();
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      // Without this, a tap on a button while a text field is focused only closes the keyboard.
      keyboardShouldPersistTaps="handled"
      testID={testID}
      style={{ backgroundColor: c.bg }}
      contentContainerStyle={[styles.page, { paddingTop: 24 + insets.top, paddingBottom: 32 + insets.bottom }]}
    >
      <Text accessibilityRole="header" style={[styles.title, { color: c.text }]}>
        {title}
      </Text>
      {children}
    </ScrollView>
  );
}

export function Body({ children, muted, selectable }: { children: ReactNode; muted?: boolean; selectable?: boolean }): React.JSX.Element {
  const c = usePalette();
  return (
    <Text selectable={selectable} style={[styles.body, { color: muted ? c.muted : c.text }]}>
      {children}
    </Text>
  );
}

export function ErrorLine({ text }: { text: string | null }): React.JSX.Element | null {
  const c = usePalette();
  if (!text) return null;
  return (
    <Text accessibilityRole="alert" style={[styles.body, { color: c.error }]}>
      {text}
    </Text>
  );
}

/** A public artifact's text, selectable, so it can also be copied by hand. */
export function ArtifactBox({ text, testID }: { text: string; testID?: string }): React.JSX.Element {
  const c = usePalette();
  return (
    <View testID={testID} style={[styles.box, { backgroundColor: c.surfaceAlt, borderColor: c.border }]}>
      <Text selectable numberOfLines={6} style={[styles.mono, { color: c.text }]}>
        {text}
      </Text>
    </View>
  );
}

export function Button({
  label,
  onPress,
  disabled,
  primary,
  testID,
}: {
  label: string;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  testID?: string;
}): React.JSX.Element {
  const c = usePalette();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: primary ? c.accent : c.surface,
          borderColor: primary ? c.accent : c.border,
          opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
        },
      ]}
    >
      <Text style={[styles.buttonText, { color: primary ? c.accentText : c.text }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: 20, gap: 16 },
  title: { fontSize: 28, fontWeight: "700" },
  body: { fontSize: 17, lineHeight: 24 },
  box: { borderWidth: 1, borderRadius: 10, padding: 12 },
  mono: { fontFamily: "Menlo", fontSize: 13 },
  button: { borderWidth: 1, borderRadius: 12, paddingVertical: 14, paddingHorizontal: 16, alignItems: "center" },
  buttonText: { fontSize: 17, fontWeight: "600" },
});
