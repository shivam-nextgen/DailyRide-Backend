import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { errorHandler } from '../../../src/middlewares/error-handler.js';
import {
  requireAnyPermission,
  requireAuthenticated,
  requirePermission,
  requireUserRole,
} from '../../../src/middlewares/authorize.js';
import {
  isPermission,
  PERMISSIONS,
  SUPER_ADMIN_ROLE,
} from '../../../src/modules/admin/permissions.js';
import type { Permission } from '../../../src/modules/admin/permissions.js';
import type { Principal } from '../../../src/types/auth.js';
import { asId } from '../../../src/types/ids.js';

const ID = '507f1f77bcf86cd799439011';

const admin = (...permissions: Permission[]): Principal => ({
  kind: 'admin',
  adminId: asId<'Admin'>(ID),
  roleId: ID,
  permissions: new Set(permissions),
});
const passenger: Principal = {
  kind: 'user',
  userId: asId<'User'>(ID),
  role: 'passenger',
  sessionId: 'a'.repeat(24),
};
const driver: Principal = {
  kind: 'user',
  userId: asId<'User'>(ID),
  role: 'driver',
  sessionId: 'a'.repeat(24),
};

/** Test app: the "authentication" is the X-Test-Principal header, looked up in `principals`. */
function appFor(principals: Record<string, Principal>, guard: RequestHandler) {
  const app = express();
  app.use((req, _res, next) => {
    const key = req.header('x-test-principal');
    if (key && principals[key]) req.auth = principals[key];
    next();
  });
  app.get('/guarded', guard, (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  return app;
}
const call = (app: express.Express, who?: string) =>
  request(app)
    .get('/guarded')
    .set(who ? { 'X-Test-Principal': who } : {});

describe('permission catalog', () => {
  it('has unique keys in area.action form', () => {
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
    for (const key of PERMISSIONS) expect(key).toMatch(/^[a-z]+\.[a-z]+$/);
  });

  it('recognises only catalog keys', () => {
    expect(isPermission('drivers.review')).toBe(true);
    for (const bad of ['drivers.delete', 'DRIVERS.REVIEW', '', null, undefined, 42, '*']) {
      expect(isPermission(bad)).toBe(false);
    }
  });

  it('names the built-in role', () => {
    expect(SUPER_ADMIN_ROLE).toBe('super_admin');
  });
});

describe('requireAuthenticated', () => {
  const app = appFor({ admin: admin(), passenger, driver }, requireAuthenticated);

  it('rejects an anonymous caller with 401', async () => {
    const res = await call(app);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ success: false, code: 'UNAUTHORIZED' });
  });

  it.each(['admin', 'passenger', 'driver'])('lets a %s through', async (who) => {
    expect((await call(app, who)).status).toBe(200);
  });
});

describe('requireUserRole', () => {
  const principals = { admin: admin('dashboard.view'), passenger, driver };

  it('allows only the listed role', async () => {
    const app = appFor(principals, requireUserRole('driver'));
    expect((await call(app, 'driver')).status).toBe(200);
    const wrongRole = await call(app, 'passenger');
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.body).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('allows several roles', async () => {
    const app = appFor(principals, requireUserRole('passenger', 'driver'));
    expect((await call(app, 'passenger')).status).toBe(200);
    expect((await call(app, 'driver')).status).toBe(200);
  });

  it('never lets an admin through a passenger or driver endpoint', async () => {
    const app = appFor(principals, requireUserRole('passenger', 'driver'));
    expect((await call(app, 'admin')).status).toBe(403);
  });

  it('answers 401, not 403, when nobody is logged in', async () => {
    expect((await call(appFor(principals, requireUserRole('driver')))).status).toBe(401);
  });

  it('refuses to be configured with no roles', () => {
    expect(() => requireUserRole()).toThrow(/at least one role/);
  });
});

describe('requirePermission (needs all)', () => {
  const principals = {
    reviewer: admin('drivers.review'),
    both: admin('drivers.review', 'drivers.read'),
    other: admin('wallets.read'),
    none: admin(),
    passenger,
  };

  it('allows an admin holding the permission', async () => {
    const app = appFor(principals, requirePermission('drivers.review'));
    expect((await call(app, 'reviewer')).status).toBe(200);
  });

  it('denies an admin without it, with a message that does not name the permission', async () => {
    const app = appFor(principals, requirePermission('drivers.review'));
    for (const who of ['other', 'none']) {
      const res = await call(app, who);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        code: 'FORBIDDEN',
        message: 'You do not have permission to perform this action',
      });
      expect(JSON.stringify(res.body)).not.toContain('drivers.review');
    }
  });

  it('requires every listed permission', async () => {
    const app = appFor(principals, requirePermission('drivers.review', 'drivers.read'));
    expect((await call(app, 'both')).status).toBe(200);
    expect((await call(app, 'reviewer')).status).toBe(403);
  });

  it('denies passengers and drivers on admin endpoints', async () => {
    const app = appFor(principals, requirePermission('dashboard.view'));
    expect((await call(app, 'passenger')).status).toBe(403);
  });

  it('answers 401 for an anonymous caller', async () => {
    expect((await call(appFor(principals, requirePermission('dashboard.view')))).status).toBe(401);
  });

  it('fails at startup for no permissions or an unknown permission (typos cannot ship)', () => {
    expect(() => requirePermission()).toThrow(/at least one permission/);
    expect(() => requirePermission('drivers.revieww' as Permission)).toThrow(/unknown permission/);
  });
});

describe('requireAnyPermission', () => {
  const principals = {
    a: admin('reports.read'),
    b: admin('reports.export'),
    c: admin('audit.read'),
  };
  const app = appFor(principals, requireAnyPermission('reports.read', 'reports.export'));

  it('allows an admin holding any one of the permissions', async () => {
    expect((await call(app, 'a')).status).toBe(200);
    expect((await call(app, 'b')).status).toBe(200);
  });

  it('denies an admin holding none of them', async () => {
    expect((await call(app, 'c')).status).toBe(403);
  });

  it('validates its configuration', () => {
    expect(() => requireAnyPermission()).toThrow(/at least one permission/);
    expect(() => requireAnyPermission('nope' as Permission)).toThrow(/unknown permission/);
  });
});

describe('default deny', () => {
  it('guarded routes answer 401 while nothing authenticates requests', async () => {
    const app = express();
    app.get('/a', requirePermission('settings.manage'), (_req, res) => res.json({}));
    app.get('/b', requireUserRole('driver'), (_req, res) => res.json({}));
    app.get('/c', requireAuthenticated, (_req, res) => res.json({}));
    app.use(errorHandler);
    for (const path of ['/a', '/b', '/c']) {
      expect((await request(app).get(path)).status).toBe(401);
    }
  });
});
