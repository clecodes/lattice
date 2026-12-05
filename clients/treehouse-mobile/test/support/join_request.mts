import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeTreehouseJoinRequest } from "@treetopdevs/lattice-client";

// Prints a join request for a throwaway key (row 624, the exit run's revoke beat): demo scaffolding standing in
// for a second person whose invitation the admin then revokes. The seed is random, kept in memory only and never
// printed; only the public join request text is.
//
//   node_modules/.bin/tsx --preserve-symlinks test/support/join_request.mts

const publicKey = Buffer.from(ed25519.getPublicKey(randomBytes(32))).toString("base64");
console.log(encodeTreehouseJoinRequest({ publicKey }));
