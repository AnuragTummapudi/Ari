import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * Invite passcodes are hashed with scrypt, a memory-hard key-derivation function, so a leaked database
 * cannot be brute-forced cheaply on GPUs. Each hash gets a fresh 16-byte random salt, so equal passcodes
 * produce different hashes and precomputed (rainbow) tables are useless.
 *
 * Stored format: scrypt$N$r$p$<salt>$<hash> (base64url). Keeping the cost parameters in the string means
 * they can be raised later: old hashes still verify, and needsRehash() reports them for upgrade.
 */
const KEY_LENGTH = 64;
const COST = { N: 16_384, r: 8, p: 1 } as const;
const MAX_MEMORY = 64 * 1024 * 1024;

// Callback API → Promise: scrypt(password, salt, keylen, options, callback) wrapped so it can be awaited.
function scryptAsync(password: string, salt: Buffer, keyLength: number, options: ScryptOptions) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (error, derivedKey) => (error ? reject(error) : resolve(derivedKey)));
  });
}

export function isValidPasscode(value: unknown): value is string {
  return typeof value === "string" && value.length >= 4 && value.length <= 64;
}

export async function hashPasscode(passcode: string) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(passcode, salt, KEY_LENGTH, { ...COST, maxmem: MAX_MEMORY });
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function parseStoredHash(stored: string) {
  const parts = stored.split("$");
  if (parts[0] !== "scrypt") return null;
  // Legacy format from before the parameters were stored: scrypt$<salt>$<hash>, created with Node's defaults.
  if (parts.length === 3) return { N: 16_384, r: 8, p: 1, salt: parts[1], hash: parts[2] };
  if (parts.length !== 6) return null;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every(Number.isInteger) || N < 2 || N > 1_048_576 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  return { N, r, p, salt: parts[4], hash: parts[5] };
}

export async function verifyPasscode(passcode: unknown, stored: string) {
  if (typeof passcode !== "string" || passcode.length > 64) return false;
  const parsed = parseStoredHash(stored);
  if (!parsed || !parsed.salt || !parsed.hash) return false;
  const expected = Buffer.from(parsed.hash, "base64url");
  if (expected.length < 16) return false;
  const actual = await scryptAsync(passcode, Buffer.from(parsed.salt, "base64url"), expected.length, { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: MAX_MEMORY });
  return timingSafeEqual(actual, expected); // constant-time: no early exit on the first differing byte
}

/** True when a stored hash uses older or weaker parameters than the current COST and should be re-hashed. */
export function needsRehash(stored: string) {
  const parsed = parseStoredHash(stored);
  return !parsed || stored.split("$").length !== 6 || parsed.N < COST.N || parsed.r < COST.r || parsed.p < COST.p;
}
