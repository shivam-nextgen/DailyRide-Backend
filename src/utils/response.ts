import type { ErrorCode, ErrorDetail } from '../errors/app-error.js';

export interface SuccessBody<T> {
  success: true;
  message: string;
  data: T;
}

export interface ErrorBody {
  success: false;
  message: string;
  code: ErrorCode;
  errors: readonly ErrorDetail[];
}

export function successBody<T>(data: T, message = 'OK'): SuccessBody<T> {
  return { success: true, message, data };
}

export function errorBody(
  code: ErrorCode,
  message: string,
  errors: readonly ErrorDetail[] = [],
): ErrorBody {
  return { success: false, message, code, errors };
}
