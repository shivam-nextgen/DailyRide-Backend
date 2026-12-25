import type { ErrorCode, ErrorDetail } from '@/errors/app-error.js';

/** Standard API success envelope returned by every endpoint. */
export interface SuccessBody<T> {
  success: true;
  message: string;
  data: T;
}

/** Standard API error envelope returned by the global error handler. */
export interface ErrorBody {
  success: false;
  message: string;
  code: ErrorCode;
  errors: readonly ErrorDetail[];
}

/** Wraps a response payload in the standard `{ success: true, message, data }` envelope. */
export function successBody<T>(data: T, message = 'OK'): SuccessBody<T> {
  return { success: true, message, data };
}

/** Builds the standard `{ success: false, message, code, errors }` error envelope. */
export function errorBody(
  code: ErrorCode,
  message: string,
  errors: readonly ErrorDetail[] = [],
): ErrorBody {
  return { success: false, message, code, errors };
}
