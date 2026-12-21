import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

export const oneRequestPerSecond = rateLimit({
    windowMs: 100,
    limit: 1,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        message: 'Too many requests, please slow down and try again.',
    },
});

const perUser = (req: { user?: { id?: string }; ip?: string }) =>
    req.user?.id ?? ipKeyGenerator(req.ip ?? '');

/** Sentence generation spends LLM quota: cap it per user. */
export const practiceGenerationLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 30,
    keyGenerator: perUser,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        message:
            'Too many practice requests, please try again in a few minutes.',
    },
});

/** Optional AI feedback is the most expensive call: tighter cap. */
export const practiceFeedbackLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 20,
    keyGenerator: perUser,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        message:
            'Too many feedback requests, please try again in a few minutes.',
    },
});
