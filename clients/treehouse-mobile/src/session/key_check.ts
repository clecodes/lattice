// The key check (01): the first ten letters and digits of a public key, read aloud to compare two phones. Pure
// and in the session layer, so screens and the custody adapter both use it without either importing the other.

export function pubkeyFingerprint(pubkeyBase64: string): string {
  const clean = pubkeyBase64.replace(/[^A-Za-z0-9]/g, "");
  return clean.slice(0, 10);
}
