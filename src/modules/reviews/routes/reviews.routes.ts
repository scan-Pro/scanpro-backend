import { Router } from 'express';
import { authenticate, optionalAuthenticate, requireValidSession } from '../../../middlewares/auth.middleware.js';
import { validate } from '../../../middlewares/validation.middleware.js';
import { ReviewsController } from '../controller/reviews.controller.js';
import { createReviewSchema } from '../validation/reviews.validation.js';

const router = Router();
const reviewsController = new ReviewsController();

router.post('/', optionalAuthenticate, validate(createReviewSchema), reviewsController.submitReview);
router.get('/me', authenticate, requireValidSession, reviewsController.getMyReview);

export const reviewsRoutes = router;
