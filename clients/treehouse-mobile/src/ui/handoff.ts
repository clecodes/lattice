import * as Clipboard from "expo-clipboard";
import { Share } from "react-native";
import type { Handoff } from "../session/ports";
import { copyText } from "./clipboard";

// Text hand-offs for the ceremony artifacts (M2.2): Share through React Native's Share API (`message`, iOS and
// Android), Copy and Paste through expo-clipboard (SDK 58: getStringAsync resolves "" when the clipboard is
// empty or iOS paste permission is denied). No new native module, so no dev-build rebuild. QR is M2.3.

export async function shareText(text: string): Promise<void> {
  await Share.share({ message: text });
}

export async function pasteText(): Promise<string> {
  return Clipboard.getStringAsync();
}

export { copyText };

export const textHandoff: Handoff = { share: shareText, paste: pasteText };
