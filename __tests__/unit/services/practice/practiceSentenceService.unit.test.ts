/* eslint-disable @typescript-eslint/no-explicit-any */
import mongoose from 'mongoose';
import { Flashcard } from '~/models/flashcardModel.js';
import { PracticeSentence } from '~/models/practiceSentenceModel.js';
import { PracticeSentenceService } from '~/services/practiceSentenceService.js';
import { ApiError } from '~/middleware/apiError.js';
import { findLibraryExample } from '~/services/practice/libraryExamples.js';

jest.mock('~/models/flashcardModel.js');
jest.mock('~/models/practiceSentenceModel.js');
jest.mock('~/services/practice/libraryExamples.js');

const mockedFlashcard = Flashcard as jest.Mocked<typeof Flashcard>;
const mockedSentence = PracticeSentence as jest.Mocked<typeof PracticeSentence>;
const mockedLibrary = findLibraryExample as jest.Mock;

const oid = () => new mongoose.Types.ObjectId();
const USER = String(oid());

/** Mimics `Model.find(...).select(...).lean()` and `findOne(...).lean()`. */
const queryResult = (value: unknown) => {
    const q: any = {};
    q.select = jest.fn(() => q);
    q.lean = jest.fn(() => Promise.resolve(value));
    return q;
};

const card = (front: string, back = 'hợp đồng') => ({
    _id: oid(),
    front,
    back,
});

const stored = (c: { _id: any; front: string }, over: any = {}) => ({
    _id: oid(),
    flashcard: c._id,
    word: c.front.toLowerCase(),
    vi: 'Công ty đã ký hợp đồng.',
    chunks: [
        { vi: 'Công ty', en: 'the company', isTarget: false },
        { vi: 'đã ký', en: 'signed', isTarget: false },
        { vi: 'hợp đồng.', en: 'contract', isTarget: true },
    ],
    references: ['The company signed the contract.'],
    targetForms: ['contract'],
    usedCount: 0,
    ...over,
});

const generated = (over: any = {}) => ({
    vi: 'Công ty đã ký hợp đồng.',
    chunks: [
        { vi: 'Công ty', en: 'the company', isTarget: false },
        { vi: 'đã ký', en: 'signed', isTarget: false },
        { vi: 'hợp đồng.', en: 'contract', isTarget: true },
    ],
    references: ['The company signed the contract.'],
    targetForms: ['contract', 'contracts'],
    ...over,
});

describe('PracticeSentenceService', () => {
    let ai: { generateSentences: jest.Mock; generateFeedback: jest.Mock };
    let service: PracticeSentenceService;

    beforeEach(() => {
        jest.clearAllMocks();
        ai = {
            generateSentences: jest.fn(),
            generateFeedback: jest.fn(),
        };
        service = new PracticeSentenceService(ai);
        mockedLibrary.mockReturnValue(null);
        (mockedSentence.updateMany as jest.Mock).mockResolvedValue({});
        (mockedSentence.deleteMany as jest.Mock).mockResolvedValue({});
        (mockedSentence.insertMany as jest.Mock).mockImplementation(
            async (docs: any[]) => docs.map((d) => ({ ...d, _id: oid() }))
        );
    });

    describe('getPracticeSentences – input validation', () => {
        it.each([
            ['not an array', 'abc'],
            ['empty', []],
            ['malformed id', ['nope']],
            ['too many', Array.from({ length: 11 }, () => String(oid()))],
        ])('rejects %s', async (_label, input) => {
            await expect(
                service.getPracticeSentences(USER, input)
            ).rejects.toBeInstanceOf(ApiError);
            expect(mockedFlashcard.find).not.toHaveBeenCalled();
        });
    });

    describe('getPracticeSentences – serving', () => {
        it('serves cached sentences without calling the LLM', async () => {
            const c = card('contract');
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([c])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(
                queryResult([stored(c, { usedCount: 1 })])
            );

            const res = await service.getPracticeSentences(USER, [
                String(c._id),
            ]);

            expect(ai.generateSentences).not.toHaveBeenCalled();
            expect(res.unavailable).toEqual([]);
            expect(res.items).toHaveLength(1);
            expect(res.items[0]).toMatchObject({
                flashcardId: String(c._id),
                targetHint: { firstLetter: 'c', length: 8, words: 1 },
            });
            expect(mockedSentence.updateMany).toHaveBeenCalledTimes(1);
        });

        it('rotates to the least-served cached sentence', async () => {
            const c = card('contract');
            const seen = stored(c, { usedCount: 3 });
            const fresh = stored(c, { usedCount: 1 });
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([c])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(
                queryResult([seen, fresh])
            );

            const res = await service.getPracticeSentences(USER, [
                String(c._id),
            ]);
            expect(res.items[0].itemId).toBe(String(fresh._id));
        });

        it('batches every card that needs sentences into ONE LLM call', async () => {
            const a = card('contract');
            const b = card('negotiate');
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([a, b])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(queryResult([]));
            ai.generateSentences.mockResolvedValue(
                new Map([
                    [String(a._id), [generated()]],
                    [
                        String(b._id),
                        [
                            generated({
                                references: ['They negotiated a deal.'],
                                targetForms: ['negotiate', 'negotiated'],
                            }),
                        ],
                    ],
                ])
            );

            const res = await service.getPracticeSentences(USER, [
                String(a._id),
                String(b._id),
            ]);

            expect(ai.generateSentences).toHaveBeenCalledTimes(1);
            expect(ai.generateSentences.mock.calls[0][0]).toHaveLength(2);
            expect(res.items).toHaveLength(2);
            expect(mockedSentence.insertMany).toHaveBeenCalledTimes(1);
        });

        it('drops model output whose references lack the target word', async () => {
            const c = card('contract');
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([c])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(queryResult([]));
            ai.generateSentences.mockResolvedValue(
                new Map([
                    [
                        String(c._id),
                        [
                            generated({
                                references: ['The company signed the deal.'],
                            }),
                        ],
                    ],
                ])
            );

            const res = await service.getPracticeSentences(USER, [
                String(c._id),
            ]);
            expect(res.items).toEqual([]);
            expect(res.unavailable).toEqual([String(c._id)]);
            expect(mockedSentence.insertMany).not.toHaveBeenCalled();
        });

        it('keeps the sentence but drops chunks that do not reproduce it', async () => {
            const c = card('contract');
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([c])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(queryResult([]));
            ai.generateSentences.mockResolvedValue(
                new Map([
                    [
                        String(c._id),
                        [
                            generated({
                                chunks: [
                                    { vi: 'khác hẳn', en: 'x', isTarget: true },
                                ],
                            }),
                        ],
                    ],
                ])
            );

            const res = await service.getPracticeSentences(USER, [
                String(c._id),
            ]);
            expect(res.items).toHaveLength(1);
            expect(res.items[0].chunks).toEqual([]);
        });

        it('marks cards unavailable (no throw) when the LLM fails', async () => {
            const c = card('contract');
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([c])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(queryResult([]));
            ai.generateSentences.mockRejectedValue(new Error('429'));
            jest.spyOn(console, 'error').mockImplementation(() => undefined);

            const res = await service.getPracticeSentences(USER, [
                String(c._id),
            ]);
            expect(res).toEqual({ items: [], unavailable: [String(c._id)] });
        });

        it('still serves cached cards when generation fails for others', async () => {
            const cached = card('contract');
            const fresh = card('negotiate');
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([cached, fresh])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(
                queryResult([stored(cached)])
            );
            ai.generateSentences.mockRejectedValue(new Error('timeout'));
            jest.spyOn(console, 'error').mockImplementation(() => undefined);

            const res = await service.getPracticeSentences(USER, [
                String(cached._id),
                String(fresh._id),
            ]);
            expect(res.items).toHaveLength(1);
            expect(res.unavailable).toEqual([String(fresh._id)]);
        });

        it('lists cards the user does not own as unavailable', async () => {
            const foreign = String(oid());
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(queryResult([]));
            const res = await service.getPracticeSentences(USER, [foreign]);
            expect(res).toEqual({ items: [], unavailable: [foreign] });
            expect(ai.generateSentences).not.toHaveBeenCalled();
        });

        it('discards sentences generated for an older version of the card', async () => {
            const c = card('contract');
            const old = stored(c, { word: 'agreement' });
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([c])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(
                queryResult([old])
            );
            ai.generateSentences.mockResolvedValue(
                new Map([[String(c._id), [generated()]]])
            );

            const res = await service.getPracticeSentences(USER, [
                String(c._id),
            ]);
            expect(mockedSentence.deleteMany).toHaveBeenCalledWith({
                _id: { $in: [old._id] },
            });
            expect(ai.generateSentences).toHaveBeenCalledTimes(1);
            expect(res.items).toHaveLength(1);
        });

        it('skips cards whose front is a sentence rather than a word', async () => {
            const c = card('x'.repeat(61));
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([c])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(queryResult([]));
            const res = await service.getPracticeSentences(USER, [
                String(c._id),
            ]);
            expect(ai.generateSentences).not.toHaveBeenCalled();
            expect(res.unavailable).toEqual([String(c._id)]);
        });
    });

    describe('getPracticeSentences – resilience when the LLM is down', () => {
        const food = card('food', 'đồ ăn');
        const setup = () => {
            (mockedFlashcard.find as jest.Mock).mockReturnValue(
                queryResult([food])
            );
            (mockedSentence.find as jest.Mock).mockReturnValue(queryResult([]));
        };

        it('falls back to the library example pair', async () => {
            setup();
            ai.generateSentences.mockRejectedValue(new Error('402'));
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            mockedLibrary.mockReturnValue({
                vi: 'Nhà hàng này phục vụ đồ ăn ngon.',
                en: 'This restaurant serves delicious food.',
            });

            const res = await service.getPracticeSentences(USER, [
                String(food._id),
            ]);

            expect(res.unavailable).toEqual([]);
            expect(res.items[0].vi).toBe('Nhà hàng này phục vụ đồ ăn ngon.');
            expect(res.items[0].chunks).toEqual([]);
            const saved = (mockedSentence.insertMany as jest.Mock).mock
                .calls[0][0][0];
            expect(saved.source).toBe('library');
            expect(saved.references).toEqual([
                'This restaurant serves delicious food.',
            ]);
        });

        it('ignores a library example that does not contain the word', async () => {
            setup();
            ai.generateSentences.mockRejectedValue(new Error('402'));
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            mockedLibrary.mockReturnValue({
                vi: 'Tôi thích bánh mì.',
                en: 'I like bread.',
            });

            const res = await service.getPracticeSentences(USER, [
                String(food._id),
            ]);
            expect(res.items).toEqual([]);
            expect(res.unavailable).toEqual([String(food._id)]);
        });

        it('stops calling the LLM for a while after it fails', async () => {
            setup();
            ai.generateSentences.mockRejectedValue(new Error('402'));
            jest.spyOn(console, 'error').mockImplementation(() => undefined);

            await service.getPracticeSentences(USER, [String(food._id)]);
            await service.getPracticeSentences(USER, [String(food._id)]);
            expect(ai.generateSentences).toHaveBeenCalledTimes(1);

            const later = jest
                .spyOn(Date, 'now')
                .mockReturnValue(Date.now() + 61_000);
            await service.getPracticeSentences(USER, [String(food._id)]);
            later.mockRestore();
            expect(ai.generateSentences).toHaveBeenCalledTimes(2);
        });

        it('refuses AI feedback instantly during the cooldown', async () => {
            setup();
            ai.generateSentences.mockRejectedValue(new Error('402'));
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            await service.getPracticeSentences(USER, [String(food._id)]);

            (mockedSentence.findOne as jest.Mock).mockReturnValue(
                queryResult(stored(food))
            );
            await expect(
                service.getFeedback(USER, String(oid()), 'some answer here')
            ).rejects.toMatchObject({ status: 503 });
            expect(ai.generateFeedback).not.toHaveBeenCalled();
        });
    });

    describe('checkAnswer', () => {
        it('grades deterministically and suggests a review result', async () => {
            const c = card('contract');
            const item = stored(c);
            (mockedSentence.findOne as jest.Mock).mockReturnValue(
                queryResult(item)
            );

            const res = await service.checkAnswer(
                USER,
                String(item._id),
                'The company signed a contract.',
                false
            );
            expect(res.verdict).toBe('correct');
            expect(res.suggestedResult).toBe('remember');
            expect(res.references).toEqual(item.references);
            expect(ai.generateFeedback).not.toHaveBeenCalled();
        });

        it('suggests "forgot" once the target word was revealed', async () => {
            const c = card('contract');
            const item = stored(c);
            (mockedSentence.findOne as jest.Mock).mockReturnValue(
                queryResult(item)
            );
            const res = await service.checkAnswer(
                USER,
                String(item._id),
                'The company signed a contract.',
                true
            );
            expect(res.verdict).toBe('correct');
            expect(res.suggestedResult).toBe('forgot');
        });

        it('404s for an item that is not the caller’s', async () => {
            (mockedSentence.findOne as jest.Mock).mockReturnValue(
                queryResult(null)
            );
            await expect(
                service.checkAnswer(
                    USER,
                    String(oid()),
                    'hello there you',
                    false
                )
            ).rejects.toMatchObject({ status: 404 });
        });

        it.each([
            ['empty', '   '],
            ['not a string', 42],
            ['too long', 'a'.repeat(501)],
        ])('rejects an answer that is %s', async (_l, answer) => {
            await expect(
                service.checkAnswer(USER, String(oid()), answer, false)
            ).rejects.toMatchObject({ status: 400 });
        });
    });

    describe('getFeedback', () => {
        it('returns the AI feedback', async () => {
            const item = stored(card('contract'));
            (mockedSentence.findOne as jest.Mock).mockReturnValue(
                queryResult(item)
            );
            ai.generateFeedback.mockResolvedValue({
                feedback: 'Tốt',
                corrected: 'The company signed a contract.',
            });
            const res = await service.getFeedback(
                USER,
                String(item._id),
                'Company sign contract'
            );
            expect(res.corrected).toContain('contract');
            expect(ai.generateFeedback).toHaveBeenCalledWith(
                expect.objectContaining({
                    answer: 'Company sign contract',
                    targetWord: 'contract',
                })
            );
        });

        it('maps AI failure to a retryable 503', async () => {
            const item = stored(card('contract'));
            (mockedSentence.findOne as jest.Mock).mockReturnValue(
                queryResult(item)
            );
            ai.generateFeedback.mockRejectedValue(new Error('quota'));
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            await expect(
                service.getFeedback(USER, String(item._id), 'anything here')
            ).rejects.toMatchObject({ status: 503 });
        });
    });
});
