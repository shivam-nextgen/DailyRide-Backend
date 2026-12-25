import { Types } from 'mongoose';
import {
  listAuditLogsQuerySchema,
  sanitizeAdminAuditLog,
} from '../../../src/modules/admin/admin-ops.routes.js';

describe('T9: admin audit log query validation & sanitization', () => {
  it('accepts valid filter params and enforces pagination defaults and ceilings', () => {
    expect(listAuditLogsQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(
      listAuditLogsQuerySchema.parse({
        entity: 'documentType',
        entity_id: '507f1f77bcf86cd799439011',
        action: 'document_type.updated',
        actor_type: 'admin',
        page: '2',
        limit: '50',
      }),
    ).toEqual({
      entity: 'documentType',
      entity_id: '507f1f77bcf86cd799439011',
      action: 'document_type.updated',
      actor_type: 'admin',
      page: 2,
      limit: 50,
    });
    expect(listAuditLogsQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
    expect(listAuditLogsQuerySchema.safeParse({ actor_type: 'robot' }).success).toBe(false);
    expect(listAuditLogsQuerySchema.safeParse({ extra: '1' }).success).toBe(false);
  });

  it('redacts sensitive fields defensively when serializing audit entries', () => {
    const id = new Types.ObjectId();
    const view = sanitizeAdminAuditLog({
      _id: id,
      actorType: 'admin',
      actorId: 'admin-1',
      action: 'driver.kyc_viewed',
      entity: 'driver_profile',
      entityId: 'profile-1',
      newValue: {
        driverId: 'driver-1',
        aadhaar: '123456789012',
        frontUrl: 'https://private.r2/signed',
      },
      createdAt: new Date('2030-06-01T10:00:00.000Z'),
    });

    expect(view.id).toBe(id.toHexString());
    expect(view.createdAt).toBe('2030-06-01T10:00:00.000Z');
    expect(view.newValue).toEqual({
      driverId: 'driver-1',
      aadhaar: '[REDACTED]',
      frontUrl: '[REDACTED]',
    });
  });
});
