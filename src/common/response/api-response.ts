import { Response } from 'express';

export interface ApiResponseData<T = unknown> {
  success: boolean;
  message: string;
  data?: T;
  error?: {
    code: string;
    details?: unknown;
  };
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

export function serializeBigInt(value: bigint): number | string {
  return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT
    ? Number(value)
    : value.toString();
}

export function jsonBigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? serializeBigInt(value) : value;
}

export function sanitizeJsonBigInts<T>(value: T): T {
  if (typeof value === 'bigint') {
    return serializeBigInt(value) as unknown as T;
  }
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonBigInts(item)) as unknown as T;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    result[key] = sanitizeJsonBigInts(entry);
  }
  return result as T;
}

export class ApiResponse {
  static success<T>(res: Response, message: string, data?: T, statusCode = 200): Response {
    const payload: ApiResponseData<T> = {
      success: true,
      message,
      data: data === undefined ? undefined : sanitizeJsonBigInts(data),
    };
    return res.status(statusCode).json(payload);
  }

  static created<T>(res: Response, message: string, data?: T): Response {
    return this.success(res, message, data, 201);
  }

  static error(
    res: Response,
    message: string,
    code = 'INTERNAL_SERVER_ERROR',
    statusCode = 500,
    details?: unknown
  ): Response {
    const payload: ApiResponseData = {
      success: false,
      message,
      error: {
        code,
        ...(details ? { details: sanitizeJsonBigInts(details) } : {}),
      },
    };
    return res.status(statusCode).json(payload);
  }
}
