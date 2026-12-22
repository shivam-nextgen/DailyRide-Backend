import { spawnSync } from 'node:child_process';
import { jest } from '@jest/globals';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { actorContext } from '../../src/middlewares/actor-context.js';
import { requirePermission } from '../../src/middlewares/authorize.js';
import { errorHandler } from '../../src/middlewares/error-handler.js';
import { requestContext } from '../../src/middlewares/request-context.js';
import { bootstrapFirstAdmin } from '../../src/modules/admin/admin-bootstrap.service.js';
import { AdminModel, RoleModel, RolePermissionModel } from '../../src/modules/admin/admin.model.js';
import { PERMISSIONS, SUPER_ADMIN_ROLE } from '../../src/modules/admin/permissions.js';
import { verifyPassword } from '../../src/modules/admin/password.js';
import { loadAdminPrincipal, syncSuperAdminRole } from '../../src/modules/admin/rbac.service.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { recordAudit } from '../../src/modules/audit/audit.service.js';
import { assertSafeTestDatabase, useTestDatabase } from '../support/database.js';

// Building the indexes on a remote cluster takes a while.
jest.setTimeout(120_000);

const PASSWORD = 'violet-lantern-ocean-42';
const input = { name: 'Asha Patel', email: 'asha@dailyride.test', password: PASSWORD };

const testDb = useTestDatabase();
beforeAll(async () => {
  const db = mongoose.connection.db;
  if (!db) throw new Error('not connected');
  await applyIndexMigrations(db); // admins and roles rely on their unique indexes
});

/** Every document in the database as one string, to prove a secret is stored nowhere. */
async function dumpDatabase(): Promise<string> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('not connected');
  const parts: string[] = [];
  for (const { name } of await db.listCollections().toArray()) {
    parts.push(JSON.stringify(await db.collection(name).find().toArray()));
  }
  return parts.join('\n');
}

describe('bootstrapFirstAdmin', () => {
  it('creates the super admin role, its permissions, the admin and an audit entry', async () => {
    const result = await bootstrapFirstAdmin(input);
    expect(result.created).toBe(true);

    const role = await RoleModel.findOne({ name: SUPER_ADMIN_ROLE }).lean();
    expect(role).toMatchObject({ isSystem: true });
    if (!role) throw new Error('role missing');
    const granted = await RolePermissionModel.find({ roleId: role._id }).lean();
    expect(granted.map((row) => row.permissionKey).sort()).toEqual([...PERMISSIONS].sort());

    const admin = await AdminModel.findById(result.adminId).select('+passwordHash').lean();
    expect(admin).toMatchObject({
      name: 'Asha Patel',
      email: 'asha@dailyride.test',
      isActive: true,
      mustChangePassword: true,
    });
    expect(String(admin?.roleId)).toBe(String(role._id));
    expect(admin?.passwordHash).toMatch(/^scrypt\$/);
    expect(await verifyPassword(PASSWORD, admin?.passwordHash ?? '')).toBe(true);

    const audit = await AuditLogModel.find().lean();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorType: 'system',
      actorId: 'bootstrap',
      action: 'admin.bootstrap',
      entity: 'admin',
      entityId: result.adminId,
      newValue: { email: 'asha@dailyride.test', role: 'super_admin', mustChangePassword: true },
    });
  });

  it('never stores or returns the plain password, and the hash is not in the audit trail', async () => {
    const result = await bootstrapFirstAdmin(input);
    expect(result).toEqual({ created: true, adminId: expect.any(String) as string });
    const dump = await dumpDatabase();
    expect(dump).not.toContain(PASSWORD);
    const audit = JSON.stringify(await AuditLogModel.find().lean());
    expect(audit).not.toContain('scrypt$');
  });

  it('hides the hash from default queries and from serialisation', async () => {
    const { adminId } = await bootstrapFirstAdmin(input);
    const plain = await AdminModel.findById(adminId);
    expect(plain?.passwordHash).toBeUndefined();

    const selected = await AdminModel.findById(adminId).select('+passwordHash');
    expect(selected?.passwordHash).toMatch(/^scrypt\$/);
    const json = JSON.stringify(selected?.toJSON());
    expect(json).not.toContain('passwordHash');
    expect(json).not.toContain('scrypt$');
    expect(JSON.parse(json)).toMatchObject({ id: adminId, email: 'asha@dailyride.test' });
  });

  it('normalises the email to lowercase', async () => {
    const { adminId } = await bootstrapFirstAdmin({ ...input, email: '  Asha@DailyRide.Test ' });
    expect((await AdminModel.findById(adminId))?.email).toBe('asha@dailyride.test');
  });

  it('does nothing when a super admin already exists, and never resets the password', async () => {
    const first = await bootstrapFirstAdmin(input);
    const before = await AdminModel.findById(first.adminId).select('+passwordHash').lean();

    const second = await bootstrapFirstAdmin({
      name: 'Someone Else',
      email: 'attacker@example.test',
      password: 'a-completely-different-password-9',
    });

    expect(second).toEqual({ created: false, adminId: first.adminId });
    expect(await AdminModel.countDocuments()).toBe(1);
    expect(await AuditLogModel.countDocuments()).toBe(1);
    const after = await AdminModel.findById(first.adminId).select('+passwordHash').lean();
    expect(after?.passwordHash).toBe(before?.passwordHash);
    expect(after?.email).toBe('asha@dailyride.test');
  });

  it('creates exactly one admin when several bootstraps run at the same time', async () => {
    const results = await Promise.all(
      ['a', 'b', 'c'].map((tag) =>
        bootstrapFirstAdmin({
          name: `Admin ${tag}`,
          email: `${tag}@dailyride.test`,
          password: PASSWORD,
        }),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.adminId)).size).toBe(1);
    expect(await AdminModel.countDocuments()).toBe(1);
    expect(await AuditLogModel.countDocuments()).toBe(1);
  });

  it.each([
    ['too short', 'Sh0rt!pass'],
    ['too common', 'Password12345'],
    ['repetitive', 'aaaaaaaaaaaaaa'],
    ['contains the email name', 'asha-secret-pass-1'],
  ])('rejects a weak password (%s) before writing anything', async (_why, password) => {
    await expect(bootstrapFirstAdmin({ ...input, password })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(await RoleModel.countDocuments()).toBe(0);
    expect(await AdminModel.countDocuments()).toBe(0);
    expect(await AuditLogModel.countDocuments()).toBe(0);
  });

  it('rejects an invalid email or a missing name', async () => {
    await expect(bootstrapFirstAdmin({ ...input, email: 'not-an-email' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(bootstrapFirstAdmin({ ...input, name: '   ' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(await AdminModel.countDocuments()).toBe(0);
  });

  it('creates no admin if the audit entry cannot be written (one transaction)', async () => {
    const spy = jest.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(bootstrapFirstAdmin(input)).rejects.toThrow('audit down');
    } finally {
      spy.mockRestore();
    }
    expect(await AdminModel.countDocuments()).toBe(0);
    // The attempt can simply be repeated.
    expect((await bootstrapFirstAdmin(input)).created).toBe(true);
  });
});

describe('syncSuperAdminRole', () => {
  it('restores a permission that went missing and is idempotent', async () => {
    const roleId = await syncSuperAdminRole();
    await RolePermissionModel.deleteOne({ roleId, permissionKey: 'wallets.adjust' });
    expect(await RolePermissionModel.countDocuments({ roleId })).toBe(PERMISSIONS.length - 1);

    await syncSuperAdminRole();
    await syncSuperAdminRole();
    expect(await RolePermissionModel.countDocuments({ roleId })).toBe(PERMISSIONS.length);
    expect(await RoleModel.countDocuments({ name: SUPER_ADMIN_ROLE })).toBe(1);
  });

  it('survives concurrent runs without duplicates', async () => {
    await Promise.all([syncSuperAdminRole(), syncSuperAdminRole(), syncSuperAdminRole()]);
    expect(await RoleModel.countDocuments({ name: SUPER_ADMIN_ROLE })).toBe(1);
    expect(await RolePermissionModel.countDocuments()).toBe(PERMISSIONS.length);
  });

  it('the database refuses an unknown permission key and a duplicate grant', async () => {
    const roleId = await syncSuperAdminRole();
    await expect(
      RolePermissionModel.create({ roleId, permissionKey: 'drivers.delete' }),
    ).rejects.toThrow(/known permission/);
    await expect(
      mongoose.connection
        .collection('rolePermissions')
        .insertOne({ roleId, permissionKey: 'audit.read' }),
    ).rejects.toMatchObject({ code: 11000 });
  });
});

describe('loadAdminPrincipal', () => {
  async function adminWithRole(name: string, permissions: string[], overrides: object = {}) {
    const role = await RoleModel.create({ name, isSystem: false });
    await mongoose.connection
      .collection('rolePermissions')
      .insertMany(permissions.map((permissionKey) => ({ roleId: role._id, permissionKey })));
    const admin = await AdminModel.create({
      name,
      email: `${name}@dailyride.test`,
      passwordHash: 'scrypt$x',
      roleId: role._id,
      ...overrides,
    });
    return { role, admin };
  }

  it('gives the super admin every permission', async () => {
    const { adminId } = await bootstrapFirstAdmin(input);
    const principal = await loadAdminPrincipal(adminId);
    expect(principal?.kind).toBe('admin');
    expect([...(principal?.permissions ?? [])].sort()).toEqual([...PERMISSIONS].sort());
  });

  it('gives a limited role exactly its permissions', async () => {
    const { admin } = await adminWithRole('support_agent', ['support.read', 'support.manage']);
    const principal = await loadAdminPrincipal(String(admin._id));
    expect([...(principal?.permissions ?? [])].sort()).toEqual(['support.manage', 'support.read']);
  });

  it('ignores stored keys that are no longer in the catalog', async () => {
    const { admin } = await adminWithRole('legacy', [
      'audit.read',
      'drivers.delete',
      'removed.thing',
    ]);
    const principal = await loadAdminPrincipal(String(admin._id));
    expect([...(principal?.permissions ?? [])]).toEqual(['audit.read']);
  });

  it('returns null for a deactivated admin, a role-less admin and unknown or malformed ids', async () => {
    const { admin: inactive } = await adminWithRole('inactive', ['audit.read'], {
      isActive: false,
    });
    expect(await loadAdminPrincipal(String(inactive._id))).toBeNull();

    const { admin, role } = await adminWithRole('orphan', ['audit.read']);
    await RoleModel.deleteOne({ _id: role._id });
    expect(await loadAdminPrincipal(String(admin._id))).toBeNull();

    expect(await loadAdminPrincipal('507f1f77bcf86cd799439011')).toBeNull();
    for (const bad of ['', 'nope', '{"$gt":""}']) expect(await loadAdminPrincipal(bad)).toBeNull();
  });

  it('picks up a permission change on the next load (no stale grants)', async () => {
    const { admin, role } = await adminWithRole('shifting', ['audit.read']);
    expect((await loadAdminPrincipal(String(admin._id)))?.permissions.has('reports.read')).toBe(
      false,
    );
    await mongoose.connection
      .collection('rolePermissions')
      .insertOne({ roleId: role._id, permissionKey: 'reports.read' });
    expect((await loadAdminPrincipal(String(admin._id)))?.permissions.has('reports.read')).toBe(
      true,
    );
  });
});

describe('RBAC and audit over HTTP', () => {
  /** Stand-in for the real authentication middleware: trusts the X-Admin-Id header, then loads the admin. */
  function buildApp() {
    const app = express();
    app.set('trust proxy', 0);
    app.use(requestContext);
    app.use(express.json());
    app.use(async (req, _res, next) => {
      const adminId = req.header('x-admin-id');
      const principal = adminId ? await loadAdminPrincipal(adminId) : null;
      if (principal) req.auth = principal;
      next();
    });
    app.use(actorContext);
    app.put(
      '/admin/settings/commission',
      requirePermission('settings.manage'),
      async (req, res) => {
        await recordAudit({
          action: 'settings.update',
          entity: 'appSettings',
          entityId: 'commissionPercent',
          oldValue: { value: 5, apiKey: 'old-key' },
          newValue: { value: (req.body as { value: number }).value, apiKey: 'new-key' },
        });
        res.json({ success: true });
      },
    );
    app.use(errorHandler);
    return app;
  }

  async function seedAdmins() {
    const { adminId: superId } = await bootstrapFirstAdmin(input);
    const role = await RoleModel.create({ name: 'viewer', isSystem: false });
    await mongoose.connection
      .collection('rolePermissions')
      .insertOne({ roleId: role._id, permissionKey: 'dashboard.view' });
    const viewer = await AdminModel.create({
      name: 'Viewer',
      email: 'viewer@dailyride.test',
      passwordHash: 'scrypt$x',
      roleId: role._id,
    });
    return { superId, viewerId: String(viewer._id) };
  }

  it('lets an admin with the permission act, and records who did it', async () => {
    const { superId } = await seedAdmins();
    const res = await request(buildApp())
      .put('/admin/settings/commission')
      .set('X-Admin-Id', superId)
      .set('X-Request-Id', 'rbac-request-0001')
      .send({ value: 7 });
    expect(res.status).toBe(200);

    const entry = await AuditLogModel.findOne({ action: 'settings.update' }).lean();
    expect(entry).toMatchObject({
      actorType: 'admin',
      actorId: superId,
      entity: 'appSettings',
      entityId: 'commissionPercent',
      requestId: 'rbac-request-0001',
      oldValue: { value: 5, apiKey: '[REDACTED]' },
      newValue: { value: 7, apiKey: '[REDACTED]' },
    });
    expect(entry?.ip).toEqual(expect.any(String));
  });

  it('refuses an admin without the permission (403) and records nothing', async () => {
    const { viewerId } = await seedAdmins();
    const res = await request(buildApp())
      .put('/admin/settings/commission')
      .set('X-Admin-Id', viewerId)
      .send({ value: 99 });
    expect(res.status).toBe(403);
    expect(await AuditLogModel.countDocuments({ action: 'settings.update' })).toBe(0);
  });

  it('refuses anonymous callers, unknown admins and deactivated admins with 401', async () => {
    const { viewerId } = await seedAdmins();
    const app = buildApp();
    expect((await request(app).put('/admin/settings/commission').send({ value: 1 })).status).toBe(
      401,
    );
    expect(
      (
        await request(app)
          .put('/admin/settings/commission')
          .set('X-Admin-Id', 'nope')
          .send({ value: 1 })
      ).status,
    ).toBe(401);

    await AdminModel.updateOne({ _id: viewerId }, { $set: { isActive: false } });
    expect(
      (
        await request(app)
          .put('/admin/settings/commission')
          .set('X-Admin-Id', viewerId)
          .send({ value: 1 })
      ).status,
    ).toBe(401);
  });

  it('a deactivated super admin loses access on the very next request', async () => {
    const { superId } = await seedAdmins();
    const app = buildApp();
    const call = () =>
      request(app).put('/admin/settings/commission').set('X-Admin-Id', superId).send({ value: 6 });
    expect((await call()).status).toBe(200);
    await AdminModel.updateOne({ _id: superId }, { $set: { isActive: false } });
    expect((await call()).status).toBe(401);
  });
});

describe('the audit log is append-only in the database', () => {
  it('refuses updates and deletes', async () => {
    await bootstrapFirstAdmin(input);
    await expect(
      AuditLogModel.updateMany({}, { $set: { action: 'tampered.entry' } }),
    ).rejects.toThrow(/append-only/);
    await expect(AuditLogModel.deleteMany({})).rejects.toThrow(/append-only/);
    expect(await AuditLogModel.countDocuments({ action: 'admin.bootstrap' })).toBe(1);
  });
});

describe('the seed:admin command', () => {
  const cliDb = `${testDb.name}_seed`;
  const base = { ...process.env, NODE_ENV: 'test', MONGODB_DB_NAME: cliDb };

  const run = (script: string, args: string[], env: Record<string, string | undefined>) => {
    assertSafeTestDatabase(cliDb);
    return spawnSync(process.execPath, ['--use-system-ca', '--import', 'tsx', script, ...args], {
      env: { ...base, ...env },
      encoding: 'utf8',
      timeout: 90_000,
    });
  };
  const seed = (env: Record<string, string | undefined>, args: string[] = []) =>
    run('tools/seed-admin.ts', args, env);
  const good = { ADMIN_SEED_EMAIL: 'root@dailyride.test', ADMIN_SEED_PASSWORD: PASSWORD };

  afterAll(async () => {
    assertSafeTestDatabase(cliDb);
    await mongoose.connection.getClient().db(cliDb).dropDatabase();
  });

  it('exits 2 and explains itself when the environment variables are missing', () => {
    // Empty strings, not undefined: loadDotEnv() fills unset variables from a developer's .env.
    const result = seed({ ADMIN_SEED_EMAIL: '', ADMIN_SEED_PASSWORD: '' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('ADMIN_SEED_EMAIL and ADMIN_SEED_PASSWORD must be set');
  });

  it('refuses to run before the indexes exist', () => {
    const result = seed(good);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('db:indexes');
  });

  it('rejects a weak password without echoing it', () => {
    run('tools/db-indexes.ts', ['apply'], {});
    const result = seed({ ...good, ADMIN_SEED_PASSWORD: 'Password12345' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Password is too weak');
    expect(result.stdout + result.stderr).not.toContain('Password12345');
  });

  it('creates the first admin, prints no secret, and does nothing the second time', () => {
    const first = seed(good);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Created super admin');
    expect(first.stdout + first.stderr).not.toContain(PASSWORD);

    const second = seed({ ...good, ADMIN_SEED_EMAIL: 'other@dailyride.test' });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('already exists');
    expect(second.stdout + second.stderr).not.toContain(PASSWORD);
  });
});
