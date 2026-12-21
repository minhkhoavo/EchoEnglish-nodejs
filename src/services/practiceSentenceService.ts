import mongoose from 'mongoose';
import { Flashcard } from '~/models/flashcardModel.js';
import { PracticeSentence } from '~/models/practiceSentenceModel.js';
import {
    practiceSentenceAIService,
    PracticeSentenceAIService,
    GeneratedSentence,
} from '~/ai/service/practiceSentenceAIService.js';
import {
    gradeAnswer,
    matchTarget,
    normalizeText,
    suggestReviewResult,
    tokenize,
} from '~/services/practice/answerGrader.js';
import { findLibraryExample } from '~/services/practice/libraryExamples.js';
import { ApiError } from '~/middleware/apiError.js';
import { ErrorMessage } from '~/enum/errorMessage.js';

/** Cards that can be prepared in one request (= one LLM call). */
export const MAX_BATCH = 10;
const SENTENCES_PER_WORD = 2;
/** Cap on cached sentences per card. */
const MAX_PER_CARD = 6;
/** Once every cached sentence was served this often, top the pool up. */
const REFRESH_AFTER_USES = 2;
const MAX_ANSWER_LENGTH = 500;
/** After an LLM failure, skip the LLM for this long instead of retrying. */
const AI_COOLDOWN_MS = 60_000;
/** Cards whose front is longer than this are sentences, not vocabulary. */
const MAX_WORD_LENGTH = 60;

interface CardLean {
    _id: mongoose.Types.ObjectId;
    front: string;
    back: string;
    phonetic?: string;
}

interface StoredSentence {
    _id: mongoose.Types.ObjectId;
    flashcard: mongoose.Types.ObjectId;
    word: string;
    vi: string;
    chunks: Array<{ vi: string; en?: string; isTarget?: boolean }>;
    references: string[];
    targetForms: string[];
    usedCount?: number;
    lastServedAt?: Date;
}

export interface PracticeItemDTO {
    itemId: string;
    flashcardId: string;
    vi: string;
    chunks: Array<{ vi: string; en: string; isTarget: boolean }>;
    /** Lets the UI show "c _ _ _ _ _ _ t" without sending the answer text. */
    targetHint: { firstLetter: string; length: number; words: number };
}

export const normalizeWord = (front: string) => normalizeText(front);

const isValidId = (id: unknown): id is string =>
    typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);

class PracticeSentenceService {
    private aiCooldownUntil = 0;

    constructor(
        private readonly ai: Pick<
            PracticeSentenceAIService,
            'generateSentences' | 'generateFeedback'
        > = practiceSentenceAIService
    ) {}

    /**
     * Returns one exercise per requested card (cached when possible, one
     * batched LLM call for the rest). Cards that cannot be served - unknown,
     * not the user's, not vocabulary, or the LLM is down - are listed in
     * `unavailable` so the client can simply skip the exercise for them.
     */
    public getPracticeSentences = async (
        userId: string,
        flashcardIds: unknown
    ): Promise<{ items: PracticeItemDTO[]; unavailable: string[] }> => {
        if (!Array.isArray(flashcardIds) || flashcardIds.length === 0) {
            throw new ApiError(ErrorMessage.PRACTICE_INVALID_REQUEST);
        }
        const ids = [...new Set(flashcardIds)];
        if (ids.length > MAX_BATCH || !ids.every(isValidId)) {
            throw new ApiError(ErrorMessage.PRACTICE_INVALID_REQUEST);
        }

        const cards = (await Flashcard.find({
            _id: { $in: ids },
            createBy: userId,
        })
            .select('front back phonetic')
            .lean()) as unknown as CardLean[];

        const pool = new Map<string, StoredSentence[]>();
        const cardById = new Map(cards.map((c) => [String(c._id), c]));
        const stored = (await PracticeSentence.find({
            flashcard: { $in: cards.map((c) => c._id) },
            createBy: userId,
        }).lean()) as unknown as StoredSentence[];

        const staleIds: mongoose.Types.ObjectId[] = [];
        for (const item of stored) {
            const card = cardById.get(String(item.flashcard));
            if (!card || item.word !== normalizeWord(card.front)) {
                staleIds.push(item._id);
                continue;
            }
            const key = String(item.flashcard);
            pool.set(key, [...(pool.get(key) ?? []), item]);
        }
        if (staleIds.length) {
            await PracticeSentence.deleteMany({ _id: { $in: staleIds } });
        }

        const usable = cards.filter(
            (c) =>
                normalizeWord(c.front).length > 0 &&
                c.front.length <= MAX_WORD_LENGTH
        );
        const needsGeneration = usable.filter((c) => {
            const have = pool.get(String(c._id)) ?? [];
            if (have.length === 0) return true;
            return (
                have.length < MAX_PER_CARD &&
                have.every((s) => (s.usedCount ?? 0) >= REFRESH_AFTER_USES)
            );
        });

        if (needsGeneration.length) {
            await this.generateInto(userId, needsGeneration, pool);
        }

        const items: PracticeItemDTO[] = [];
        const served: mongoose.Types.ObjectId[] = [];
        const unavailable: string[] = [];
        for (const id of ids) {
            const card = cardById.get(id);
            const candidates = pool.get(id) ?? [];
            if (!card || candidates.length === 0) {
                unavailable.push(id);
                continue;
            }
            const pick = this.pickLeastServed(candidates);
            served.push(pick._id);
            items.push(this.toDTO(pick, card));
        }

        if (served.length) {
            await PracticeSentence.updateMany(
                { _id: { $in: served } },
                { $inc: { usedCount: 1 }, $set: { lastServedAt: new Date() } }
            );
        }
        return { items, unavailable };
    };

    /** Deterministic grading; never calls the LLM. */
    public checkAnswer = async (
        userId: string,
        itemId: unknown,
        answer: unknown,
        revealedTarget: unknown
    ) => {
        const text = this.requireAnswer(answer);
        const item = await this.requireItem(userId, itemId);

        const grade = gradeAnswer({
            answer: text,
            references: item.references,
            target: { word: item.word, forms: item.targetForms },
        });
        return {
            ...grade,
            references: item.references,
            suggestedResult: suggestReviewResult(
                grade,
                revealedTarget === true
            ),
        };
    };

    /** Optional, explicit AI feedback; failures surface as a retryable 503. */
    public getFeedback = async (
        userId: string,
        itemId: unknown,
        answer: unknown
    ) => {
        const text = this.requireAnswer(answer);
        const item = await this.requireItem(userId, itemId);
        if (Date.now() < this.aiCooldownUntil) {
            throw new ApiError(ErrorMessage.PRACTICE_AI_UNAVAILABLE);
        }
        try {
            return await this.ai.generateFeedback({
                vi: item.vi,
                answer: text,
                targetWord: item.word,
                reference: item.references[0] ?? '',
            });
        } catch (error) {
            console.error('Practice feedback failed:', error);
            this.aiCooldownUntil = Date.now() + AI_COOLDOWN_MS;
            throw new ApiError(ErrorMessage.PRACTICE_AI_UNAVAILABLE);
        }
    };

    private async generateInto(
        userId: string,
        cards: CardLean[],
        pool: Map<string, StoredSentence[]>
    ) {
        let generated: Awaited<
            ReturnType<PracticeSentenceAIService['generateSentences']>
        > = new Map();
        if (Date.now() >= this.aiCooldownUntil) {
            try {
                generated = await this.ai.generateSentences(
                    cards.map((c) => ({
                        id: String(c._id),
                        word: c.front,
                        meaning: c.back,
                        phonetic: c.phonetic,
                    })),
                    SENTENCES_PER_WORD
                );
            } catch (error) {
                // Cards that already have cached sentences are still served.
                console.error('Practice sentence generation failed:', error);
                this.aiCooldownUntil = Date.now() + AI_COOLDOWN_MS;
            }
        }

        const docs = [];
        for (const card of cards) {
            const id = String(card._id);
            const word = normalizeWord(card.front);
            const have = pool.get(id)?.length ?? 0;
            const room = Math.max(MAX_PER_CARD - have, 0);
            let valid: Array<GeneratedSentence & { source: 'ai' | 'library' }> =
                (generated.get(id) ?? [])
                    .map((s) => this.validate(word, s))
                    .filter((s): s is GeneratedSentence => s !== null)
                    .slice(0, room)
                    .map((s) => ({ ...s, source: 'ai' as const }));

            // Nothing from the LLM and nothing cached: fall back to the
            // library's own example pair so the exercise still works.
            if (valid.length === 0 && have === 0) {
                const fallback = this.libraryFallback(word);
                if (fallback) valid = [fallback];
            }

            for (const sentence of valid) {
                docs.push({
                    flashcard: card._id,
                    createBy: userId,
                    word,
                    vi: sentence.vi,
                    chunks: sentence.chunks,
                    references: sentence.references,
                    targetForms: sentence.targetForms,
                    source: sentence.source,
                    usedCount: 0,
                });
            }
        }
        if (!docs.length) return;

        const inserted = (await PracticeSentence.insertMany(
            docs
        )) as unknown as Array<StoredSentence & { toObject?: () => unknown }>;
        for (const doc of inserted) {
            const plain = (
                typeof doc.toObject === 'function' ? doc.toObject() : doc
            ) as StoredSentence;
            const key = String(plain.flashcard);
            pool.set(key, [...(pool.get(key) ?? []), plain]);
        }
    }

    private libraryFallback(
        word: string
    ): (GeneratedSentence & { source: 'library' }) | null {
        const example = findLibraryExample(word);
        if (!example) return null;
        // Library examples carry no chunk glosses; hints fall back to the
        // card's own meaning and the first-letter ladder in the client.
        const validated = this.validate(word, {
            vi: example.vi,
            chunks: [],
            references: [example.en],
            targetForms: [],
        });
        return validated ? { ...validated, source: 'library' } : null;
    }

    /**
     * Never trust the model blindly: keep only references that really contain
     * the target word, and only chunks that reproduce the sentence.
     */
    private validate(
        word: string,
        sentence: GeneratedSentence
    ): GeneratedSentence | null {
        const forms = sentence.targetForms
            .map((f) => normalizeText(f))
            .filter(Boolean);
        const references = sentence.references
            .map((r) => r.trim())
            .filter((r) => {
                if (!r) return false;
                // A reference must contain the word itself, not a near-miss.
                const { match } = matchTarget(tokenize(r), { word, forms });
                return match === 'exact' || match === 'inflected';
            });
        if (references.length === 0) return null;

        const vi = sentence.vi.trim();
        const joined = sentence.chunks.map((c) => c.vi).join(' ');
        const chunksOk =
            sentence.chunks.length > 0 &&
            normalizeText(joined) === normalizeText(vi);
        let seenTarget = false;
        const chunks = chunksOk
            ? sentence.chunks.map((c) => {
                  const isTarget = c.isTarget && !seenTarget;
                  seenTarget = seenTarget || isTarget;
                  return {
                      vi: c.vi.trim(),
                      en: (c.en ?? '').trim(),
                      isTarget,
                  };
              })
            : [];
        return { vi, chunks, references, targetForms: forms };
    }

    private pickLeastServed(items: StoredSentence[]): StoredSentence {
        return [...items].sort(
            (a, b) =>
                (a.usedCount ?? 0) - (b.usedCount ?? 0) ||
                (a.lastServedAt?.getTime() ?? 0) -
                    (b.lastServedAt?.getTime() ?? 0)
        )[0];
    }

    private toDTO(item: StoredSentence, card: CardLean): PracticeItemDTO {
        const front = card.front.trim();
        return {
            itemId: String(item._id),
            flashcardId: String(card._id),
            vi: item.vi,
            chunks: (item.chunks ?? []).map((c) => ({
                vi: c.vi,
                en: c.en ?? '',
                isTarget: !!c.isTarget,
            })),
            targetHint: {
                firstLetter: front.charAt(0).toLowerCase(),
                length: front.replace(/\s+/g, '').length,
                words: front.split(/\s+/).filter(Boolean).length,
            },
        };
    }

    private requireAnswer(answer: unknown): string {
        if (typeof answer !== 'string') {
            throw new ApiError(ErrorMessage.PRACTICE_INVALID_REQUEST);
        }
        const text = answer.trim();
        if (!text || text.length > MAX_ANSWER_LENGTH) {
            throw new ApiError(ErrorMessage.PRACTICE_INVALID_REQUEST);
        }
        return text;
    }

    private async requireItem(userId: string, itemId: unknown) {
        if (!isValidId(itemId)) {
            throw new ApiError(ErrorMessage.PRACTICE_INVALID_REQUEST);
        }
        const item = (await PracticeSentence.findOne({
            _id: itemId,
            createBy: userId,
        }).lean()) as unknown as StoredSentence | null;
        if (!item) throw new ApiError(ErrorMessage.PRACTICE_SENTENCE_NOT_FOUND);
        return item;
    }
}

export { PracticeSentenceService };
export default new PracticeSentenceService();
