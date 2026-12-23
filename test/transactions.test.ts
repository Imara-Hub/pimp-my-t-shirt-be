import mongoose, { Schema } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withTransaction } from '../src/lib/transactions.js';
import { connectTestDb, disconnectTestDb } from './helpers/db.js';

// Test-only model: no business model exists in Feature 1.
const Sample = mongoose.model('TxSample', new Schema({ name: { type: String, required: true } }));

describe('withTransaction', () => {
  beforeAll(async () => {
    await connectTestDb();
    await Sample.createCollection(); // collections cannot be created inside a transaction on every server version
  });
  afterAll(disconnectTestDb);
  beforeEach(async () => {
    await Sample.deleteMany({});
  });

  it('commits every write and returns the callback result', async () => {
    const result = await withTransaction(async (session) => {
      await Sample.create([{ name: 'a' }], { session });
      await Sample.create([{ name: 'b' }], { session });
      return 'done';
    });
    expect(result).toBe('done');
    expect(await Sample.countDocuments()).toBe(2);
  });

  it('rolls back every write when the callback throws, and re-throws', async () => {
    await expect(
      withTransaction(async (session) => {
        await Sample.create([{ name: 'a' }], { session });
        await Sample.create([{ name: 'b' }], { session });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await Sample.countDocuments()).toBe(0);
  });

  it('keeps uncommitted writes invisible outside the transaction', async () => {
    let seenOutside = -1;
    await withTransaction(async (session) => {
      await Sample.create([{ name: 'hidden' }], { session });
      seenOutside = await Sample.countDocuments(); // no session: reads committed data only
    });
    expect(seenOutside).toBe(0);
    expect(await Sample.countDocuments()).toBe(1);
  });
});
