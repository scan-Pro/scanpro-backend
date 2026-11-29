import type { NextFunction, Request, Response } from 'express';
import { ApiResponse } from '../../../common/response/api-response.js';
import type { AuthenticatedRequest } from '../../../common/types/index.js';
import { ReviewsService, type CreateReviewInput } from '../service/reviews.service.js';

export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService = new ReviewsService()) {}

  submitReview = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const review = await this.reviewsService.submitReview(
        req.user?.userId ?? null,
        req.body as CreateReviewInput,
      );
      ApiResponse.success(res, 'Thank you for your review!', review, 201);
    } catch (error) {
      next(error);
    }
  };

  getMyReview = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const review = await this.reviewsService.getLatestUserReview(req.user!.userId);
      ApiResponse.success(res, 'Latest review fetched successfully', review);
    } catch (error) {
      next(error);
    }
  };

  listAdminReviews = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const q = req.query.q as string | undefined;
      const rating = req.query.rating as 'ALL' | '1' | '2' | '3' | '4' | '5' | undefined;
      const rawLimit = req.query.limit;
      const limit = typeof rawLimit === 'number' ? rawLimit : undefined;
      const data = await this.reviewsService.listAdminReviews({ q, rating, limit });
      ApiResponse.success(res, 'App reviews fetched successfully', data);
    } catch (error) {
      next(error);
    }
  };
}
