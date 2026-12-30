import { createRequire, registerHooks } from "node:module";

// Node has no React Native: the join screen and its demo slot load with these stand-ins, so a test can render them
// with react-dom/server and press their buttons. Each stand-in renders its children or its text; Button records its
// props. The session the screen reads is the one the test puts on globalThis.

export interface ShownButton {
  testID: string;
  label: string;
  onPress(): void;
  accessibilityState?: { selected?: boolean };
}

const g = globalThis as unknown as { __session: unknown; __buttons: ShownButton[]; __redirects: string[] };
g.__buttons = [];
g.__redirects = [];

const stubs: Record<string, string> = {
  "react-native": "export const View = (p) => p.children ?? null; export const Text = View; export const TextInput = () => null; export const Pressable = (p) => { globalThis.__buttons.push(p); return p.children; }; export const Modal = (p) => (p.visible ? p.children : null); export const StyleSheet = { create: (s) => s, absoluteFill: {} }; export const AccessibilityInfo = { announceForAccessibility() {} }; export const AppState = { currentState: \"active\" }; export const Alert = { alert() {} }; export const Platform = { OS: \"ios\" }; export const Share = {};",
  "expo-router": "export const Redirect = (p) => { globalThis.__redirects.push(p.href); return null; }; export const router = { replace() {} };",
  "react-native-safe-area-context": "export const useSafeAreaInsets = () => ({ top: 0, bottom: 0 });",
  "../native/export_file": "export const writeExportFile = async () => null;",
  "../ui/ConfirmDialog": "export const ConfirmDialog = () => null;",
  "../ui/handoff": "export const copyText = async () => {}; export const pasteText = async () => \"\"; export const shareText = async () => {};",
  "./theme": "export const usePalette = () => ({});",
  "./SessionProvider": "export const useSession = () => globalThis.__session;",
  "./useReadModel": "export const useReadModel = (pick) => pick(globalThis.__session.model);",
  "../ui/theme": "export const usePalette = () => ({});",
  "../ui/SessionProvider": "export const useSession = () => globalThis.__session;",
  "../ui/OnboardingParts": "export const Page = (p) => p.children; export const Body = (p) => p.children ?? null; export const ArtifactBox = () => null; export const ErrorLine = (p) => p.text || null; export const Button = (p) => { globalThis.__buttons.push(p); return null; };",
};

registerHooks({
  resolve(specifier, context, next) {
    const source = stubs[specifier];
    return source === undefined ? next(specifier, context) : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});

// The server renderer asks every external store for a server snapshot; the app has none, so it is the snapshot.
const react = createRequire(import.meta.url)("react") as { useSyncExternalStore: (s: unknown, get: unknown, server?: unknown) => unknown };
const external = react.useSyncExternalStore;
react.useSyncExternalStore = (subscribe, get, server) => external(subscribe, get, server ?? get);

export function setSession(session: unknown): void {
  g.__session = session;
}

/** The buttons of the last render. */
export function takeButtons(): ShownButton[] {
  return g.__buttons.splice(0);
}

/** Where the last render redirected. */
export function takeRedirects(): string[] {
  return g.__redirects.splice(0);
}
