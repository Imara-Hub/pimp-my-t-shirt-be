import DataLoader from 'dataloader';
import { Types } from 'mongoose';
import { StaffModel, type StaffRecord } from '../modules/staff/model.js';

/**
 * Batched loaders, created fresh for every request (rule 17), so a list of N items makes one query
 * per related collection instead of N.
 */
export function createLoaders() {
  return {
    staffById: new DataLoader<string, StaffRecord | null>(async (ids) => {
      const rows = await StaffModel.find({
        _id: { $in: ids.map((id) => new Types.ObjectId(id)) },
      }).lean<StaffRecord[]>();
      const byId = new Map(rows.map((r) => [r._id.toString(), r]));
      return ids.map((id) => byId.get(id) ?? null);
    }),
  };
}

export type Loaders = ReturnType<typeof createLoaders>;
