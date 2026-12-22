import mongoose, { Schema, model, InferSchemaType, Types } from 'mongoose';
import { setBaseOptions } from './baseEntity.js';

/**
 * AI-generated "translate this Vietnamese sentence using the word" exercises,
 * cached per flashcard so a review session never has to wait for (or spend
 * quota on) the LLM for a card that already has sentences.
 */
const chunkSchema = new Schema(
    {
        vi: { type: String, required: true, trim: true },
        en: { type: String, default: '', trim: true },
        isTarget: { type: Boolean, default: false },
    },
    { _id: false }
);

const practiceSentenceSchema = new Schema(
    {
        // Missing for AI-suggested ("discovered") words the learner has not
        // saved as a flashcard.
        flashcard: {
            type: Schema.Types.ObjectId,
            ref: 'Flashcard',
            required: function (this: { discovered?: boolean }) {
                return !this.discovered;
            },
        },
        createBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        // Normalised card front at generation time; a mismatch means the
        // card was edited and the sentence is stale.
        word: { type: String, required: true, trim: true },
        vi: { type: String, required: true, trim: true },
        chunks: { type: [chunkSchema], default: [] },
        references: { type: [String], default: [] },
        // Discovered words carry their own card data and expire (TTL).
        discovered: { type: Boolean, default: false },
        front: { type: String, trim: true },
        meaning: { type: String, trim: true },
        phonetic: { type: String, trim: true },
        expireAt: { type: Date },
        usedCount: { type: Number, default: 0 },
        lastServedAt: { type: Date },
    },
    { collection: 'flashcard_practice_sentences' }
);

practiceSentenceSchema.index({ flashcard: 1, createBy: 1 });
practiceSentenceSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

setBaseOptions(practiceSentenceSchema);

export type PracticeSentenceType = InferSchemaType<
    typeof practiceSentenceSchema
> & {
    _id: Types.ObjectId;
};

export const PracticeSentence =
    mongoose.models.PracticeSentence ||
    model<PracticeSentenceType>('PracticeSentence', practiceSentenceSchema);
