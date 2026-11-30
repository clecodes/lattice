// The key check (01): the first ten letters and digits of a public key, read aloud to compare two phones. Pure,
// so screens and their pure view helpers can show it without importing the device key store (row 624).

export function pubkeyFingerprint(pubkeyBase64: string): string {
  const clean = pubkeyBase64.replace(/[^A-Za-z0-9]/g, "");
  return clean.slice(0, 10);
}
