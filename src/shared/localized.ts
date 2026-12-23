import { Schema } from 'mongoose';

/** Customer-facing text in Swahili (default) and English (rule 16). */
export interface LocalizedText {
  sw: string;
  en: string;
}

/** Mongoose sub-schema for LocalizedText, shared by every model. */
export const localizedTextSchema = new Schema<LocalizedText>(
  { sw: { type: String, required: true }, en: { type: String, required: true } },
  { _id: false },
);
