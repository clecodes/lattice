import { decodeCarrierOpFrame } from "./carrier";
import type { CarrierOpFrame, CarrierTerm } from "./carrier";
import { canonicalHighUint64Text } from "./uint64";

/**
 * The frame reader of catalog trust: `decodeCarrierOpFrame`, less any frame that holds an integer
 * above MAX_SAFE_INTEGER outside beacon metadata and `replace_catalog_v1` arguments. It is the
 * counterpart of `Treehouse.CatalogProductReader`, and catalog-trust outcomes depend on it: such a
 * history is `unsupported_cutoff` on both sides. A judge or a pull uses `decodeCarrierOpFrame`.
 */
export function decodeCatalogCarrierOpFrame(frame: unknown): CarrierOpFrame {
  const op = decodeCarrierOpFrame(frame);
  if (!readableBody(op.kind, op.body) || !readable(op.cap, "strict")) throw new Error("malformed carrier op");
  return op;
}

type Context = "strict" | "metadata" | "certificate" | "claim";

function readableBody(kind: CarrierOpFrame["kind"], body: CarrierTerm): boolean {
  if (body[0] !== "tuple") return readable(body, "strict");
  const [head, second, third] = body[1];
  const name = head?.[0] === "atom" ? head[1] : null;
  if (kind === "command" && name === "replace_catalog_v1" && body[1].length === 2 && second![0] === "list") return true;
  if (kind === "authority" && name === "beacon" && body[1].length === 2 && second![0] === "int") return true;
  if (kind === "authority" && name === "beacon" && body[1].length === 3) {
    return readable(second!, "strict") && readable(third!, "certificate");
  }
  if (kind === "authority" && name === "genesis" && body[1].length === 3 && third![0] === "map") {
    return readable(second!, "strict") && third![1].every(([key, value]) =>
      readable(key, "strict") && readable(value, key[0] === "atom" && key[1] === "__beacon__" ? "metadata" : "strict"));
  }
  return readable(body, "strict");
}

// `decodeCarrierOpFrame` has already checked every tag, arity, scalar and the nesting depth.
function readable(term: CarrierTerm, context: Context): boolean {
  const child = context === "strict" ? "strict" : "metadata";
  switch (term[0]) {
    case "int":
      return context !== "strict" || !canonicalHighUint64Text(term[1]);
    case "list":
    case "tuple":
    case "mapset":
      return term[1].every((value) => readable(value, child));
    case "map":
      return term[1].every(([key, value]) => {
        const name = key[0] === "atom" ? key[1] : null;
        const inner: Context = context === "certificate" && name === "claim" ? "claim"
          : context === "claim" && name === "epoch" && value[0] === "int" ? "strict" : child;
        return readable(key, child) && readable(value, inner);
      });
    default:
      return true;
  }
}
