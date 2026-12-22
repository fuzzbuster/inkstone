import { scrypt as nodeScrypt } from 'node:crypto'
import { PASSWORD_MAX_LENGTH } from '../../shared/password-policy.ts'
import { fromBase64Url, timingSafeEqual, toBase64Url } from './encoding.ts'


const PASSWORD_MIN_LENGTH = 8
export { PASSWORD_MAX_LENGTH }
export const USERNAME_PATTERN = /^[a-z0-9_-]{3,32}$/
export const SCRYPT_N = 2 ** 14
export const SCRYPT_R = 8
export const SCRYPT_P = 5

const SCRYPT_KEY_BYTES = 32
const SCRYPT_SALT_BYTES = 16
const SCRYPT_MAX_MEMORY = 32 * 1024 * 1024
const DERIVATION_SHARDS = 8
export const PASSWORD_DERIVATION_PATH = '/derive-password'
const HASH_PATTERN = /^scrypt\$16384\$8\$5\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/
const DUMMY_HASH =
  'scrypt$16384$8$5$ABEiM0RVZneImaq7zN3u_w$EzsVp6WklW-qw8-htpRdJyzAeyRHPzojfjgoy1qFiRw'

interface ParsedPasswordHash {
  salt: Uint8Array
  expected: string
}

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase()
}

export function validateNewPassword(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must contain at least ${PASSWORD_MIN_LENGTH} characters`
  }
  if (password.length > PASSWORD_MAX_LENGTH) return 'Password is too long'
  return null
}

export async function hashPassword(password: string, vault?: DurableObjectNamespace): Promise<string> {
  if (password.length > PASSWORD_MAX_LENGTH) throw new Error('password_too_long')
  const salt = crypto.getRandomValues(new Uint8Array(SCRYPT_SALT_BYTES))
  const hash = await derivePassword(password, salt, vault)
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${toBase64Url(salt)}$${hash}`
}

export async function verifyPassword(
  password: string,
  stored: string,
  vault?: DurableObjectNamespace,
): Promise<boolean> {
  if (password.length > PASSWORD_MAX_LENGTH) return false
  const parsed = parsePasswordHash(stored)
  if (!parsed) return false
  try {
    const actual = await derivePassword(password, parsed.salt, vault)
    return timingSafeEqual(actual, parsed.expected)
  } catch (error) {
    if (vault) throw error
    return false
  }
}

export function isPasswordHash(stored: string): boolean {
  return parsePasswordHash(stored) !== null
}

export async function dummyVerify(vault?: DurableObjectNamespace): Promise<void> {
  await verifyPassword('definitely-not-the-password', DUMMY_HASH, vault)
}

export function decodeScryptSalt(value: unknown): Uint8Array | null {
  return decodeCanonicalBase64Url(value, SCRYPT_SALT_BYTES)
}

function parsePasswordHash(stored: string): ParsedPasswordHash | null {
  if (stored.length > 160) return null
  const match = HASH_PATTERN.exec(stored)
  if (!match) return null
  try {
    const salt = fromBase64Url(match[1]!)
    const expectedBytes = fromBase64Url(match[2]!)
    if (salt.byteLength !== SCRYPT_SALT_BYTES || expectedBytes.byteLength !== SCRYPT_KEY_BYTES) return null
    return { salt, expected: match[2]! }
  } catch {
    return null
  }
}

async function derivePassword(
  password: string,
  salt: Uint8Array,
  vault?: DurableObjectNamespace,
): Promise<string> {
  if (!vault) return toBase64Url(await deriveScrypt(password, salt))

  let derived: string | null
  try {
    const shard = crypto.getRandomValues(new Uint8Array(1))[0]! % DERIVATION_SHARDS
    const stub = vault.get(vault.idFromName(`password-derivation-${shard}`))
    const response = await stub.fetch(`https://credential-vault.internal${PASSWORD_DERIVATION_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, salt: toBase64Url(salt) }),
    })
    derived = response.ok ? await response.text() : null
  } catch {
    derived = null
  }
  if (derived === null || !decodeCanonicalBase64Url(derived, SCRYPT_KEY_BYTES)) {
    throw new Error('password_derivation_unavailable')
  }
  return derived
}

function decodeCanonicalBase64Url(value: unknown, size: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3)) return null
  try {
    const bytes = fromBase64Url(value)
    return bytes.byteLength === size && toBase64Url(bytes) === value ? bytes : null
  } catch {
    return null
  }
}

export function deriveScrypt(password: string, salt: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    nodeScrypt(
      password,
      salt,
      SCRYPT_KEY_BYTES,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAX_MEMORY },
      (error, derived) => {
        if (error) reject(error)
        else resolve(derived)
      },
    )
  })
}
