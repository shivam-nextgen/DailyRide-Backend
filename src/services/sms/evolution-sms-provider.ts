import {
  parseOtpMessage,
  SmsProviderError,
  type OtpMessage,
  type SendOtpOptions,
  type SendResult,
  type SmsProvider,
} from './sms-provider.js';

export interface EvolutionSmsOptions {
  /** Base URL of the Evolution API server, for example https://wa.example.com (no trailing slash needed). */
  baseUrl: string;
  /** Value sent in the `apikey` header. Never included in error messages or logs. */
  apiKey: string;
  /** Evolution API instance name linked to the testing WhatsApp number. */
  instance: string;
  /** Replaces global fetch. For tests. */
  fetchFn?: typeof fetch;
}

function buildOtpText(message: OtpMessage): string {
  return `Your Daily Ride verification code is *${message.otp}*. It expires in ${String(message.ttlMinutes)} minutes. Do not share this code with anyone.`;
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || error.name === 'TimeoutError';
}

function responseIndicatesMissingWhatsApp(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  const response = record['response'] as Record<string, unknown> | undefined;
  const candidates = [record['message'], response?.['message']];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    if (
      candidate.some(
        (item) =>
          typeof item === 'object' &&
          item !== null &&
          (item as Record<string, unknown>)['exists'] === false,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Testing-only WhatsApp OTP adapter backed by a self-hosted Evolution API v2 server.
 *
 * Evolution API is an unofficial WhatsApp Web wrapper, so `env.ts` refuses it when `NODE_ENV=production`.
 * Uses Node's built-in `fetch` and never logs or leaks the API key, OTP, or full mobile number.
 */
export class EvolutionSmsProvider implements SmsProvider {
  readonly name = 'evolution';
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: EvolutionSmsOptions) {
    const normalizedBase = options.baseUrl.replace(/\/+$/, '');
    this.endpoint = `${normalizedBase}/message/sendText/${encodeURIComponent(options.instance)}`;
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async sendOtp(message: OtpMessage, options: SendOtpOptions = {}): Promise<SendResult> {
    const valid = parseOtpMessage(message);
    // Evolution API expects digits only (country code + number, without the leading "+").
    const number = valid.mobile.replace(/^\+/, '');

    let response: Response;
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: this.apiKey,
        },
        body: JSON.stringify({
          number,
          text: buildOtpText(valid),
        }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw new SmsProviderError('TIMEOUT', 'Evolution API request timed out', { cause: error });
      }
      throw new SmsProviderError('UNAVAILABLE', 'Could not reach Evolution API', { cause: error });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }

    if (!response.ok) {
      if (response.status === 429) {
        throw new SmsProviderError('RATE_LIMITED', 'Evolution API rate limit exceeded');
      }
      if (response.status >= 500) {
        throw new SmsProviderError(
          'UNAVAILABLE',
          `Evolution API failed with status ${String(response.status)}`,
        );
      }
      if (
        (response.status === 400 || response.status === 404) &&
        responseIndicatesMissingWhatsApp(body)
      ) {
        throw new SmsProviderError(
          'INVALID_RECIPIENT',
          'This number is not registered on WhatsApp',
        );
      }
      throw new SmsProviderError(
        'REJECTED',
        `Evolution API rejected the request with status ${String(response.status)}`,
      );
    }

    const key =
      typeof body === 'object' && body !== null
        ? ((body as Record<string, unknown>)['key'] as Record<string, unknown> | undefined)
        : undefined;
    const providerMessageId = typeof key?.['id'] === 'string' ? key['id'] : undefined;

    return {
      provider: this.name,
      ...(providerMessageId ? { providerMessageId } : {}),
    };
  }
}
