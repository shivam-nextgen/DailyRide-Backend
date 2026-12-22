import { jest } from '@jest/globals';
import pino from 'pino';
import {
  createFakeEmailProvider,
  createFakePushProvider,
  createFakeSmsNotificationProvider,
  createNotificationDispatcher,
  evaluateChannelPreference,
  isWithinQuietHours,
  NOTIFICATION_TEMPLATES,
  NotificationProviderError,
  renderNotificationTemplate,
  withNotificationResilience,
  type NotificationPreference,
  type NotificationTemplateId,
} from '../../../src/modules/notifications/index.js';

function createMemoryLogger() {
  const entries: Record<string, unknown>[] = [];
  const stream = {
    write(chunk: string) {
      entries.push(JSON.parse(chunk) as Record<string, unknown>);
    },
  };
  return { logger: pino({ level: 'debug' }, stream), entries };
}

describe('notification templates (G07)', () => {
  it('defines en, hi, and gu copy for every template and interpolates safely', () => {
    const ids = Object.keys(NOTIFICATION_TEMPLATES) as NotificationTemplateId[];
    expect(ids.length).toBeGreaterThanOrEqual(10);

    for (const id of ids) {
      const tpl = NOTIFICATION_TEMPLATES[id];
      expect(tpl.locales.en.title.length).toBeGreaterThan(0);
      expect(tpl.locales.hi.title.length).toBeGreaterThan(0);
      expect(tpl.locales.gu.title.length).toBeGreaterThan(0);
    }

    const gu = renderNotificationTemplate(
      'booking.confirmed',
      { rideCode: 'DR-101\nInjected', pickupName: 'Athwa Gate' },
      'gu',
    );
    expect(gu.locale).toBe('gu');
    expect(gu.body).toContain('DR-101 Injected');
    expect(gu.body).not.toContain('\n');

    // Unknown locale falls back safely to English.
    const fallback = renderNotificationTemplate(
      'wallet.topup_credited',
      { amountRupees: 500 },
      'fr',
    );
    expect(fallback.locale).toBe('en');
    expect(fallback.body).toContain('500');

    // Missing variable fails loudly instead of shipping `{{pickupName}}`.
    expect(() =>
      renderNotificationTemplate('booking.confirmed', { rideCode: 'DR-101' }, 'en'),
    ).toThrow(/Missing template variable "pickupName"/);
  });
});

describe('notification preferences & quiet hours (G07)', () => {
  const basePref: Pick<NotificationPreference, 'channels' | 'categories' | 'quietHours'> = {
    channels: { push: true, sms: false, email: false },
    categories: { transactional: true, promotional: true },
    quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: 'Asia/Kolkata' },
  };

  it('handles overnight quiet hours in IST and lets critical alerts bypass all opt-outs', () => {
    // 23:30 IST = 18:00 UTC -> inside quiet hours (22:00-07:00 IST)
    const lateIst = new Date('2026-12-22T18:00:00.000Z');
    // 14:00 IST = 08:30 UTC -> outside quiet hours
    const afternoonIst = new Date('2026-12-22T08:30:00.000Z');

    expect(isWithinQuietHours(basePref.quietHours, lateIst)).toBe(true);
    expect(isWithinQuietHours(basePref.quietHours, afternoonIst)).toBe(false);

    expect(evaluateChannelPreference(basePref, 'promotional', 'push', lateIst)).toEqual({
      allowed: false,
      reason: 'quiet_hours',
    });
    expect(evaluateChannelPreference(basePref, 'transactional', 'sms', afternoonIst)).toEqual({
      allowed: false,
      reason: 'channel_disabled',
    });
    // Critical SOS bypasses disabled SMS/email and quiet hours.
    expect(evaluateChannelPreference(basePref, 'critical', 'sms', lateIst)).toEqual({
      allowed: true,
    });
    expect(evaluateChannelPreference(basePref, 'critical', 'email', lateIst)).toEqual({
      allowed: true,
    });
  });
});

describe('notification resilience wrapper (G07)', () => {
  it('retries transient failures with backoff and stops immediately on non-retryable errors', async () => {
    const sleep = jest.fn(() => Promise.resolve());
    let calls = 0;

    const flaky = withNotificationResilience(
      createFakeSmsNotificationProvider({
        onSend: () => {
          calls += 1;
          if (calls < 3) {
            throw new NotificationProviderError('UNAVAILABLE', 'Gateway 503');
          }
        },
      }),
      { maxAttempts: 3, timeoutMs: 1_000, baseDelayMs: 100, maxDelayMs: 500 },
      { sleep, random: () => 0 },
    );

    const res = await flaky.send({
      channel: 'sms',
      recipient: '+919876543210',
      title: 'Hi',
      body: 'Body',
      idempotencyKey: 'evt-1:sms',
    });
    expect(res.attempts).toBe(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 100);
    expect(sleep).toHaveBeenNthCalledWith(2, 200);

    const sleep2 = jest.fn(() => Promise.resolve());
    const rejected = withNotificationResilience(
      createFakePushProvider({
        onSend: () => {
          throw new NotificationProviderError('UNREGISTERED_TOKEN', 'Token expired');
        },
      }),
      { maxAttempts: 3, timeoutMs: 1_000, baseDelayMs: 100, maxDelayMs: 500 },
      { sleep: sleep2 },
    );
    await expect(
      rejected.send({ channel: 'push', recipient: 'tok-dead', title: 'T', body: 'B' }),
    ).rejects.toMatchObject({ code: 'UNREGISTERED_TOKEN', retryable: false });
    expect(sleep2).not.toHaveBeenCalled();
  });
});

describe('multi-channel notification dispatcher (G07)', () => {
  it('isolates channel failures, prunes dead FCM tokens, and never logs raw recipients', async () => {
    const { logger, entries } = createMemoryLogger();
    const pruneMock = jest.fn(() => Promise.resolve());

    const push = createFakePushProvider({
      onSend: () => {
        throw new NotificationProviderError('UNREGISTERED_TOKEN', 'FCM token invalid');
      },
    });
    const sms = createFakeSmsNotificationProvider({
      onSend: () => {
        throw new NotificationProviderError('UNAVAILABLE', 'Temporary SMS outage');
      },
    });
    const email = createFakeEmailProvider();

    const dispatcher = createNotificationDispatcher({
      providers: { push, sms, email },
      loadPreferences: () => Promise.resolve(null),
      logger,
      onUnregisteredToken: pruneMock,
    });

    const report = await dispatcher.dispatch({
      userId: 'user-1',
      templateId: 'sos.alert',
      variables: { rideCode: 'DR-900', locationSummary: 'Vesu, Surat' },
      recipients: {
        push: 'fcm-secret-token-xyz',
        sms: '+919876500001',
        email: 'rider@example.com',
      },
      idempotencyKey: 'sos-900',
      correlationId: 'corr-sos-1',
    });

    expect(report.deliveredCount).toBe(1);
    expect(report.failedCount).toBe(2);
    expect(report.hasRetryableFailure).toBe(true);
    expect(email.sent).toHaveLength(1);
    expect(pruneMock).toHaveBeenCalledWith('user-1', 'fcm-secret-token-xyz');

    const serialized = JSON.stringify(entries);
    expect(serialized).toContain('corr-sos-1');
    expect(serialized).not.toContain('fcm-secret-token-xyz');
    expect(serialized).not.toContain('+919876500001');
    expect(serialized).not.toContain('rider@example.com');
  });
});
