import { sha256Hex } from './secret-token.js';
import mongoose from 'mongoose';
import { RateLimiterMongo, RateLimiterRes } from 'rate-limiter-flexible';
import { AppError } from '../graphql/errors.js';
import { ErrorCode } from '../shared/error-codes.js';

/**
 * Limits attempts per key (e.g. per email, per IP) in MongoDB, so the limit holds across several
 * servers (rule 11). Keys are hashed before storage, so no email or IP is kept in clear text.
 *
 * Every attempt is counted up front with one atomic increment (`hit`), so parallel requests cannot
 * slip past the limit. A successful attempt then gives its point back (`forgive`) or clears the key
 * (`reset`), so in effect only failures count.
 */
export class AttemptLimiter {
  private limiter: RateLimiterMongo | undefined;

  constructor(
    private readonly name: string,
    private readonly maxAttempts: number,
    private readonly windowSeconds: number,
    private readonly message = 'Too many failed attempts. Try again later.',
  ) {}

  private get store(): RateLimiterMongo {
    this.limiter ??= new RateLimiterMongo({
      storeClient: mongoose.connection,
      tableName: 'rate_limits',
      keyPrefix: this.name,
      points: this.maxAttempts,
      duration: this.windowSeconds,
    });
    return this.limiter;
  }

  private static key(raw: string): string {
    return sha256Hex(raw);
  }

  /** Counts one attempt. Throws TOO_MANY_REQUESTS when the key has used up its attempts. */
  async hit(rawKey: string): Promise<void> {
    try {
      await this.store.consume(AttemptLimiter.key(rawKey));
    } catch (err) {
      if (!(err instanceof RateLimiterRes)) throw err;
      throw new AppError(ErrorCode.TOO_MANY_REQUESTS, this.message, {
        retryAfterSeconds: Math.max(1, Math.ceil(err.msBeforeNext / 1000)),
      });
    }
  }

  /** Gives back the point of one successful attempt. */
  async forgive(rawKey: string): Promise<void> {
    await this.store.reward(AttemptLimiter.key(rawKey), 1);
  }

  /** Clears the key completely. */
  async reset(rawKey: string): Promise<void> {
    await this.store.delete(AttemptLimiter.key(rawKey));
  }
}

/** The rate-limit key for a client IP; requests without one share a single key. */
export const ipKey = (ip: string | null | undefined): string => ip ?? 'unknown-ip';
