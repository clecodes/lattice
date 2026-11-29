// Row 614 producer: the sticky-fallback requests as full public resolver
// inputs, for the three-owner comparison in the native retained tests.
import { stickyFallbackCases, stickyFallbackExpected } from "./catalog_sticky_fallback_cases";
const cases = (await stickyFallbackCases()).map(({ name, installed, incoming, expectedKind, expectedReason }) => ({ name, input: { installed, expected: { ...stickyFallbackExpected }, incoming }, expectedKind, expectedReason }));
await new Promise((resolve) => process.stdout.write(JSON.stringify({ cases }) + "\n", () => resolve()));
