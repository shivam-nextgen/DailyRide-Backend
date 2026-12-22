import type { Logger } from 'pino';

export interface ErrorReportContext {
  requestId?: string | undefined;
  area?: string | undefined;
  tags?: Readonly<Record<string, string>> | undefined;
}

export interface ErrorReporter {
  readonly enabled: boolean;
  captureException(err: unknown, context?: ErrorReportContext): void;
  captureMessage(
    message: string,
    level: 'warning' | 'error' | 'fatal',
    context?: ErrorReportContext,
  ): void;
}

const SENSITIVE_TAG_KEY =
  /(?:password|token|secret|otp|mobile|phone|email|signature|bank|upi|auth)/i;

function sanitizeTags(
  tags: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!tags) return undefined;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) {
    clean[k] = SENSITIVE_TAG_KEY.test(k) ? '[REDACTED]' : v.slice(0, 128);
  }
  return clean;
}

export function createNoopErrorReporter(): ErrorReporter {
  return {
    enabled: false,
    captureException: () => undefined,
    captureMessage: () => undefined,
  };
}

/**
 * Vendor-neutral Sentry error-reporting seam.
 * Scrubs sensitive tag keys before forwarding so tokens/PII never leave the server.
 * When `SENTRY_DSN` is set in production, pass a real Sentry SDK sink via `transport` without
 * modifying any application caller.
 */
export function createErrorReporter(options: {
  dsn?: string | undefined;
  environment: string;
  logger: Logger;
  transport?: (event: {
    level: 'warning' | 'error' | 'fatal';
    message: string;
    environment: string;
    requestId?: string | undefined;
    area?: string | undefined;
    tags?: Record<string, string> | undefined;
  }) => void;
}): ErrorReporter {
  if (!options.dsn?.trim()) {
    return createNoopErrorReporter();
  }

  const emit = (
    level: 'warning' | 'error' | 'fatal',
    message: string,
    context?: ErrorReportContext,
  ) => {
    const tags = sanitizeTags(context?.tags);
    const event = {
      level,
      message: message.slice(0, 500),
      environment: options.environment,
      ...(context?.requestId ? { requestId: context.requestId } : {}),
      ...(context?.area ? { area: context.area } : {}),
      ...(tags ? { tags } : {}),
    };

    if (options.transport) {
      options.transport(event);
      return;
    }

    options.logger.error({ sentry: event }, 'Error event captured');
  };

  return {
    enabled: true,
    captureException(err, context) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : 'Non-error exception';
      emit('error', msg, context);
    },
    captureMessage(message, level, context) {
      emit(level, message, context);
    },
  };
}
