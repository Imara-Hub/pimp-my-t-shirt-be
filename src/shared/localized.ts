import { Schema } from 'mongoose';

/** Customer-facing text in Swahili (default) and English (rule 16). */
export interface LocalizedText {
  sw: string;
  en: string;
}

export type Lang = keyof LocalizedText;

/** The GraphQL `Language` enum (SW, EN) as a LocalizedText key; Swahili unless EN. */
export const languageOf = (l: string | null | undefined): Lang => (l === 'EN' ? 'en' : 'sw');

/** Mongoose sub-schema for LocalizedText, shared by every model. */
export const localizedTextSchema = new Schema<LocalizedText>(
  { sw: { type: String, required: true }, en: { type: String, required: true } },
  { _id: false },
);
