/**
 * Deterministic grader for "translate the Vietnamese sentence into English
 * using the word you are learning" exercises.
 *
 * It deliberately avoids the LLM: the decision "did the learner produce the
 * target word, and is the rest of the sentence close to an accepted
 * translation" is cheap, instant and free of quota. Open-ended feedback is a
 * separate, optional AI call.
 */

export type TargetMatch = 'exact' | 'inflected' | 'typo' | 'none';
export type Verdict = 'correct' | 'almost' | 'incorrect';

export interface GradeTarget {
    /** The card front, e.g. "contract" or "look forward to". */
    word: string;
    /** Other accepted surface forms, e.g. ["contracts", "contracted"]. */
    forms?: string[];
}

export interface GradeResult {
    verdict: Verdict;
    /** 0..1 content-word overlap with the closest accepted translation. */
    score: number;
    targetMatch: TargetMatch;
    /** The text from the answer that satisfied the target, if any. */
    matchedForm?: string;
    bestReference: string;
    answerTokenCount: number;
    /** Content words of the closest reference the answer did not contain. */
    missingWords: string[];
}

/** Score at/above which a sentence containing the target counts as correct. */
export const CORRECT_THRESHOLD = 0.5;
/** Answers shorter than this many tokens are never "correct". */
const MIN_ANSWER_TOKENS = 3;
/** Max tokens allowed between the parts of a multi-word target. */
const PHRASE_MAX_GAP = 3;

const CONTRACTIONS: Array<[RegExp, string]> = [
    [/\bcan't\b/g, 'can not'],
    [/\bwon't\b/g, 'will not'],
    [/\bshan't\b/g, 'shall not'],
    [/n't\b/g, ' not'],
    [/'m\b/g, ' am'],
    [/'re\b/g, ' are'],
    [/'ll\b/g, ' will'],
    [/'ve\b/g, ' have'],
    [/'d\b/g, ' would'],
];

const STOPWORDS = new Set(
    (
        'a an the and or but if so as of at by for from in into on onto to ' +
        'with without about over under up down out off than then that this ' +
        'these those there here it its he him his she her they them their we ' +
        'us our you your i me my is am are was were be been being do does did ' +
        'have has had will would can could shall should may might must not no ' +
        'very just also too more most some any each every all both'
    ).split(' ')
);

/** Lower-case, unify quotes, drop punctuation except in-word ' and -. */
export function normalizeText(input: string): string {
    return input
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[‘’`´]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/[^\p{L}\p{N}'\-\s]/gu, ' ')
        .replace(/(^|\s)['-]+|['-]+(\s|$)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function tokenize(input: string): string[] {
    let text = normalizeText(input);
    for (const [pattern, replacement] of CONTRACTIONS) {
        text = text.replace(pattern, replacement);
    }
    return text
        .replace(/'s\b/g, '')
        .replace(/-/g, ' ')
        .split(' ')
        .filter(Boolean);
}

const hasVowel = (s: string) => /[aeiouy]/.test(s);

/**
 * Tiny suffix stripper. It does not need to be linguistically correct, only
 * to map the inflections of one word to the same key (make/making/makes,
 * stop/stopped, study/studies).
 */
export function stem(word: string): string {
    let s = word;
    if (s.length <= 3) return s;
    if (s.endsWith('ies') && s.length > 4) {
        s = s.slice(0, -3) + 'y';
    } else if (s.endsWith('ied') && s.length > 4) {
        s = s.slice(0, -3) + 'y';
    } else if (s.endsWith('ing') && s.length > 5 && hasVowel(s.slice(0, -3))) {
        s = s.slice(0, -3);
    } else if (s.endsWith('ed') && s.length > 4 && hasVowel(s.slice(0, -2))) {
        s = s.slice(0, -2);
    } else if (/(s|x|z|ch|sh)es$/.test(s) && s.length > 4) {
        s = s.slice(0, -2);
    } else if (s.endsWith('s') && !s.endsWith('ss') && s.length > 3) {
        s = s.slice(0, -1);
    }
    // Repeated so agree/agreed/agrees (…ee, …e, …ee+s) land on one key.
    while (s.endsWith('e') && s.length > 3) s = s.slice(0, -1);
    if (/([b-df-hj-np-tv-z])\1$/.test(s) && s.length > 3) s = s.slice(0, -1);
    return s;
}

/** Optimal-string-alignment distance: Levenshtein plus adjacent swaps. */
export function levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [
        i,
        ...Array<number>(b.length).fill(0),
    ]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(
                d[i - 1][j] + 1,
                d[i][j - 1] + 1,
                d[i - 1][j - 1] + cost
            );
            if (
                i > 1 &&
                j > 1 &&
                a[i - 1] === b[j - 2] &&
                a[i - 2] === b[j - 1]
            ) {
                d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
            }
        }
    }
    return d[a.length][b.length];
}

/**
 * Is `b` plausibly a slip of the keyboard for `a`? Insertions, deletions and
 * swaps are. A lone substituted letter is not: that is how real, different
 * words differ (contract/contrast, affect/effect, accept/except), and
 * crediting them would silently pass a wrong answer.
 */
function isTypoOf(a: string, b: string, limit: number): boolean {
    const distance = levenshtein(a, b);
    if (distance === 0 || distance > limit) return false;
    if (a.length !== b.length) return true;
    let differing = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differing += 1;
    return differing !== distance;
}

type TokenMatch = 'exact' | 'inflected' | 'typo' | null;

function matchToken(expected: string, actual: string): TokenMatch {
    if (expected === actual) return 'exact';
    const a = stem(expected);
    const b = stem(actual);
    if (a === b) return 'inflected';
    // Mobile typing slips: one edit on words long enough to be unambiguous.
    if (expected.length >= 5 && actual.length >= 4) {
        const limit = expected.length >= 9 ? 2 : 1;
        if (a[0] === b[0] && isTypoOf(a, b, limit)) return 'typo';
    }
    return null;
}

const RANK: Record<Exclude<TokenMatch, null>, number> = {
    exact: 0,
    inflected: 1,
    typo: 2,
};

/** Find `phrase` (in order, small gaps allowed) inside `answer` tokens. */
function matchPhrase(
    phrase: string[],
    answer: string[]
): { quality: Exclude<TokenMatch, null>; text: string } | null {
    if (!phrase.length) return null;
    let best: { quality: Exclude<TokenMatch, null>; text: string } | null =
        null;
    for (let start = 0; start < answer.length; start++) {
        const first = matchToken(phrase[0], answer[start]);
        if (!first) continue;
        let worst: Exclude<TokenMatch, null> = first;
        let cursor = start;
        let ok = true;
        for (let p = 1; p < phrase.length && ok; p++) {
            let found = false;
            for (
                let next = cursor + 1;
                next < answer.length && next <= cursor + 1 + PHRASE_MAX_GAP;
                next++
            ) {
                const m = matchToken(phrase[p], answer[next]);
                if (m) {
                    if (RANK[m] > RANK[worst]) worst = m;
                    cursor = next;
                    found = true;
                    break;
                }
            }
            ok = found;
        }
        if (ok) {
            const text = answer.slice(start, cursor + 1).join(' ');
            if (!best || RANK[worst] < RANK[best.quality]) {
                best = { quality: worst, text };
            }
            if (worst === 'exact') break;
        }
    }
    return best;
}

export function matchTarget(
    answerTokens: string[],
    target: GradeTarget
): { match: TargetMatch; matchedForm?: string } {
    const candidates = [target.word, ...(target.forms ?? [])]
        .map((c) => tokenize(c))
        .filter((t) => t.length > 0);
    const wordTokens = tokenize(target.word);
    let best: { quality: Exclude<TokenMatch, null>; text: string } | null =
        null;
    let bestIsListedForm = false;
    for (const candidate of candidates) {
        const found = matchPhrase(candidate, answerTokens);
        if (!found) continue;
        const isListedForm = candidate.join(' ') !== wordTokens.join(' ');
        if (!best || RANK[found.quality] < RANK[best.quality]) {
            best = found;
            bestIsListedForm = isListedForm;
        }
    }
    if (!best) return { match: 'none' };
    // A listed form (went/gone for "go") that matched exactly is still an
    // inflection of the card word, not the card word verbatim.
    const match: TargetMatch =
        best.quality === 'exact' && bestIsListedForm
            ? 'inflected'
            : best.quality;
    return { match, matchedForm: best.text };
}

function contentTokens(tokens: string[]): string[] {
    const content = tokens.filter((t) => !STOPWORDS.has(t));
    return content.length ? content : tokens;
}

/** Dice coefficient over content words, tolerant to inflection and typos. */
function overlap(
    answer: string[],
    reference: string[]
): { score: number; missing: string[] } {
    const a = contentTokens(answer);
    const r = contentTokens(reference);
    if (!a.length || !r.length) return { score: 0, missing: [] };
    const pool = [...a];
    const missing: string[] = [];
    let hits = 0;
    for (const word of r) {
        const idx = pool.findIndex((candidate) => matchToken(word, candidate));
        if (idx >= 0) {
            hits += 1;
            pool.splice(idx, 1);
        } else {
            missing.push(word);
        }
    }
    return { score: (2 * hits) / (a.length + r.length), missing };
}

export function gradeAnswer(input: {
    answer: string;
    references: string[];
    target: GradeTarget;
}): GradeResult {
    const answerTokens = tokenize(input.answer);
    const references = input.references.filter((r) => r.trim().length > 0);
    const target = matchTarget(answerTokens, input.target);

    let bestScore = -1;
    let bestReference = references[0] ?? '';
    let bestMissing: string[] = [];
    for (const reference of references) {
        const { score, missing } = overlap(answerTokens, tokenize(reference));
        if (score > bestScore) {
            bestScore = score;
            bestReference = reference;
            bestMissing = missing;
        }
    }
    bestScore = Math.max(bestScore, 0);

    const targetStems = new Set(tokenize(input.target.word).map(stem));
    const missingWords = bestMissing
        .filter((w) => !targetStems.has(stem(w)))
        .slice(0, 6);

    const score = Math.round(bestScore * 100) / 100;
    let verdict: Verdict = 'incorrect';
    if (target.match !== 'none') {
        verdict =
            score >= CORRECT_THRESHOLD &&
            answerTokens.length >= MIN_ANSWER_TOKENS
                ? 'correct'
                : 'almost';
    }

    return {
        verdict,
        score,
        targetMatch: target.match,
        matchedForm: target.matchedForm,
        bestReference,
        answerTokenCount: answerTokens.length,
        missingWords,
    };
}

/**
 * Map a grade onto the two-state Leitner scheduler. The card measures
 * recall of the word, so producing it inside a real sentence without
 * revealing it counts as "remember" even if the rest of the sentence only
 * loosely matches. Revealing the word, omitting it, or typing a bare word
 * instead of a sentence does not.
 */
export function suggestReviewResult(
    grade: Pick<GradeResult, 'targetMatch' | 'answerTokenCount'>,
    revealedTarget: boolean
): 'remember' | 'forgot' {
    return grade.targetMatch !== 'none' &&
        !revealedTarget &&
        grade.answerTokenCount >= MIN_ANSWER_TOKENS
        ? 'remember'
        : 'forgot';
}
