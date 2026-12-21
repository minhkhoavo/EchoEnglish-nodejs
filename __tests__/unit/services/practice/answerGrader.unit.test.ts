import {
    gradeAnswer,
    matchTarget,
    stem,
    suggestReviewResult,
    tokenize,
} from '~/services/practice/answerGrader.js';

describe('answerGrader', () => {
    describe('tokenize', () => {
        it('lowercases, strips punctuation and expands contractions', () => {
            expect(tokenize("We couldn't sign the contract, sadly!")).toEqual([
                'we',
                'could',
                'not',
                'sign',
                'the',
                'contract',
                'sadly',
            ]);
        });

        it('normalises curly quotes and drops possessive s', () => {
            expect(tokenize('The company’s “new” policy')).toEqual([
                'the',
                'company',
                'new',
                'policy',
            ]);
        });
    });

    describe('stem', () => {
        it.each([
            ['make', 'making', 'makes'],
            ['stop', 'stopped', 'stopping'],
            ['study', 'studies', 'studied'],
            ['agree', 'agreed', 'agrees'],
            ['address', 'addresses', 'address'],
        ])('maps inflections of %s to one key', (a, b, c) => {
            expect(stem(a)).toBe(stem(b));
            expect(stem(a)).toBe(stem(c));
        });

        it('does not strip suffixes down to a vowel-less stub', () => {
            expect(stem('string')).toBe('string');
        });

        it('keeps unrelated words apart', () => {
            expect(stem('contract')).not.toBe(stem('contrast'));
        });
    });

    describe('matchTarget', () => {
        const tokens = (s: string) => tokenize(s);

        it('detects the verbatim word', () => {
            expect(
                matchTarget(tokens('They signed the contract'), {
                    word: 'contract',
                })
            ).toEqual({ match: 'exact', matchedForm: 'contract' });
        });

        it('detects an inflection', () => {
            expect(
                matchTarget(tokens('Contracts are expensive'), {
                    word: 'contract',
                }).match
            ).toBe('inflected');
        });

        it('uses listed irregular forms', () => {
            expect(
                matchTarget(tokens('She went home early'), {
                    word: 'go',
                    forms: ['went', 'gone'],
                }).match
            ).toBe('inflected');
        });

        it('tolerates a single-letter typo on long words', () => {
            expect(
                matchTarget(tokens('The contrcat is ready'), {
                    word: 'contract',
                }).match
            ).toBe('typo');
        });

        it('does not treat a different word as a typo', () => {
            expect(
                matchTarget(tokens('The contrast is ready'), {
                    word: 'contract',
                }).match
            ).toBe('none');
        });

        it('matches phrases in order with a small gap', () => {
            expect(
                matchTarget(tokens('I am really looking forward to it'), {
                    word: 'look forward to',
                }).match
            ).toBe('inflected');
            expect(
                matchTarget(tokens('Forward looking to the plan'), {
                    word: 'look forward to',
                }).match
            ).toBe('none');
        });

        it('rejects when the phrase is only partly present', () => {
            expect(
                matchTarget(tokens('I look at it'), {
                    word: 'look forward to',
                }).match
            ).toBe('none');
        });
    });

    describe('gradeAnswer', () => {
        const base = {
            references: [
                'The company signed the contract yesterday.',
                'Our firm signed a contract yesterday.',
            ],
            target: { word: 'contract' },
        };

        it('is correct for a close translation containing the target', () => {
            const r = gradeAnswer({
                ...base,
                answer: 'The company signed a contract yesterday',
            });
            expect(r.verdict).toBe('correct');
            expect(r.targetMatch).toBe('exact');
            expect(r.score).toBeGreaterThanOrEqual(0.5);
        });

        it('accepts a valid synonym elsewhere in the sentence', () => {
            const r = gradeAnswer({
                ...base,
                answer: 'The firm signed the contract yesterday',
            });
            expect(r.verdict).toBe('correct');
        });

        it('is "almost" when the target is used but the rest is off', () => {
            const r = gradeAnswer({
                ...base,
                answer: 'I love every contract',
            });
            expect(r.verdict).toBe('almost');
            expect(r.missingWords.length).toBeGreaterThan(0);
        });

        it('is incorrect when the target word is missing', () => {
            const r = gradeAnswer({
                ...base,
                answer: 'The company signed the agreement yesterday',
            });
            expect(r.verdict).toBe('incorrect');
            expect(r.targetMatch).toBe('none');
        });

        it('never marks a bare word as correct', () => {
            const r = gradeAnswer({ ...base, answer: 'contract' });
            expect(r.verdict).toBe('almost');
        });

        it('does not list the target word among missing words', () => {
            const r = gradeAnswer({ ...base, answer: 'We signed it' });
            expect(r.missingWords).not.toContain('contract');
        });

        it('copes with no references', () => {
            const r = gradeAnswer({
                answer: 'a contract is here',
                references: [],
                target: { word: 'contract' },
            });
            expect(r.targetMatch).toBe('exact');
            expect(r.score).toBe(0);
            expect(r.verdict).toBe('almost');
        });

        it('handles empty input', () => {
            const r = gradeAnswer({ ...base, answer: '   ' });
            expect(r.verdict).toBe('incorrect');
            expect(r.answerTokenCount).toBe(0);
        });
    });

    describe('suggestReviewResult', () => {
        const ok = { targetMatch: 'exact', answerTokenCount: 6 } as const;

        it('remembers when the word was produced in a sentence unaided', () => {
            expect(suggestReviewResult(ok, false)).toBe('remember');
        });

        it('forgets when the target was revealed', () => {
            expect(suggestReviewResult(ok, true)).toBe('forgot');
        });

        it('forgets when the target is absent', () => {
            expect(
                suggestReviewResult(
                    { targetMatch: 'none', answerTokenCount: 6 },
                    false
                )
            ).toBe('forgot');
        });

        it('forgets for a bare word instead of a sentence', () => {
            expect(
                suggestReviewResult(
                    { targetMatch: 'exact', answerTokenCount: 1 },
                    false
                )
            ).toBe('forgot');
        });
    });
});
