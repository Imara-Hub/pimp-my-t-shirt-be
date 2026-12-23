import mongoose, { Schema, type ClientSession } from 'mongoose';

interface CounterRecord {
  _id: string;
  value: number;
}

const CounterModel = mongoose.model<CounterRecord>(
  'Counter',
  new Schema<CounterRecord>(
    { _id: String, value: { type: Number, required: true } },
    { versionKey: false },
  ),
  'counters',
);

/**
 * The next number in a named sequence (1, 2, 3...), atomic. Inside a transaction a rolled-back
 * order gives its number back, so order numbers have no gaps from failed checkouts.
 */
export async function nextSequence(name: string, session: ClientSession): Promise<number> {
  const counter = await CounterModel.findOneAndUpdate(
    { _id: name },
    { $inc: { value: 1 } },
    { upsert: true, returnDocument: 'after', session },
  ).lean<CounterRecord>();
  return counter.value;
}
