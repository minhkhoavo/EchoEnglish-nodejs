import mongoose from 'mongoose';
import { PracticeSentence } from '~/models/practiceSentenceModel.js';

// Uses the real Mongoose schema (no database needed) so schema mistakes are
// caught here instead of at the first request in production.
describe('PracticeSentence model', () => {
    const valid = () => ({
        flashcard: new mongoose.Types.ObjectId(),
        createBy: new mongoose.Types.ObjectId(),
        word: 'contract',
        vi: 'Công ty đã ký hợp đồng.',
        chunks: [{ vi: 'hợp đồng', en: 'contract', isTarget: true }],
        references: ['The company signed the contract.'],
        targetForms: ['contract'],
    });

    it('accepts a complete document and applies defaults', () => {
        const doc = new PracticeSentence(valid());
        expect(doc.validateSync()).toBeUndefined();
        const plain = doc.toObject();
        expect(plain.usedCount).toBe(0);
        expect(plain.source).toBe('ai');
        expect(plain.chunks[0]).not.toHaveProperty('_id');
    });

    it.each(['flashcard', 'createBy', 'word', 'vi'])('requires %s', (field) => {
        const data: Record<string, unknown> = valid();
        delete data[field];
        const error = new PracticeSentence(data).validateSync();
        expect(error?.errors[field]).toBeDefined();
    });

    it('rejects an unknown source', () => {
        const error = new PracticeSentence({
            ...valid(),
            source: 'magic',
        }).validateSync();
        expect(error?.errors.source).toBeDefined();
    });

    it('is indexed for the per-card lookup', () => {
        const indexes = PracticeSentence.schema.indexes();
        expect(indexes).toContainEqual([
            { flashcard: 1, createBy: 1 },
            expect.anything(),
        ]);
    });
});
