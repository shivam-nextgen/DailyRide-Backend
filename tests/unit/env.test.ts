import { EnvValidationError, getEnv, parseEnv, resetEnvCache } from '../../src/config/env.js';

const goodProduction = {
  NODE_ENV: 'production',
  JWT_ACCESS_SECRET: 'a'.repeat(40),
  JWT_REFRESH_SECRET: 'b'.repeat(40),
  ADMIN_JWT_SECRET: 'c'.repeat(40),
  OTP_HASH_SECRET: 'd'.repeat(40),
  MAPS_PROVIDER: 'google',
  GOOGLE_MAPS_SERVER_KEY: 'maps-key-value',
  PAYMENTS_PROVIDER: 'razorpay',
  RAZORPAY_KEY_ID: 'rzp_live_abc',
  RAZORPAY_KEY_SECRET: 'razorpay-secret-value',
  RAZORPAY_WEBHOOK_SECRET: 'razorpay-webhook-value',
  FCM_SERVICE_ACCOUNT_JSON: '/secrets/firebase.json',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  STORAGE_PROVIDER: 'r2',
  R2_ACCOUNT_ID: 'abc123accountid',
  R2_ACCESS_KEY_ID: 'r2-access-key',
  R2_SECRET_ACCESS_KEY: 'r2-secret-access-key',
  R2_BUCKET: 'dailyride-private',
  SMS_PROVIDER: 'msg91',
  TRUST_PROXY: '1',
};

function issuePaths(env: Record<string, string | undefined>): string[] {
  try {
    parseEnv(env);
  } catch (err) {
    if (err instanceof EnvValidationError) return err.issues.map((i) => i.path);
    throw err;
  }
  return [];
}

describe('parseEnv', () => {
  it('applies defaults for an empty development environment', () => {
    const env = parseEnv({});
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.API_PREFIX).toBe('api/v1');
    expect(env.JWT_ACCESS_TTL).toBe('15m');
    expect(env.OTP_MAX_ATTEMPTS).toBe(3);
    expect(env.SWAGGER_ENABLED).toBe(true);
    expect(env.JWT_ACCESS_SECRET.length).toBeGreaterThanOrEqual(32);
  });

  it('coerces numeric and boolean strings', () => {
    const env = parseEnv({ PORT: '8080', SWAGGER_ENABLED: 'false', OTP_TTL_MIN: '10' });
    expect(env.PORT).toBe(8080);
    expect(env.OTP_TTL_MIN).toBe(10);
    expect(env.SWAGGER_ENABLED).toBe(false);
  });

  it('treats empty strings as unset (as in a copied .env.example)', () => {
    const env = parseEnv({ PORT: '', JWT_ACCESS_SECRET: '', SWAGGER_ENABLED: '', SENTRY_DSN: '' });
    expect(env.PORT).toBe(3000);
    expect(env.SENTRY_DSN).toBeUndefined();
  });

  it.each([
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['PORT', '3000.5'],
    ['NODE_ENV', 'staging'],
    ['MONGODB_URI', 'postgres://localhost/db'],
    ['REDIS_URL', 'http://localhost:6379'],
    ['JWT_ACCESS_TTL', 'fifteen minutes'],
    ['SWAGGER_ENABLED', 'yes'],
    ['OTP_MAX_ATTEMPTS', '0'],
    ['SMS_PROVIDER', 'carrier-pigeon'],
    ['API_PREFIX', '/api/v1'],
    ['TRUST_PROXY', '-1'],
    ['BODY_LIMIT', 'huge'],
    ['RATE_LIMIT_MAX', '0'],
  ])('rejects invalid %s=%s', (key, value) => {
    expect(issuePaths({ [key]: value })).toEqual([key]);
  });

  it('rejects a min pool size larger than the max pool size', () => {
    expect(issuePaths({ MONGODB_MIN_POOL_SIZE: '20', MONGODB_MAX_POOL_SIZE: '10' })).toEqual([
      'MONGODB_MIN_POOL_SIZE',
    ]);
  });

  it('never includes variable values in the error message', () => {
    const secret = 'super-secret-value-12345';
    try {
      parseEnv({ NODE_ENV: 'production', JWT_ACCESS_SECRET: secret, PORT: secret });
      throw new Error('expected parseEnv to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EnvValidationError);
      expect((err as Error).message).not.toContain(secret);
    }
  });
});

describe('security settings', () => {
  it('defaults to no CORS origins, no trusted proxy, a 100kb body limit and 300 requests/minute', () => {
    const env = parseEnv({});
    expect(env.CORS_ALLOWED_ORIGINS).toEqual([]);
    expect(env.TRUST_PROXY).toBe(0);
    expect(env.BODY_LIMIT).toBe('100kb');
    expect(env.RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(env.RATE_LIMIT_MAX).toBe(300);
  });

  it('parses a comma-separated origin list and ignores blanks', () => {
    const env = parseEnv({
      CORS_ALLOWED_ORIGINS: ' https://a.example.com, http://localhost:5173 ,,',
    });
    expect(env.CORS_ALLOWED_ORIGINS).toEqual(['https://a.example.com', 'http://localhost:5173']);
  });

  it.each([
    '*',
    'https://a.example.com/',
    'https://a.example.com/path',
    'ftp://a.example.com',
    'a.example.com',
  ])('rejects CORS origin %s', (origin) => {
    const paths = issuePaths({ CORS_ALLOWED_ORIGINS: origin });
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(/^CORS_ALLOWED_ORIGINS/);
  });

  it('does not echo a rejected origin value in the error message', () => {
    try {
      parseEnv({ CORS_ALLOWED_ORIGINS: 'https://secret-host.internal/path' });
      throw new Error('expected parseEnv to throw');
    } catch (err) {
      expect((err as Error).message).not.toContain('secret-host');
    }
  });
});

describe('parseEnv in production', () => {
  it('accepts a complete production configuration and disables Swagger by default', () => {
    const env = parseEnv(goodProduction);
    expect(env.NODE_ENV).toBe('production');
    expect(env.SWAGGER_ENABLED).toBe(false);
  });

  it('allows Swagger in production only when explicitly enabled', () => {
    expect(parseEnv({ ...goodProduction, SWAGGER_ENABLED: 'true' }).SWAGGER_ENABLED).toBe(true);
  });

  it('fails fast when every production secret is missing', () => {
    const paths = issuePaths({ NODE_ENV: 'production', SMS_PROVIDER: 'msg91' });
    expect(paths).toEqual(
      expect.arrayContaining([
        'JWT_ACCESS_SECRET',
        'JWT_REFRESH_SECRET',
        'ADMIN_JWT_SECRET',
        'OTP_HASH_SECRET',
        'GOOGLE_MAPS_SERVER_KEY',
        'MAPS_PROVIDER',
        'RAZORPAY_KEY_ID',
        'RAZORPAY_KEY_SECRET',
        'RAZORPAY_WEBHOOK_SECRET',
        'FCM_SERVICE_ACCOUNT_JSON',
        'DATA_ENCRYPTION_KEY',
        'STORAGE_PROVIDER',
        'TRUST_PROXY',
      ]),
    );
  });

  it('does not fall back to development secrets in production', () => {
    expect(issuePaths({ ...goodProduction, JWT_ACCESS_SECRET: undefined })).toEqual([
      'JWT_ACCESS_SECRET',
    ]);
  });

  it('rejects placeholder secrets', () => {
    expect(issuePaths({ ...goodProduction, RAZORPAY_KEY_SECRET: 'change_me' })).toEqual([
      'RAZORPAY_KEY_SECRET',
    ]);
  });

  it('rejects JWT secrets shorter than 32 characters', () => {
    expect(issuePaths({ ...goodProduction, JWT_REFRESH_SECRET: 'short' })).toEqual([
      'JWT_REFRESH_SECRET',
    ]);
  });

  it('rejects reusing one secret for several token types', () => {
    const issues = issuePaths({ ...goodProduction, ADMIN_JWT_SECRET: 'a'.repeat(40) });
    expect(issues).toEqual(['JWT_ACCESS_SECRET']);
  });

  it('rejects the fake SMS provider', () => {
    expect(issuePaths({ ...goodProduction, SMS_PROVIDER: 'fake' })).toEqual(['SMS_PROVIDER']);
  });

  it('rejects the Evolution API WhatsApp provider in production', () => {
    expect(
      issuePaths({
        ...goodProduction,
        SMS_PROVIDER: 'evolution',
        EVOLUTION_API_URL: 'https://wa.example.com',
        EVOLUTION_API_KEY: 'test-key',
        EVOLUTION_INSTANCE: 'dailyride',
      }),
    ).toEqual(['SMS_PROVIDER']);
  });

  it('requires Evolution API settings when SMS_PROVIDER=evolution', () => {
    expect(issuePaths({ SMS_PROVIDER: 'evolution' })).toEqual([
      'EVOLUTION_API_URL',
      'EVOLUTION_API_KEY',
      'EVOLUTION_INSTANCE',
    ]);
  });

  it('rejects the fake maps provider in production', () => {
    expect(issuePaths({ ...goodProduction, MAPS_PROVIDER: 'fake' })).toEqual(['MAPS_PROVIDER']);
  });

  it('requires GOOGLE_MAPS_SERVER_KEY when MAPS_PROVIDER=google', () => {
    expect(issuePaths({ MAPS_PROVIDER: 'google' })).toEqual(['GOOGLE_MAPS_SERVER_KEY']);
  });

  it('rejects the fake payments provider in production', () => {
    expect(issuePaths({ ...goodProduction, PAYMENTS_PROVIDER: 'fake' })).toEqual([
      'PAYMENTS_PROVIDER',
    ]);
  });

  it('requires Razorpay keys when PAYMENTS_PROVIDER=razorpay', () => {
    expect(issuePaths({ PAYMENTS_PROVIDER: 'razorpay' })).toEqual([
      'RAZORPAY_KEY_ID',
      'RAZORPAY_KEY_SECRET',
    ]);
  });
});

describe('getEnv', () => {
  const original = process.env['PORT'];

  afterEach(() => {
    if (original === undefined) delete process.env['PORT'];
    else process.env['PORT'] = original;
    resetEnvCache();
  });

  it('parses process.env once and caches the result', () => {
    process.env['PORT'] = '4001';
    resetEnvCache();
    expect(getEnv().PORT).toBe(4001);
    process.env['PORT'] = '4002';
    expect(getEnv().PORT).toBe(4001);
  });

  it('throws when process.env is invalid', () => {
    process.env['PORT'] = 'not-a-port';
    resetEnvCache();
    expect(() => getEnv()).toThrow(EnvValidationError);
  });
});

describe('file storage and encryption settings', () => {
  const r2 = {
    STORAGE_PROVIDER: 'r2',
    R2_ACCOUNT_ID: 'abc123accountid',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET: 'bucket',
  };

  it('uses the in-memory storage, a development key and a 5 minute link by default', () => {
    const env = parseEnv({ NODE_ENV: 'development' });
    expect(env.STORAGE_PROVIDER).toBe('fake');
    expect(env.STORAGE_SIGNED_URL_TTL).toBe(300);
    expect(env.DOCUMENT_UPLOAD_LIMIT_PER_HOUR).toBe(20);
    expect(Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64')).toHaveLength(32);
  });

  it('accepts a complete R2 configuration', () => {
    const env = parseEnv({ NODE_ENV: 'development', ...r2 });
    expect(env.STORAGE_PROVIDER).toBe('r2');
    expect(env.R2_BUCKET).toBe('bucket');
  });

  it.each(['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'])(
    'needs %s when R2 is chosen',
    (missing) => {
      expect(issuePaths({ NODE_ENV: 'development', ...r2, [missing]: undefined })).toEqual([
        missing,
      ]);
    },
  );

  it('does not need the account id when a full endpoint is given', () => {
    const { R2_ACCOUNT_ID: _omitted, ...rest } = r2;
    const env = parseEnv({
      NODE_ENV: 'development',
      ...rest,
      R2_ENDPOINT: 'https://abc.eu.r2.cloudflarestorage.com',
    });
    expect(env.R2_ENDPOINT).toBe('https://abc.eu.r2.cloudflarestorage.com');
  });

  it('refuses an endpoint that is not a URL', () => {
    expect(issuePaths({ NODE_ENV: 'development', ...r2, R2_ENDPOINT: 'not a url' })).toEqual([
      'R2_ENDPOINT',
    ]);
  });

  it('refuses an unknown storage provider', () => {
    expect(issuePaths({ NODE_ENV: 'development', STORAGE_PROVIDER: 's3' })).toEqual([
      'STORAGE_PROVIDER',
    ]);
  });

  it('refuses the in-memory storage in production', () => {
    expect(issuePaths({ ...goodProduction, STORAGE_PROVIDER: 'fake' })).toEqual([
      'STORAGE_PROVIDER',
    ]);
  });

  it('needs the encryption key in production and no placeholder', () => {
    expect(issuePaths({ ...goodProduction, DATA_ENCRYPTION_KEY: undefined })).toEqual([
      'DATA_ENCRYPTION_KEY',
    ]);
  });

  it.each([
    ['too short', Buffer.alloc(16, 1).toString('base64')],
    ['too long', Buffer.alloc(48, 1).toString('base64')],
    ['not base64', '!'.repeat(44)],
    ['a plain word', 'change_me'],
  ])('refuses an encryption key that is %s, in any environment', (_name, key) => {
    expect(issuePaths({ NODE_ENV: 'development', DATA_ENCRYPTION_KEY: key })).toEqual([
      'DATA_ENCRYPTION_KEY',
    ]);
  });

  it('bounds the link lifetime and the upload limit', () => {
    expect(issuePaths({ NODE_ENV: 'development', STORAGE_SIGNED_URL_TTL: '10' })).toEqual([
      'STORAGE_SIGNED_URL_TTL',
    ]);
    expect(issuePaths({ NODE_ENV: 'development', STORAGE_SIGNED_URL_TTL: '7200' })).toEqual([
      'STORAGE_SIGNED_URL_TTL',
    ]);
    expect(issuePaths({ NODE_ENV: 'development', DOCUMENT_UPLOAD_LIMIT_PER_HOUR: '0' })).toEqual([
      'DOCUMENT_UPLOAD_LIMIT_PER_HOUR',
    ]);
  });
});
