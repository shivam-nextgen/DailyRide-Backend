import { jest } from '@jest/globals';
import { parseEnv } from '../../../src/config/env.js';
import { EvolutionSmsProvider } from '../../../src/services/sms/evolution-sms-provider.js';
import { createSmsProvider } from '../../../src/services/sms/index.js';
import { SmsProviderError, type OtpMessage } from '../../../src/services/sms/sms-provider.js';

const message = (overrides: Partial<OtpMessage> = {}): OtpMessage => ({
  mobile: '+919876543210',
  otp: '482913',
  purpose: 'login',
  ttlMinutes: 5,
  messageId: 'msg-12345678',
  ...overrides,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('EvolutionSmsProvider', () => {
  const options = {
    baseUrl: 'https://wa.example.com/',
    apiKey: 'secret-evolution-key',
    instance: 'daily ride test',
  };

  it('posts the OTP text to the Evolution API v2 sendText endpoint without leading plus', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        key: { id: 'BAE594145F4C59B4' },
      }),
    );

    const provider = new EvolutionSmsProvider({ ...options, fetchFn });
    const controller = new AbortController();
    const result = await provider.sendOtp(message(), { signal: controller.signal });

    expect(result).toEqual({ provider: 'evolution', providerMessageId: 'BAE594145F4C59B4' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://wa.example.com/message/sendText/daily%20ride%20test');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      apikey: 'secret-evolution-key',
    });
    expect(init?.signal).toBe(controller.signal);
    expect(typeof init?.body).toBe('string');
    const body = JSON.parse(init?.body as string) as { number: string; text: string };
    expect(body.number).toBe('919876543210');
    expect(body.text).toContain('482913');
    expect(body.text).toContain('5 minutes');
  });

  it('succeeds even when the response omits key.id', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(jsonResponse({ status: 'PENDING' }));
    const provider = new EvolutionSmsProvider({ ...options, fetchFn });
    expect(await provider.sendOtp(message())).toEqual({ provider: 'evolution' });
  });

  it('rejects malformed OTP messages before calling fetch', async () => {
    const fetchFn = jest.fn<typeof fetch>();
    const provider = new EvolutionSmsProvider({ ...options, fetchFn });
    await expect(provider.sendOtp(message({ otp: '12' }))).rejects.toMatchObject({
      code: 'INVALID_MESSAGE',
      retryable: false,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('maps abort errors to retryable TIMEOUT', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const fetchFn = jest.fn<typeof fetch>().mockRejectedValue(abortError);
    const provider = new EvolutionSmsProvider({ ...options, fetchFn });
    await expect(provider.sendOtp(message())).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true,
    });
  });

  it('maps network failures to retryable UNAVAILABLE without leaking details', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    const provider = new EvolutionSmsProvider({ ...options, fetchFn });
    const err = (await provider.sendOtp(message()).catch((e: unknown) => e)) as SmsProviderError;
    expect(err).toBeInstanceOf(SmsProviderError);
    expect(err.code).toBe('UNAVAILABLE');
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain('secret-evolution-key');
    expect(err.message).not.toContain('482913');
  });

  it.each([
    [429, {}, 'RATE_LIMITED', true],
    [502, {}, 'UNAVAILABLE', true],
    [
      400,
      { response: { message: [{ jid: '919876543210@s.whatsapp.net', exists: false }] } },
      'INVALID_RECIPIENT',
      false,
    ],
    [401, { error: 'Unauthorized' }, 'REJECTED', false],
    [403, { error: 'Forbidden' }, 'REJECTED', false],
    [400, { error: 'Bad request' }, 'REJECTED', false],
  ] as const)(
    'maps HTTP %i responses to %s (retryable=%s)',
    async (status, body, expectedCode, retryable) => {
      const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(jsonResponse(body, status));
      const provider = new EvolutionSmsProvider({ ...options, fetchFn });
      const err = (await provider.sendOtp(message()).catch((e: unknown) => e)) as SmsProviderError;
      expect(err).toBeInstanceOf(SmsProviderError);
      expect(err.code).toBe(expectedCode);
      expect(err.retryable).toBe(retryable);
      expect(err.message).not.toContain('secret-evolution-key');
      expect(err.message).not.toContain('482913');
    },
  );
});

describe('createSmsProvider with evolution', () => {
  it('builds the evolution provider behind the retry wrapper', async () => {
    const fetchFn = jest
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ key: { id: 'wa-msg-1' } }));
    const env = parseEnv({
      SMS_PROVIDER: 'evolution',
      EVOLUTION_API_URL: 'https://wa.example.com',
      EVOLUTION_API_KEY: 'test-key',
      EVOLUTION_INSTANCE: 'dailyride',
    });
    const provider = createSmsProvider(env, { fetchFn });
    expect(provider.name).toBe('evolution');
    expect(await provider.sendOtp(message())).toEqual({
      provider: 'evolution',
      providerMessageId: 'wa-msg-1',
      attempts: 1,
    });
  });
});
