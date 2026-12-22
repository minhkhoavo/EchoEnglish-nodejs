import { Router } from 'express';
import FlashcardController from '~/controllers/flashcardController.js';
import CategoryFlashcardController from '../controllers/categoryFlashcardController.js';
import PracticeSentenceController from '~/controllers/practiceSentenceController.js';
import {
    practiceCheckLimiter,
    practiceGenerationLimiter,
} from '~/middleware/rateLimiter.js';

const router = Router();

router.get('', FlashcardController.getAllFlashcard);
router.get('/category/:cateId', FlashcardController.getFlashcardByCategory);
router.post('/by-source', FlashcardController.getFlashcardBySource);
router.post('/', FlashcardController.createFlashcard);
router.post('/bulk', FlashcardController.bulkCreateFlashcards);
router.put('/bulk', FlashcardController.bulkUpdateFlashcards);
router.delete('/bulk', FlashcardController.bulkDeleteFlashcards);
// PRACTICE (translate a Vietnamese sentence using the word being learned)
router.post(
    '/practice/sentences',
    practiceGenerationLimiter,
    PracticeSentenceController.getSentences
);
router.post(
    '/practice/discover',
    practiceGenerationLimiter,
    PracticeSentenceController.discover
);
router.post(
    '/practice/check',
    practiceCheckLimiter,
    PracticeSentenceController.check
);
router.post('/:id/review', FlashcardController.reviewFlashcard);
router.put('/:id', FlashcardController.updateFlashcard);
router.delete('/:id', FlashcardController.deleteFlashcard);

// CATEGORY ENDPOINTS
router.get('/categories', CategoryFlashcardController.getCategories);
router.get('/categories/:id', CategoryFlashcardController.getCategoryById);
router.post('/categories', CategoryFlashcardController.createCategory);
router.put('/categories/:id', CategoryFlashcardController.updateCategory);
router.delete('/categories/:id', CategoryFlashcardController.deleteCategory);

export default router;
