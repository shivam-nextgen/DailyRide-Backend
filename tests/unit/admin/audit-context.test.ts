import express from 'express';
import request from 'supertest';
import { actorContext } from '../../../src/middlewares/actor-context.js';
import {
  actorFromPrincipal,
  getActor,
  requireActor,
  runWithActor,
  systemActor,
} from '../../../src/modules/audit/actor.js';
import { recordAudit, redactForAudit } from '../../../src/modules/audit/audit.service.js';
import type { Principal } from '../../../src/types/auth.js';
import { asId } from '../../../src/types/ids.js';

const ID = '507f1f77bcf86cd799439011';
const adminPrincipal: Principal = {
  kind: 'admin',
  adminId: asId<'Admin'>(ID),
  roleId: ID,
  permissions: new Set(),
};

describe('audit actor context', () => {
  it('has no actor outside a request', () => {
    expect(getActor()).toBeUndefined();
    expect(() => requireActor()).toThrow(/No audit actor/);
  });

  it('carries the actor through async work', async () => {
    const seen = await runWithActor({ type: 'admin', id: ID }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return getActor();
    });
    expect(seen).toEqual({ type: 'admin', id: ID });
  });

  it('keeps concurrent actors apart', async () => {
    const run = (id: string) =>
      runWithActor({ type: 'user', id }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return requireActor().id;
      });
    expect(await Promise.all([run('a'), run('b'), run('c')])).toEqual(['a', 'b', 'c']);
  });

  it('builds actors from principals and for system work', () => {
    expect(actorFromPrincipal(adminPrincipal, '203.0.113.5')).toEqual({
      type: 'admin',
      id: ID,
      ip: '203.0.113.5',
    });
    expect(
      actorFromPrincipal({
        kind: 'user',
        userId: asId<'User'>(ID),
        role: 'driver',
        sessionId: 'a'.repeat(24),
      }),
    ).toEqual({
      type: 'user',
      id: ID,
    });
    expect(systemActor('bootstrap')).toEqual({ type: 'system', id: 'bootstrap' });
  });

  it('recordAudit refuses to run without an actor', async () => {
    await expect(
      recordAudit({ action: 'wallet.adjust', entity: 'wallet', entityId: ID }),
    ).rejects.toThrow(/No audit actor/);
  });

  it('recordAudit rejects a malformed action name', async () => {
    for (const action of ['', 'Adjust', 'wallet', 'wallet.', 'wallet adjust', 'WALLET.ADJUST']) {
      await expect(
        recordAudit({ action, entity: 'wallet', entityId: ID, actor: systemActor('t') }),
      ).rejects.toThrow(/Audit action must look like/);
    }
  });
});

describe('actorContext middleware', () => {
  function appWith(principal?: Principal) {
    const app = express();
    app.set('trust proxy', 0);
    app.use((req, _res, next) => {
      if (principal) req.auth = principal;
      next();
    });
    app.use(actorContext);
    app.get('/who', async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      res.json({ actor: getActor() ?? null });
    });
    return app;
  }

  it('binds the authenticated caller, with their IP, for the whole request', async () => {
    const res = await request(appWith(adminPrincipal)).get('/who');
    const { actor } = res.body as { actor: { type: string; id: string; ip?: string } };
    expect(actor).toMatchObject({ type: 'admin', id: ID });
    expect(actor.ip).toEqual(expect.any(String));
  });

  it('binds nobody for anonymous requests', async () => {
    const res = await request(appWith()).get('/who');
    expect(res.body).toEqual({ actor: null });
  });
});

describe('redactForAudit', () => {
  it('removes credentials and secrets at any depth, whatever the key casing', () => {
    const redacted = redactForAudit({
      name: 'Asha',
      passwordHash: 'scrypt$...',
      newPassword: 'x',
      nested: { accessToken: 't', deep: [{ otpCode: '123456', ok: 1 }] },
      twoFactorSecretEncrypted: 's',
      bankAccountNo: '123',
      Authorization: 'Bearer x',
    });
    expect(redacted).toEqual({
      name: 'Asha',
      passwordHash: '[REDACTED]',
      newPassword: '[REDACTED]',
      nested: { accessToken: '[REDACTED]', deep: [{ otpCode: '[REDACTED]', ok: 1 }] },
      twoFactorSecretEncrypted: '[REDACTED]',
      bankAccountNo: '[REDACTED]',
      Authorization: '[REDACTED]',
    });
  });

  it('keeps ordinary values, dates and primitives, and converts ObjectIds to strings', () => {
    const date = new Date('2026-12-19T06:30:00Z');
    const objectId = { toHexString: () => ID };
    expect(
      redactForAudit({ amountPaise: 2000, when: date, id: objectId, list: [1, 'a', null] }),
    ).toEqual({
      amountPaise: 2000,
      when: date,
      id: ID,
      list: [1, 'a', null],
    });
    expect(redactForAudit('text')).toBe('text');
    expect(redactForAudit(null)).toBeNull();
  });

  it('keeps boolean and numeric flags even when the key sounds sensitive', () => {
    expect(redactForAudit({ mustChangePassword: true, tokenCount: 3, token: 'abc' })).toEqual({
      mustChangePassword: true,
      tokenCount: 3,
      token: '[REDACTED]',
    });
  });

  it('redacts hash-like secrets but keeps non-secret fingerprints', () => {
    expect(
      redactForAudit({
        passwordHash: 'a',
        tokenHash: 'b',
        otpHash: 'c',
        boundaryHash: 'dc7e92',
        ok: 1,
      }),
    ).toEqual({
      passwordHash: '[REDACTED]',
      tokenHash: '[REDACTED]',
      otpHash: '[REDACTED]',
      boundaryHash: 'dc7e92',
      ok: 1,
    });
  });

  it('does not modify its input', () => {
    const input = { password: 'secret', nested: { token: 't' } };
    redactForAudit(input);
    expect(input).toEqual({ password: 'secret', nested: { token: 't' } });
  });

  it('truncates absurdly deep structures instead of recursing forever', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 30; i += 1) deep = { child: deep };
    expect(JSON.stringify(redactForAudit(deep))).toContain('[TRUNCATED]');
  });
});
