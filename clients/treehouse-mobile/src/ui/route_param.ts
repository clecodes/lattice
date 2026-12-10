// A public key as a route parameter (row 624): keys are standard base64, whose `+`, `/` and `=` a path segment or
// query can alter, so the People tab passes base64url without padding and the screens turn it back. Pure.

export function keyToParam(pubkeyBase64: string): string {
  return pubkeyBase64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function keyFromParam(param: string): string {
  const standard = param.replace(/-/g, "+").replace(/_/g, "/");
  return standard + "=".repeat((4 - (standard.length % 4)) % 4);
}
