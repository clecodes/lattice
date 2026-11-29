// Row 614 producer: the sticky-fallback requests as full public resolver
// inputs in both delivery orders, each with the TypeScript decision, for the
// three-owner comparison in the native retained and BEAM tests.
import { evaluateTreehouseCatalogTrust } from "../../src/treehouse_catalog_trust";
import { reverseOrder, stickyFallbackCases, stickyFallbackExpected } from "./catalog_sticky_fallback_cases";
const forward = (await stickyFallbackCases()).map(({ name, installed, incoming, expectedKind, expectedReason }) => ({ name, input: { installed, expected: { ...stickyFallbackExpected }, incoming }, expectedKind, expectedReason }));
const requests = [...forward, ...forward.map((item) => ({ ...item, name: `${item.name}@reversed`, input: reverseOrder(item.input) }))];
const cases = await Promise.all(requests.map(async (item) => ({ ...item, decision: await evaluateTreehouseCatalogTrust(structuredClone(item.input)) })));
await new Promise((resolve) => process.stdout.write(JSON.stringify({ cases }) + "\n", () => resolve()));
