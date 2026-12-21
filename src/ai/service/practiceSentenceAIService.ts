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
    targetForms: string[];
}

export interface PracticeFeedbackInput {
    vi: string;
    answer: string;
    targetWord: string;
    reference: string;
}

export interface PracticeFeedback {
    feedback: string;
    corrected: string;
}

// The free Gemini tier is tiny: fail fast instead of letting the SDK retry
// for minutes while a learner stares at a spinner.
const GENERATE_TIMEOUT_MS = 25_000;
const FEEDBACK_TIMEOUT_MS = 20_000;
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
    targetForms: z.array(z.string()).optional().default([]),
});

const generationSchema = z.object({
    items: z.array(
        z.object({
            id: z.string(),
            sentences: z.array(z.unknown()).default([]),
        })
    ),
});

const feedbackSchema = z.object({
    feedback: z.string().min(1),
    corrected: z.string().optional().default(''),
});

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

    async generateFeedback(
        input: PracticeFeedbackInput
    ): Promise<PracticeFeedback> {
        const template = await promptManagerService.loadTemplate(
            'flashcard/practice_feedback'
        );
        const prompt = fill(template, {
            payload: JSON.stringify({
                vietnameseSentence: clip(input.vi, 400),
                learnerAnswer: clip(input.answer, 500),
                targetWord: clip(input.targetWord, 80),
                referenceTranslation: clip(input.reference, 400),
            }),
        });

        const chain = this.client
            .getModel(undefined, { temperature: 0.3, maxRetries: MAX_RETRIES })
            .pipe(new JsonOutputParser<Record<string, unknown>>());
        const raw = await chain.invoke(prompt, {
            signal: AbortSignal.timeout(FEEDBACK_TIMEOUT_MS),
        });

        const parsed = feedbackSchema.safeParse(raw);
        if (!parsed.success) {
            throw new Error('Practice feedback returned bad JSON');
        }
        return parsed.data;
    }
}

export const practiceSentenceAIService = new PracticeSentenceAIService();
