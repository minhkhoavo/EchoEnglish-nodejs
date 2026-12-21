import { Request, Response } from 'express';
import ApiResponse from '~/dto/response/apiResponse.js';
import { ErrorMessage } from '~/enum/errorMessage.js';
import { SuccessMessage } from '~/enum/successMessage.js';
import { ApiError } from '~/middleware/apiError.js';
import practiceSentenceService from '~/services/practiceSentenceService.js';

class PracticeSentenceController {
    private requireUser(req: Request): string {
        const userId = req.user?.id;
        if (!userId) throw new ApiError(ErrorMessage.UNAUTHORIZED);
        return userId;
    }

    /** POST /flashcards/practice/sentences  { flashcardIds: string[] } */
    public getSentences = async (req: Request, res: Response) => {
        const userId = this.requireUser(req);
        const result = await practiceSentenceService.getPracticeSentences(
            userId,
            req.body?.flashcardIds
        );
        return res
            .status(200)
            .json(new ApiResponse(SuccessMessage.GET_SUCCESS, result));
    };

    /** POST /flashcards/practice/check  { itemId, answer, revealedTarget? } */
    public check = async (req: Request, res: Response) => {
        const userId = this.requireUser(req);
        const result = await practiceSentenceService.checkAnswer(
            userId,
            req.body?.itemId,
            req.body?.answer,
            req.body?.revealedTarget
        );
        return res
            .status(200)
            .json(new ApiResponse(SuccessMessage.GET_SUCCESS, result));
    };

    /** POST /flashcards/practice/feedback  { itemId, answer } */
    public feedback = async (req: Request, res: Response) => {
        const userId = this.requireUser(req);
        const result = await practiceSentenceService.getFeedback(
            userId,
            req.body?.itemId,
            req.body?.answer
        );
        return res
            .status(200)
            .json(new ApiResponse(SuccessMessage.GET_SUCCESS, result));
    };
}

export default new PracticeSentenceController();
