import {
  parseOtpMessage,
  type OtpMessage,
  type SendOtpOptions,
  type SendResult,
  type SmsProvider,
} from './sms-provider.js';

const OUTBOX_LIMIT = 100;

export interface SentOtp extends OtpMessage {
  providerMessageId: string;
  sentAt: Date;
}

export interface FakeSmsOptions {
  /**
   * Called with every message. The development setting SMS_FAKE_PRINT uses it to show the OTP in the
   * terminal. It is deliberately not the application logger, so an OTP never reaches the log pipeline.
   */
  onSend?: (message: SentOtp) => void;
}

/**
 * Development and test stand-in for an SMS gateway. It sends nothing. It validates messages exactly like a
 * real adapter would and keeps the most recent ones in memory, so a developer, a test or a local client
 * can read the code that "was sent". The production configuration refuses to start with this provider.
 */
export class FakeSmsProvider implements SmsProvider {
  readonly name = 'fake';
  private readonly sent: SentOtp[] = [];
  private counter = 0;

  constructor(private readonly options: FakeSmsOptions = {}) {}

  sendOtp(message: OtpMessage, _options: SendOtpOptions = {}): Promise<SendResult> {
    let valid: OtpMessage;
    try {
      valid = parseOtpMessage(message);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error))); // a failure is always a rejected promise, never a synchronous throw
    }
    this.counter += 1;
    const providerMessageId = `fake-${String(this.counter)}`;
    const record: SentOtp = { ...valid, providerMessageId, sentAt: new Date() };

    this.sent.push(record);
    if (this.sent.length > OUTBOX_LIMIT) this.sent.shift(); // bounded: a long-running dev server must not grow forever
    this.options.onSend?.(record);

    return Promise.resolve({ provider: this.name, providerMessageId });
  }

  /** Everything still in the outbox, oldest first. */
  get outbox(): readonly SentOtp[] {
    return [...this.sent];
  }

  /** The newest message sent to a number, or undefined. */
  lastTo(mobile: string): SentOtp | undefined {
    return [...this.sent].reverse().find((message) => message.mobile === mobile);
  }

  clear(): void {
    this.sent.length = 0;
  }
}
