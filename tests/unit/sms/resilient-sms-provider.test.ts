import { Writable } from 'node:stream';
import { jest } from '@jest/globals';
import { createLogger } from '../../../src/config/logger.js';
import { AppError } from '../../../src/errors/app-error.js';
import {
  assertValidPolicy,
  backoffDelay,
  DEFAULT_SMS_POLICY,
  withResilience,
  type RetryPolicy,
} from '../../../src/services/sms/resilient-sms-provider.js';
import {
  SmsProviderError,
  type OtpMessage,
  type SendOtpOptions,
  type SendResult,
  type SmsProvider,
} from '../../../src/services/sms/sms-provider.js';

const OTP = '482913';
const MOBILE = '+919876543210';
const message = (): OtpMessage => ({ mobile: MOBILE, otp: OTP, purpose: 'login', ttlMinutes: 5 });

const fast: RetryPolicy = {
  timeoutMs: 40,
  maxAttempts: 3,
  baseDelayMs: 10,
  maxDelayMs: 40,
  totalTimeoutMs: 5_000,
};

/** One scripted step per call: a result to return, an error to throw, or a function for anything fancier. */
type Step =
  SendResult | Error | ((message: OtpMessage, options: SendOtpOptions) => Promise<SendResult>);
function scripted(...steps: Step[]) {
  const calls: { message: OtpMessage; signal: AbortSignal | undefined }[] = [];
  const provider: SmsProvider = {
    name: 'scripted',
    sendOtp(msg, options = {}) {
      calls.push({ message: msg, signal: options.signal });
      const step = steps[Math.min(calls.length - 1, steps.length - 1)];
      if (step instanceof Error) return Promise.reject(step);
      if (typeof step === 'function') return step(msg, options);
      return Promise.resolve(step ?? { provider: 'scripted' });
    },
  };
  return { provider, calls };
}

const transient = () => new SmsProviderError('UNAVAILABLE', 'gateway returned 503');
const ok: SendResult = { provider: 'scripted', providerMessageId: 'abc' };
const hangs = () => new Promise<SendResult>(() => undefined);

function memoryLogger() {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { logger: createLogger({ level: 'info', destination }), output: () => chunks.join('') };
}

describe('on success', () => {
  it('returns the provider result with the number of attempts', async () => {
    const { provider, calls } = scripted(ok);
    const result = await withResilience(provider, fast).sendOtp(message());
    expect(result).toEqual({ provider: 'scripted', providerMessageId: 'abc', attempts: 1 });
    expect(calls).toHaveLength(1);
  });

  it('keeps the provider name', () => {
    expect(withResilience(scripted(ok).provider, fast).name).toBe('scripted');
  });

  it('creates a message id when the caller gave none, and keeps one that was given', async () => {
    const { provider, calls } = scripted(ok, ok);
    const wrapped = withResilience(provider, fast);
    await wrapped.sendOtp(message());
    await wrapped.sendOtp({ ...message(), messageId: 'caller-id-123' });
    expect(calls[0]?.message.messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1]?.message.messageId).toBe('caller-id-123');
  });
});

describe('retries', () => {
  it('retries a transient failure and succeeds, using the same message id each time', async () => {
    const { provider, calls } = scripted(transient(), transient(), ok);
    const delays: number[] = [];
    const result = await withResilience(provider, fast, {
      sleep: (ms) => Promise.resolve(void delays.push(ms)),
      random: () => 0,
    }).sendOtp(message());

    expect(result.attempts).toBe(3);
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.message.messageId)).size).toBe(1);
    expect(delays).toEqual([10, 20]); // exponential backoff
  });

  it.each([
    ['UNAVAILABLE', true],
    ['RATE_LIMITED', true],
    ['REJECTED', false],
    ['INVALID_RECIPIENT', false],
    ['INVALID_MESSAGE', false],
    ['UNEXPECTED', false],
  ] as const)('a %s error is retried: %s', async (code, retried) => {
    const { provider, calls } = scripted(new SmsProviderError(code, 'x'), ok);
    const outcome = await withResilience(provider, fast, { sleep: () => Promise.resolve() })
      .sendOtp(message())
      .then(
        () => 'sent',
        () => 'failed',
      );
    expect(calls).toHaveLength(retried ? 2 : 1);
    expect(outcome).toBe(retried ? 'sent' : 'failed');
  });

  it('does not retry an unexpected error from an adapter (it is a bug, not a gateway hiccup)', async () => {
    const { provider, calls } = scripted(new TypeError('cannot read properties of undefined'));
    await expect(
      withResilience(provider, fast, { sleep: () => Promise.resolve() }).sendOtp(message()),
    ).rejects.toBeInstanceOf(AppError);
    expect(calls).toHaveLength(1);
  });

  it('gives up after the maximum number of attempts', async () => {
    const { provider, calls } = scripted(transient());
    const error = await withResilience(provider, fast, { sleep: () => Promise.resolve() })
      .sendOtp(message())
      .catch((e: unknown) => e);
    expect(calls).toHaveLength(3);
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', statusCode: 503 });
  });

  it('with a single attempt it never retries or sleeps', async () => {
    const sleep = jest.fn(() => Promise.resolve());
    const { provider, calls } = scripted(transient());
    await expect(
      withResilience(provider, { ...fast, maxAttempts: 1 }, { sleep }).sendOtp(message()),
    ).rejects.toBeDefined();
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('adapters that throw instead of rejecting', () => {
  const throwing = (error: Error): SmsProvider => ({
    name: 'throws',
    sendOtp() {
      throw error;
    },
  });

  it('treats a synchronous SmsProviderError like a rejection, and retries it when retryable', async () => {
    let calls = 0;
    const provider: SmsProvider = {
      name: 'throws-then-works',
      sendOtp() {
        calls += 1;
        if (calls === 1) throw new SmsProviderError('UNAVAILABLE', 'sync failure');
        return Promise.resolve({ provider: 'throws-then-works' });
      },
    };
    const result = await withResilience(provider, fast, { sleep: () => Promise.resolve() }).sendOtp(
      message(),
    );
    expect(result.attempts).toBe(2);
  });

  it('treats any other synchronous throw as an unexpected, non-retried failure', async () => {
    const error = await withResilience(throwing(new TypeError('boom')), fast, {
      sleep: () => Promise.resolve(),
    })
      .sendOtp(message())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect((error as AppError).cause).toMatchObject({ code: 'UNEXPECTED', retryable: false });
  });
});

describe('backoff', () => {
  const policy: RetryPolicy = { ...DEFAULT_SMS_POLICY, baseDelayMs: 200, maxDelayMs: 2000 };

  it('doubles each time and stops at the maximum', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, policy, () => 0))).toEqual([
      200, 400, 800, 1600, 2000, 2000,
    ]);
  });

  it('adds up to 20% jitter', () => {
    expect(backoffDelay(1, policy, () => 0.5)).toBe(220);
    expect(backoffDelay(1, policy, () => 0.999)).toBe(240);
    expect(backoffDelay(5, policy, () => 1)).toBe(2400);
  });

  it('is the default policy that production uses: 3 attempts, 5 s each, 12 s in total', () => {
    expect(DEFAULT_SMS_POLICY).toEqual({
      timeoutMs: 5000,
      maxAttempts: 3,
      baseDelayMs: 200,
      maxDelayMs: 2000,
      totalTimeoutMs: 12000,
    });
  });
});

describe('timeouts', () => {
  it('times out a provider that never answers, retries, then reports the failure', async () => {
    const { provider, calls } = scripted(hangs);
    const started = Date.now();
    const error = await withResilience(provider, fast, { sleep: () => Promise.resolve() })
      .sendOtp(message())
      .catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(calls).toHaveLength(3);
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect((error as AppError).cause).toMatchObject({ code: 'TIMEOUT' });
  });

  it('recovers when a slow attempt is followed by a fast one', async () => {
    const { provider } = scripted(hangs, ok);
    const result = await withResilience(provider, fast, { sleep: () => Promise.resolve() }).sendOtp(
      message(),
    );
    expect(result.attempts).toBe(2);
  });

  it('aborts the attempt that timed out, so the adapter can stop its HTTP call', async () => {
    const { provider, calls } = scripted(hangs, ok);
    await withResilience(provider, fast, { sleep: () => Promise.resolve() }).sendOtp(message());
    expect(calls[0]?.signal?.aborted).toBe(true);
    expect(calls[1]?.signal?.aborted).toBe(false);
  });

  it('does not leave an unhandled rejection when the provider fails after its attempt timed out', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const late = (): Promise<SendResult> =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new SmsProviderError('UNAVAILABLE', 'late failure')), 80);
        });
      const { provider } = scripted(late);
      await withResilience(provider, { ...fast, maxAttempts: 1 })
        .sendOtp(message())
        .catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('stops retrying when the total time budget would be exceeded', async () => {
    let clock = 0;
    const policy: RetryPolicy = {
      timeoutMs: 500,
      maxAttempts: 10,
      baseDelayMs: 1000,
      maxDelayMs: 2000,
      totalTimeoutMs: 2500,
    };
    const { provider, calls } = scripted(transient());
    await expect(
      withResilience(provider, policy, {
        now: () => clock,
        random: () => 0,
        sleep: (ms) => {
          clock += ms;
          return Promise.resolve();
        },
      }).sendOtp(message()),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    // attempt 1 at t=0, wait 1000, attempt 2 at t=1000, the next wait (2000) would pass 2500, so it stops
    expect(calls).toHaveLength(2);
    expect(clock).toBe(1000);
  });

  it('never gives one attempt more time than is left in the budget', async () => {
    const clock = 0;
    const policy: RetryPolicy = {
      timeoutMs: 5000,
      maxAttempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
      totalTimeoutMs: 50,
    };
    const { provider } = scripted(hangs);
    const started = Date.now();
    await expect(
      withResilience(provider, policy, {
        now: () => clock,
        sleep: () => Promise.resolve(),
      }).sendOtp(message()),
    ).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(1000); // limited by the 50 ms budget, not the 5 s timeout
  });
});

describe('what the caller sees', () => {
  it('maps an unusable number to a 422 on the mobile field', async () => {
    const { provider } = scripted(
      new SmsProviderError('INVALID_RECIPIENT', 'number is not reachable'),
    );
    const error = await withResilience(provider, fast)
      .sendOtp(message())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
      errors: [{ path: 'mobile', message: 'This mobile number cannot receive SMS' }],
    });
  });

  it.each(['REJECTED', 'UNAVAILABLE', 'TIMEOUT', 'RATE_LIMITED', 'UNEXPECTED'] as const)(
    'maps %s to a generic 503 with no gateway detail',
    async (code) => {
      const { provider } = scripted(
        new SmsProviderError(code, 'balance exhausted for account 12345 key=sk_live_abc'),
      );
      const error = (await withResilience(provider, { ...fast, maxAttempts: 1 })
        .sendOtp(message())
        .catch((e: unknown) => e)) as AppError;
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        statusCode: 503,
        message: 'Could not send the verification code. Please try again.',
      });
      expect(JSON.stringify({ message: error.message, errors: error.errors })).not.toContain(
        'sk_live_abc',
      );
      expect((error.cause as SmsProviderError).message).toContain('balance exhausted'); // kept server-side only
    },
  );
});

describe('logging', () => {
  it('records each failed attempt without the OTP or the mobile number', async () => {
    const { logger, output } = memoryLogger();
    const { provider } = scripted(
      transient(),
      new SmsProviderError('REJECTED', 'template not approved'),
    );
    await withResilience(provider, fast, { logger, sleep: () => Promise.resolve() })
      .sendOtp(message())
      .catch(() => undefined);

    const lines = output()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      msg: 'SMS attempt failed',
      provider: 'scripted',
      attempt: 1,
      code: 'UNAVAILABLE',
      retryable: true,
    });
    expect(lines[1]).toMatchObject({ attempt: 2, code: 'REJECTED', retryable: false });
    expect(output()).not.toContain(OTP);
    expect(output()).not.toContain(MOBILE);
    expect(output()).not.toContain('9876543210');
  });

  it('logs nothing on success', async () => {
    const { logger, output } = memoryLogger();
    await withResilience(scripted(ok).provider, fast, { logger }).sendOtp(message());
    expect(output()).toBe('');
  });
});

describe('policy validation', () => {
  it('accepts the default policy', () => {
    expect(() => assertValidPolicy(DEFAULT_SMS_POLICY)).not.toThrow();
  });

  it.each([
    ['zero attempts', { maxAttempts: 0 }],
    ['fractional attempts', { maxAttempts: 2.5 }],
    ['a zero timeout', { timeoutMs: 0 }],
    ['a negative total budget', { totalTimeoutMs: -1 }],
    ['a non-finite timeout', { timeoutMs: Number.POSITIVE_INFINITY }],
    ['a negative base delay', { baseDelayMs: -1 }],
    ['a maximum delay below the base delay', { baseDelayMs: 500, maxDelayMs: 100 }],
  ])('rejects %s', (_label, override) => {
    expect(() =>
      withResilience(scripted(ok).provider, { ...DEFAULT_SMS_POLICY, ...override }),
    ).toThrow(RangeError);
  });
});
