import { JsonOutputParser } from '@langchain/core/output_parsers';
import { z } from 'zod';
import { GoogleGenAIClient } from '../provider/googleGenAIClient.js';
import { promptManagerService } from './PromptManagerService.js';

export interface PracticeWordInput {
    id: string;
    word: string;
    meaning: string;
    phonetic?: string;
}

export interface GeneratedChunk {
    vi: string;
    en: string;
    isTarget: boolean;
}

export interface GeneratedSentence {
    vi: string;
    chunks: GeneratedChunk[];
    references: string[];
}

export interface DiscoverInput {
    topic: string;
    level: 'easy' | 'medium' | 'hard';
    count: number;
    /** Words the learner already has (never suggest these). */
    exclude: string[];
}

export interface DiscoveredWord {
    word: string;
    meaning: string;
    phonetic: string;
    sentence: GeneratedSentence;
}

export interface GradeAnswerInput {
    vi: string;
    answer: string;
    targetWord: string;
    /** What the learner noted the word means (the card back). */
    targetMeaning: string;
    /** Example translations; the grader accepts any correct wording. */
    references: string[];
}

export type PracticeVerdict = 'correct' | 'almost' | 'incorrect';

export interface PracticeMistake {
    type: string;
    /** Exact words from the learner's answer ('' when something is missing). */
    wrong: string;
    correct: string;
    explanation: string;
}

export interface PracticeGrade {
    verdict: PracticeVerdict;
    /** Does the learner's English contain the target word? */
    usedTarget: boolean;
    /** 0-100. */
    score: number;
    /** Vietnamese summary. */
    feedback: string;
    /** What the learner got right (Vietnamese). */
    strengths: string[];
    /** Concrete problems, most important first. */
    mistakes: PracticeMistake[];
    /** One improved English sentence containing the target word. */
    corrected: string;
}

// The free Gemini tier is tiny: fail fast instead of letting the SDK retry
// for minutes while a learner stares at a spinner.
const GENERATE_TIMEOUT_MS = 25_000;
const GRADE_TIMEOUT_MS = 20_000;
const MAX_RETRIES = 1;

const chunkSchema = z.object({
    vi: z.string().min(1),
    en: z.string().optional().default(''),
    isTarget: z.boolean().optional().default(false),
});

const sentenceSchema = z.object({
    vi: z.string().min(1),
    chunks: z.array(chunkSchema).optional().default([]),
    references: z.array(z.string()).default([]),
});

const generationSchema = z.object({
    items: z.array(
        z.object({
            id: z.string(),
            sentences: z.array(z.unknown()).default([]),
        })
    ),
});

const mistakeSchema = z.object({
    type: z.string().optional().default('other'),
    wrong: z.string().optional().default(''),
    correct: z.string().optional().default(''),
    explanation: z.string().min(1),
});

const gradeSchema = z.object({
    verdict: z.enum(['correct', 'almost', 'incorrect']),
    usedTarget: z.boolean(),
    score: z.number().optional(),
    feedback: z.string().min(1),
    // One malformed item must not throw away the whole grade.
    strengths: z.array(z.unknown()).optional().default([]),
    mistakes: z.array(z.unknown()).optional().default([]),
    corrected: z.string().optional().default(''),
});

const discoverSchema = z.object({
    words: z.array(z.unknown()).default([]),
});

const discoveredWordSchema = z.object({
    word: z.string().min(1),
    meaning: z.string().min(1),
    phonetic: z.string().optional().default(''),
    sentence: sentenceSchema,
});

const DEFAULT_SCORE = { correct: 92, almost: 62, incorrect: 20 } as const;

const clip = (value: string, max: number) => value.trim().slice(0, max);

/** Replace {{key}} with a value without treating `$&`-style patterns specially. */
function fill(template: string, values: Record<string, string>): string {
    return template.replace(/{{(\w+)}}/g, (whole, key: string) =>
        key in values ? values[key] : whole
    );
}

export class PracticeSentenceAIService {
    private client: GoogleGenAIClient;

    constructor(client: GoogleGenAIClient = new GoogleGenAIClient()) {
        this.client = client;
    }

    /** One LLM call for the whole batch. Returns id -> validated sentences. */
    async generateSentences(
        words: PracticeWordInput[],
        perWord = 2
    ): Promise<Map<string, GeneratedSentence[]>> {
        const result = new Map<string, GeneratedSentence[]>();
        if (!words.length) return result;

        const template = await promptManagerService.loadTemplate(
            'flashcard/practice_sentences'
        );
        const prompt = fill(template, {
            perWord: String(perWord),
            words: JSON.stringify(
                words.map((w) => ({
                    id: w.id,
                    word: clip(w.word, 80),
                    meaning: clip(w.meaning, 200),
                    ...(w.phonetic ? { phonetic: clip(w.phonetic, 40) } : {}),
                }))
            ),
        });

        const chain = this.client
            .getModel(undefined, { temperature: 0.7, maxRetries: MAX_RETRIES })
            .pipe(new JsonOutputParser<Record<string, unknown>>());
        const raw = await chain.invoke(prompt, {
            signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
        });

        const parsed = generationSchema.safeParse(raw);
        if (!parsed.success) {
            throw new Error('Practice sentence generation returned bad JSON');
        }

        const known = new Set(words.map((w) => w.id));
        for (const item of parsed.data.items) {
            if (!known.has(item.id)) continue;
            const sentences: GeneratedSentence[] = [];
            for (const candidate of item.sentences) {
                const checked = sentenceSchema.safeParse(candidate);
                if (checked.success) sentences.push(checked.data);
            }
            result.set(item.id, sentences);
        }
        return result;
    }

    /**
     * The AI proposes new vocabulary (not tied to any flashcard) together
     * with one exercise sentence per word. One LLM call for the whole batch.
     */
    async discoverWords(input: DiscoverInput): Promise<DiscoveredWord[]> {
        const template = await promptManagerService.loadTemplate(
            'flashcard/practice_discover'
        );
        const prompt = fill(template, {
            count: String(input.count),
            request: JSON.stringify({
                topic: clip(input.topic, 60),
                level: input.level,
                count: input.count,
                exclude: input.exclude.map((w) => clip(w, 60)),
            }),
        });

        const chain = this.client
            .getModel(undefined, { temperature: 0.8, maxRetries: MAX_RETRIES })
            .pipe(new JsonOutputParser<Record<string, unknown>>());
        const raw = await chain.invoke(prompt, {
            signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
        });

        const parsed = discoverSchema.safeParse(raw);
        if (!parsed.success) {
            throw new Error('Practice discovery returned bad JSON');
        }
        const words: DiscoveredWord[] = [];
        for (const candidate of parsed.data.words) {
            const w = discoveredWordSchema.safeParse(candidate);
            if (!w.success) continue;
            words.push({
                word: clip(w.data.word, 60),
                meaning: clip(w.data.meaning, 200),
                phonetic: clip(w.data.phonetic, 40),
                sentence: w.data.sentence,
            });
        }
        return words;
    }

    /**
     * The one and only grader: the LLM judges the learner's sentence against
     * the Vietnamese original and the target word, and explains it in
     * Vietnamese. There is deliberately no non-AI fallback.
     */
    async gradeAnswer(input: GradeAnswerInput): Promise<PracticeGrade> {
        const template = await promptManagerService.loadTemplate(
            'flashcard/practice_grading'
        );
        const prompt = fill(template, {
            payload: JSON.stringify({
                vietnameseSentence: clip(input.vi, 400),
                targetWord: clip(input.targetWord, 80),
                targetMeaning: clip(input.targetMeaning, 200),
                learnerAnswer: clip(input.answer, 500),
                exampleTranslations: input.references
                    .slice(0, 3)
                    .map((r) => clip(r, 400)),
            }),
        });

        const chain = this.client
            .getModel(undefined, { temperature: 0.2, maxRetries: MAX_RETRIES })
            .pipe(new JsonOutputParser<Record<string, unknown>>());
        const raw = await chain.invoke(prompt, {
            signal: AbortSignal.timeout(GRADE_TIMEOUT_MS),
        });

        const parsed = gradeSchema.safeParse(raw);
        if (!parsed.success) {
            throw new Error('Practice grading returned bad JSON');
        }
        const g = parsed.data;
        const strengths = g.strengths
            .filter((x): x is string => typeof x === 'string' && !!x.trim())
            .map((x) => clip(x, 300))
            .slice(0, 4);
        const mistakes: PracticeMistake[] = [];
        for (const candidate of g.mistakes) {
            const m = mistakeSchema.safeParse(candidate);
            if (!m.success) continue;
            mistakes.push({
                type: clip(m.data.type, 30).toLowerCase() || 'other',
                wrong: clip(m.data.wrong, 200),
                correct: clip(m.data.correct, 200),
                explanation: clip(m.data.explanation, 400),
            });
            if (mistakes.length === 6) break;
        }
        const score =
            typeof g.score === 'number' && Number.isFinite(g.score)
                ? Math.min(100, Math.max(0, Math.round(g.score)))
                : DEFAULT_SCORE[g.verdict];
        return {
            verdict: g.verdict,
            usedTarget: g.usedTarget,
            score,
            feedback: g.feedback,
            strengths,
            mistakes,
            corrected: g.corrected,
        };
    }
}

export const practiceSentenceAIService = new PracticeSentenceAIService();
