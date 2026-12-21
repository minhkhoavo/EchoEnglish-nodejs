import {
    findLibraryExample,
    resetLibraryExamples,
} from '~/services/practice/libraryExamples.js';

describe('libraryExamples', () => {
    beforeEach(() => resetLibraryExamples());

    it('finds the shipped example pair for a library word', () => {
        const example = findLibraryExample('Food');
        expect(example).not.toBeNull();
        expect(example?.en).toMatch(/food/i);
        expect(example?.vi.length).toBeGreaterThan(0);
    });

    it('returns null for an unknown word', () => {
        expect(findLibraryExample('zzzxqw')).toBeNull();
    });
});
