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

/** Every check is an LLM call (it is the grader): cap it per user. */
export const practiceCheckLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 80,
    keyGenerator: perUser,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        message:
            'Too many answers checked, please try again in a few minutes.',
    },
});
