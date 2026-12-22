import mongoose from 'mongoose';
import { Flashcard } from '~/models/flashcardModel.js';
import { PracticeSentence } from '~/models/practiceSentenceModel.js';
import {
    practiceSentenceAIService,
    PracticeSentenceAIService,
    GeneratedSentence,
} from '~/ai/service/practiceSentenceAIService.js';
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

/** Lower-case and drop punctuation, to compare words and sentences. */
export const normalizeText = (input: string) =>
    input
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

interface CardLean {
    _id: mongoose.Types.ObjectId;
    front: string;
    back: string;
    phonetic?: string;
}

interface StoredSentence {
    _id: mongoose.Types.ObjectId;
    flashcard?: mongoose.Types.ObjectId;
    /** Only for AI-suggested words that are not flashcards (yet). */
    front?: string;
    meaning?: string;
    phonetic?: string;
    discovered?: boolean;
    word: string;
    vi: string;
    chunks: Array<{ vi: string; en?: string; isTarget?: boolean }>;
    references: string[];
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

export interface DiscoveredItemDTO extends PracticeItemDTO {
    /** The suggested word, so the client can show it as a card. */
    word: { front: string; meaning: string; phonetic: string };
}

export const DISCOVER_LEVELS = ['easy', 'medium', 'hard'] as const;
export type DiscoverLevel = (typeof DISCOVER_LEVELS)[number];
const MAX_DISCOVER = 8;
const DEFAULT_DISCOVER = 5;
const MAX_TOPIC_LENGTH = 60;
/** How long an unsaved suggestion stays gradable. */
const DISCOVER_TTL_MS = 24 * 60 * 60 * 1000;
/** Own words sent to the model so it avoids them (all are filtered after). */
const EXCLUDE_IN_PROMPT = 80;

export const normalizeWord = (front: string) => normalizeText(front);

const isValidId = (id: unknown): id is string =>
    typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);

class PracticeSentenceService {
    private aiCooldownUntil = 0;

    constructor(
        private readonly ai: Pick<
            PracticeSentenceAIService,
            'generateSentences' | 'gradeAnswer' | 'discoverWords'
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

    /**
     * Grades the learner's sentence with the LLM. There is no non-AI
     * fallback: when the model fails the learner gets a retryable 503 and can
     * try again or skip the exercise.
     */
    public checkAnswer = async (
        userId: string,
        itemId: unknown,
        answer: unknown,
        revealedTarget: unknown
    ) => {
        const text = this.requireAnswer(answer);
        const item = await this.requireItem(userId, itemId);
        const card = item.flashcard
            ? ((await Flashcard.findOne({
                  _id: item.flashcard,
                  createBy: userId,
              })
                  .select('back')
                  .lean()) as unknown as Pick<CardLean, 'back'> | null)
            : { back: item.meaning ?? '' };

        let grade;
        try {
            grade = await this.ai.gradeAnswer({
                vi: item.vi,
                answer: text,
                targetWord: item.word,
                targetMeaning: card?.back ?? '',
                references: item.references,
            });
        } catch (error) {
            console.error('Practice grading failed:', error);
            throw new ApiError(ErrorMessage.PRACTICE_AI_UNAVAILABLE);
        }

        // The exercise is "use this word": a sentence without it can never
        // pass, whatever the model's overall impression was.
        const verdict = grade.usedTarget ? grade.verdict : 'incorrect';
        const revealed = revealedTarget === true;
        return {
            verdict,
            usedTarget: grade.usedTarget,
            // A sentence without the word is capped, like its verdict.
            score: grade.usedTarget ? grade.score : Math.min(grade.score, 30),
            feedback: grade.feedback,
            strengths: grade.strengths,
            mistakes: grade.mistakes,
            corrected: grade.corrected,
            modelAnswer: item.references[0] ?? grade.corrected,
            // Remembering is about the word: a flawed sentence that used it
            // properly is still a remember; revealing it never is.
            suggestedResult:
                verdict !== 'incorrect' && !revealed ? 'remember' : 'forgot',
        };
    };

    /**
     * "AI picks": the model proposes new words (avoiding every word the
     * learner already has) with one exercise sentence each. Nothing is saved
     * as a flashcard; the suggestions only live for a day so they can be
     * graded, and the learner saves the ones they want.
     */
    public discover = async (
        userId: string,
        input: { topic?: unknown; level?: unknown; count?: unknown }
    ): Promise<{ items: DiscoveredItemDTO[] }> => {
        const topic = typeof input.topic === 'string' ? input.topic.trim() : '';
        const level = (input.level ?? 'medium') as DiscoverLevel;
        const count =
            input.count === undefined ? DEFAULT_DISCOVER : Number(input.count);
        if (
            topic.length > MAX_TOPIC_LENGTH ||
            !DISCOVER_LEVELS.includes(level) ||
            !Number.isInteger(count) ||
            count < 1 ||
            count > MAX_DISCOVER
        ) {
            throw new ApiError(ErrorMessage.PRACTICE_INVALID_REQUEST);
        }
        if (Date.now() < this.aiCooldownUntil) {
            throw new ApiError(ErrorMessage.PRACTICE_AI_UNAVAILABLE);
        }

        const owned = (await Flashcard.find({ createBy: userId })
            .select('front')
            .sort({ createdAt: -1 })
            .limit(1000)
            .lean()) as unknown as Array<{ front?: string }>;
        const ownedWords = owned
            .map((c) => c.front ?? '')
            .filter((w) => w.trim());
        const ownedSet = new Set(ownedWords.map((w) => normalizeWord(w)));

        let words;
        try {
            words = await this.ai.discoverWords({
                topic,
                level,
                count,
                exclude: ownedWords.slice(0, EXCLUDE_IN_PROMPT),
            });
        } catch (error) {
            console.error('Practice discovery failed:', error);
            this.aiCooldownUntil = Date.now() + AI_COOLDOWN_MS;
            throw new ApiError(ErrorMessage.PRACTICE_AI_UNAVAILABLE);
        }

        const seen = new Set<string>();
        const docs = [];
        for (const w of words) {
            const front = w.word.trim();
            const key = normalizeWord(front);
            const sentence = this.validate(w.sentence);
            if (
                !key ||
                front.length > MAX_WORD_LENGTH ||
                !w.meaning.trim() ||
                !sentence ||
                ownedSet.has(key) ||
                seen.has(key)
            ) {
                continue;
            }
            seen.add(key);
            docs.push({
                createBy: userId,
                discovered: true,
                word: key,
                front,
                meaning: w.meaning.trim(),
                phonetic: w.phonetic.trim(),
                vi: sentence.vi,
                chunks: sentence.chunks,
                references: sentence.references,
                usedCount: 1,
                lastServedAt: new Date(),
                expireAt: new Date(Date.now() + DISCOVER_TTL_MS),
            });
            if (docs.length === count) break;
        }
        if (!docs.length)
            throw new ApiError(ErrorMessage.PRACTICE_AI_UNAVAILABLE);

        const inserted = (await PracticeSentence.insertMany(
            docs
        )) as unknown as Array<StoredSentence & { toObject?: () => unknown }>;
        const items = inserted.map((doc) => {
            const plain = (
                typeof doc.toObject === 'function' ? doc.toObject() : doc
            ) as StoredSentence;
            const dto = this.toDTO(plain, {
                _id: plain._id,
                front: plain.front ?? '',
                back: plain.meaning ?? '',
            });
            return {
                ...dto,
                flashcardId: `discover:${plain._id}`,
                word: {
                    front: plain.front ?? '',
                    meaning: plain.meaning ?? '',
                    phonetic: plain.phonetic ?? '',
                },
            };
        });
        return { items };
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
            const valid = (generated.get(id) ?? [])
                .map((s) => this.validate(s))
                .filter((s): s is GeneratedSentence => s !== null)
                .slice(0, room);

            for (const sentence of valid) {
                docs.push({
                    flashcard: card._id,
                    createBy: userId,
                    word,
                    vi: sentence.vi,
                    chunks: sentence.chunks,
                    references: sentence.references,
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

    /**
     * Shape-check the model output: it needs example translations, and the
     * chunks (tap-for-meaning hints) must reproduce the sentence or are
     * dropped. Whether a sentence really exercises the word is left to the
     * model's instructions and to the AI grader.
     */
    private validate(sentence: GeneratedSentence): GeneratedSentence | null {
        const references = sentence.references
            .map((r) => r.trim())
            .filter(Boolean);
        const vi = sentence.vi.trim();
        if (!vi || references.length === 0) return null;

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
        return { vi, chunks, references };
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
