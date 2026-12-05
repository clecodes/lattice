// The petname rule (trimmed, at most 40 code points, empty is none) for the UI, which imports only the
// application layer; the LocalStore applies the same rule when it saves one.
export { normalizePetname } from "../local/local_store";
