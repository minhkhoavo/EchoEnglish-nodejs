import fs from 'fs';
import path from 'path';
import { normalizeText } from './answerGrader.js';

/**
 * The built-in vocabulary library ships a Vietnamese/English example pair per
 * word. That is a ready-made exercise that needs no LLM, which keeps the
 * practice mode working for library words when Gemini is out of quota.
 */
export interface LibraryExample {
    vi: string;
    en: string;
}

interface LibraryFile {
    data?: {
        cards?: Array<{
            word?: string;
            example?: { en?: string; vi?: string };
        }>;
    };
}

let index: Map<string, LibraryExample> | null = null;

function load(): Map<string, LibraryExample> {
    const map = new Map<string, LibraryExample>();
    const dir = path.join(process.cwd(), 'vocabulary');
    let files: string[] = [];
    try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
        return map;
    }
    for (const file of files) {
        try {
            const parsed = JSON.parse(
                fs.readFileSync(path.join(dir, file), 'utf-8')
            ) as LibraryFile;
            for (const card of parsed.data?.cards ?? []) {
                const word = normalizeText(card.word ?? '');
                const en = card.example?.en?.trim();
                const vi = card.example?.vi?.trim();
                if (word && en && vi && !map.has(word)) {
                    map.set(word, { vi, en });
                }
            }
        } catch (error) {
            console.error(`Cannot read vocabulary library ${file}:`, error);
        }
    }
    return map;
}

export function findLibraryExample(word: string): LibraryExample | null {
    index ??= load();
    return index.get(normalizeText(word)) ?? null;
}

/** Test hook: forget the cached index. */
export function resetLibraryExamples(): void {
    index = null;
}
