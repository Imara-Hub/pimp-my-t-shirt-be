import { createHash, randomBytes } from 'node:crypto';
import { errors, jwtVerify, SignJWT } from 'jose';
import { getEnv } from '../../config/env.js';

const ISSUER = 'pimp-my-t-shirt-be';
const AUDIENCE = 'admin-dashboard';

let secretKey: Uint8Array | undefined;
const key = () => (secretKey ??= new TextEncoder().encode(getEnv().JWT_ACCESS_SECRET));

export interface SignedAccessToken {
  token: string;
  expiresAt: Date;
}

/** Short-lived access token. `tv` is the staff tokenVersion: bumping it invalidates the token. */
export async function signAccessToken(
  staffId: string,
  tokenVersion: number,
): Promise<SignedAccessToken> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const exp = nowSeconds + getEnv().ACCESS_TOKEN_TTL_SECONDS;
  const token = await new SignJWT({ tv: tokenVersion })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(staffId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(exp)
    .sign(key());
  return { token, expiresAt: new Date(exp * 1000) };
}

export type VerifiedAccessToken =
  | { ok: true; staffId: string; tokenVersion: number }
  | { ok: false; reason: 'expired' | 'invalid' };

export async function verifyAccessToken(token: string): Promise<VerifiedAccessToken> {
  try {
    const { payload } = await jwtVerify(token, key(), {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    if (typeof payload.sub !== 'string' || typeof payload.tv !== 'number') {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, staffId: payload.sub, tokenVersion: payload.tv };
  } catch (err) {
    return { ok: false, reason: err instanceof errors.JWTExpired ? 'expired' : 'invalid' };
  }
}

/** 256-bit random refresh token, sent only in the httpOnly cookie. */
export function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
