import { jest } from '@jest/globals';
import { parseEnv } from '../../../src/config/env.js';
import {
  createSmsProvider,
  FakeSmsProvider,
  getSmsProvider,
} from '../../../src/services/sms/index.js';
import { resetSmsProvider } from '../../../src/services/sms/index.js';
import {
  parseOtpMessage,
  SmsProviderError,
  type OtpMessage,
} from '../../../src/services/sms/sms-provider.js';

const message = (overrides: Partial<OtpMessage> = {}): OtpMessage => ({
  mobile: '+919876543210',
  otp: '482913',
  purpose: 'login',
  ttlMinutes: 5,
  ...overrides,
});

describe('message validation', () => {
  it('accepts a well-formed message, with or without a message id', () => {
    expect(parseOtpMessage(message())).toEqual(message());
    expect(parseOtpMessage(message({ messageId: 'msg-12345678' })).messageId).toBe('msg-12345678');
  });

  it.each([
    ['a local number', { mobile: '9876543210' }],
    ['no plus sign', { mobile: '919876543210' }],
    ['letters', { mobile: '+91987654abcd' }],
    ['too short', { mobile: '+9112' }],
    ['too long', { mobile: '+1234567890123456' }],
    ['a leading zero country code', { mobile: '+0123456789' }],
    ['spaces', { mobile: '+91 98765 43210' }],
    ['an OTP that is too short', { otp: '123' }],
    ['an OTP that is too long', { otp: '123456789' }],
    ['an OTP with letters', { otp: '12ab56' }],
    ['an unknown purpose', { purpose: 'marketing' }],
    ['a zero lifetime', { ttlMinutes: 0 }],
    ['a fractional lifetime', { ttlMinutes: 2.5 }],
    ['a lifetime above an hour', { ttlMinutes: 61 }],
    ['a message id that is too short', { messageId: 'abc' }],
    ['an unknown field', { template: 'x' }],
  ])('rejects %s', (_label, override) => {
    expect(() => parseOtpMessage({ ...message(), ...override })).toThrow(SmsProviderError);
  });

  it('reports field names only, never the OTP or the number', () => {
    try {
      parseOtpMessage({ ...message({ otp: '482913' }), mobile: '+9198765bad' });
      throw new Error('expected a failure');
    } catch (error) {
      expect(error).toBeInstanceOf(SmsProviderError);
      const { message: text, code, retryable } = error as SmsProviderError;
      expect(text).toBe('Invalid OTP message: mobile');
      expect(text).not.toContain('482913');
      expect(code).toBe('INVALID_MESSAGE');
      expect(retryable).toBe(false);
    }
  });
});

describe('SmsProviderError', () => {
  it.each([
    ['INVALID_MESSAGE', false],
    ['INVALID_RECIPIENT', false],
    ['REJECTED', false],
    ['RATE_LIMITED', true],
    ['UNAVAILABLE', true],
    ['TIMEOUT', true],
    ['UNEXPECTED', false],
  ] as const)('%s is retryable: %s', (code, retryable) => {
    expect(new SmsProviderError(code, 'x').retryable).toBe(retryable);
  });

  it('lets an adapter override the default, for example a gateway 5xx', () => {
    expect(new SmsProviderError('REJECTED', 'x', { retryable: true }).retryable).toBe(true);
    expect(new SmsProviderError('UNAVAILABLE', 'x', { retryable: false }).retryable).toBe(false);
  });

  it('keeps the cause', () => {
    const cause = new Error('socket hang up');
    expect(new SmsProviderError('UNAVAILABLE', 'x', { cause }).cause).toBe(cause);
  });
});

describe('FakeSmsProvider', () => {
  it('records what it was asked to send and returns a message id', async () => {
    const fake = new FakeSmsProvider();
    const result = await fake.sendOtp(message());
    expect(result).toEqual({ provider: 'fake', providerMessageId: 'fake-1' });
    expect(fake.outbox).toHaveLength(1);
    expect(fake.outbox[0]).toMatchObject({
      mobile: '+919876543210',
      otp: '482913',
      providerMessageId: 'fake-1',
    });
    expect(fake.outbox[0]?.sentAt).toBeInstanceOf(Date);
  });

  it('finds the latest code for a number, so a test or a developer can log in', async () => {
    const fake = new FakeSmsProvider();
    await fake.sendOtp(message({ otp: '111111' }));
    await fake.sendOtp(message({ mobile: '+919000000001', otp: '222222' }));
    await fake.sendOtp(message({ otp: '333333' }));
    expect(fake.lastTo('+919876543210')?.otp).toBe('333333');
    expect(fake.lastTo('+919000000001')?.otp).toBe('222222');
    expect(fake.lastTo('+919999999999')).toBeUndefined();
  });

  it('validates like a real adapter, so mistakes surface in development', async () => {
    const fake = new FakeSmsProvider();
    await expect(fake.sendOtp(message({ mobile: '9876543210' }))).rejects.toMatchObject({
      code: 'INVALID_MESSAGE',
    });
    expect(fake.outbox).toHaveLength(0);
  });

  it('keeps only the most recent 100 messages, so it cannot grow without bound', async () => {
    const fake = new FakeSmsProvider();
    for (let i = 0; i < 150; i += 1) await fake.sendOtp(message({ otp: String(100000 + i) }));
    expect(fake.outbox).toHaveLength(100);
    expect(fake.outbox[0]?.otp).toBe('100050');
    expect(fake.outbox.at(-1)?.otp).toBe('100149');
  });

  it('returns a copy of the outbox and can be cleared', async () => {
    const fake = new FakeSmsProvider();
    await fake.sendOtp(message());
    (fake.outbox as unknown[]).length = 0; // tampering with the copy changes nothing
    expect(fake.outbox).toHaveLength(1);
    fake.clear();
    expect(fake.outbox).toHaveLength(0);
  });

  it('calls the optional sink with every message', async () => {
    const onSend = jest.fn();
    await new FakeSmsProvider({ onSend }).sendOtp(message());
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ otp: '482913' }));
  });
});

describe('createSmsProvider', () => {
  const env = (overrides: Record<string, string> = {}) => parseEnv(overrides);

  it('builds the fake provider by default, behind the retry wrapper', async () => {
    const provider = createSmsProvider(env());
    expect(provider.name).toBe('fake');
    const result = await provider.sendOtp(message());
    expect(result).toMatchObject({ provider: 'fake', attempts: 1 });
  });

  it('prints the OTP to the terminal only when SMS_FAKE_PRINT is on', async () => {
    const print = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      await createSmsProvider(env()).sendOtp(message());
      expect(print).not.toHaveBeenCalled();

      await createSmsProvider(env({ SMS_FAKE_PRINT: 'true' })).sendOtp(message());
      expect(print).toHaveBeenCalledTimes(1);
      expect(String(print.mock.calls[0]?.[0])).toBe('[DEV ONLY] OTP for +919876543210: 482913');
    } finally {
      print.mockRestore();
    }
  });

  it.each(['msg91', 'twilio'])(
    'stops with a clear message for %s, which has no adapter yet',
    (name) => {
      expect(() => createSmsProvider(env({ SMS_PROVIDER: name }))).toThrow(
        `SMS provider "${name}" is not implemented yet`,
      );
    },
  );

  it('shares one provider per process and can be reset', () => {
    resetSmsProvider();
    const first = getSmsProvider(env());
    expect(getSmsProvider(env())).toBe(first);
    resetSmsProvider();
    expect(getSmsProvider(env())).not.toBe(first);
    resetSmsProvider();
  });
});

describe('SMS settings in the environment', () => {
  it('defaults the terminal print to off and accepts true or false', () => {
    expect(parseEnv({}).SMS_FAKE_PRINT).toBe(false);
    expect(parseEnv({ SMS_FAKE_PRINT: '' }).SMS_FAKE_PRINT).toBe(false);
    expect(parseEnv({ SMS_FAKE_PRINT: 'true' }).SMS_FAKE_PRINT).toBe(true);
    expect(parseEnv({ SMS_FAKE_PRINT: 'false' }).SMS_FAKE_PRINT).toBe(false);
    expect(() => parseEnv({ SMS_FAKE_PRINT: 'yes' })).toThrow();
  });

  it('production still refuses the fake provider, so the terminal print cannot reach production', () => {
    expect(() => parseEnv({ NODE_ENV: 'production', SMS_FAKE_PRINT: 'true' })).toThrow(
      /fake SMS provider is not allowed/,
    );
  });
});
