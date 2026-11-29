import { prisma } from '../../../config/database.js';

export interface CreateReviewInput {
  rating: number;
  comment?: string | null;
  category?: string;
  platform?: string | null;
  appVersion?: string | null;
}

export interface ReviewItemDto {
  id: string;
  rating: number;
  comment: string | null;
  category: string;
  platform: string | null;
  appVersion: string | null;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  createdAt: string;
}

export interface ReviewSummaryDto {
  totalReviews: number;
  averageRating: number;
  positiveCount: number;
  negativeCount: number;
  breakdown: Record<'1' | '2' | '3' | '4' | '5', number>;
}

export interface AdminReviewsResponseDto {
  summary: ReviewSummaryDto;
  reviews: ReviewItemDto[];
}

export interface ListAdminReviewsFilter {
  q?: string;
  rating?: 'ALL' | '1' | '2' | '3' | '4' | '5';
  limit?: number;
}

type ReviewRowWithUser = {
  id: string;
  rating: number;
  comment: string | null;
  category: string;
  platform: string | null;
  appVersion: string | null;
  userId: string | null;
  createdAt: Date;
  user?: { name: string; email: string } | null;
};

function toDto(row: ReviewRowWithUser): ReviewItemDto {
  return {
    id: row.id,
    rating: row.rating,
    comment: row.comment,
    category: row.category,
    platform: row.platform,
    appVersion: row.appVersion,
    userId: row.userId,
    userName: row.user?.name ?? null,
    userEmail: row.user?.email ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export class ReviewsService {
  constructor(private readonly db: typeof prisma = prisma) {}

  async submitReview(userId: string | null, input: CreateReviewInput): Promise<ReviewItemDto> {
    let validUserId: string | null = null;
    if (userId) {
      const user = await this.db.user.findFirst({
        where: { id: userId, lifecycleStatus: 'ACTIVE' },
        select: { id: true },
      });
      validUserId = user?.id ?? null;
    }

    const trimmedComment = input.comment?.trim();
    const created = await this.db.appReview.create({
      data: {
        userId: validUserId,
        rating: input.rating,
        comment: trimmedComment && trimmedComment.length > 0 ? trimmedComment : null,
        category: input.category || 'GENERAL',
        platform: input.platform?.trim() || null,
        appVersion: input.appVersion?.trim() || null,
      },
      include: {
        user: { select: { name: true, email: true } },
      },
    });

    return toDto(created);
  }

  async getLatestUserReview(userId: string): Promise<ReviewItemDto | null> {
    const row = await this.db.appReview.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { name: true, email: true } } },
    });
    return row ? toDto(row) : null;
  }

  async listAdminReviews(filter: ListAdminReviewsFilter = {}): Promise<AdminReviewsResponseDto> {
    const allRows = await this.db.appReview.findMany({
      orderBy: { createdAt: 'desc' },
      take: 500,
      include: {
        user: { select: { name: true, email: true } },
      },
    });

    const breakdown: Record<'1' | '2' | '3' | '4' | '5', number> = {
      '1': 0,
      '2': 0,
      '3': 0,
      '4': 0,
      '5': 0,
    };
    let ratingSum = 0;
    let positiveCount = 0;
    let negativeCount = 0;

    for (const row of allRows) {
      ratingSum += row.rating;
      if (row.rating >= 4) positiveCount += 1;
      if (row.rating <= 2) negativeCount += 1;
      const bucket = String(row.rating) as '1' | '2' | '3' | '4' | '5';
      if (bucket in breakdown) {
        breakdown[bucket] += 1;
      }
    }

    const totalReviews = allRows.length;
    const averageRating =
      totalReviews > 0 ? Number((ratingSum / totalReviews).toFixed(2)) : 0;

    const queryText = filter.q?.trim().toLowerCase() ?? '';
    const targetRating =
      filter.rating && filter.rating !== 'ALL' ? Number(filter.rating) : null;

    let filtered = allRows.map(toDto).filter((item) => {
      if (targetRating !== null && item.rating !== targetRating) {
        return false;
      }
      if (queryText) {
        const haystack = [
          item.comment ?? '',
          item.category,
          item.platform ?? '',
          item.userName ?? '',
          item.userEmail ?? '',
          item.userId ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(queryText)) return false;
      }
      return true;
    });

    if (filter.limit && filtered.length > filter.limit) {
      filtered = filtered.slice(0, filter.limit);
    }

    return {
      summary: {
        totalReviews,
        averageRating,
        positiveCount,
        negativeCount,
        breakdown,
      },
      reviews: filtered,
    };
  }
}
