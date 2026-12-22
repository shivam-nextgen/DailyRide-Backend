import type { ObjectStorage } from '../../../src/services/storage/object-storage.js';
import type { Permission } from '../../../src/modules/admin/permissions.js';
import {
  createExportService,
  escapeCsvCell,
  MAX_EXPORT_RANGE_DAYS,
  type ExportJobRecord,
} from '../../../src/modules/reports/export.service.js';

function createMemoryStorage() {
  const objects = new Map<string, Buffer>();
  const storage: ObjectStorage = {
    name: 'memory',
    put: ({ key, body }) => {
      objects.set(key, body);
      return Promise.resolve();
    },
    exists: (key) => Promise.resolve(objects.has(key)),
    getSignedUrl: (key, opts) =>
      Promise.resolve(`https://signed.local/${key}?ttl=${String(opts?.ttlSeconds ?? 300)}`),
    delete: (key) => {
      objects.delete(key);
      return Promise.resolve();
    },
  };
  return { objects, storage };
}

function createMemoryStore() {
  const jobs = new Map<string, ExportJobRecord>();
  return {
    create: (r: ExportJobRecord) => {
      jobs.set(r.id, { ...r });
      return Promise.resolve({ ...r });
    },
    findById: (id: string) => {
      const f = jobs.get(id);
      return Promise.resolve(f ? { ...f } : null);
    },
    save: (r: ExportJobRecord) => {
      jobs.set(r.id, { ...r });
      return Promise.resolve({ ...r });
    },
  };
}

describe('Reports & bounded async exports (H04)', () => {
  const from = new Date('2026-12-01T00:00:00.000Z');
  const to = new Date('2026-12-10T00:00:00.000Z');

  it('neutralizes CSV formula injection and strips private PII/secret columns', async () => {
    expect(escapeCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(escapeCsvCell('+cmd|calc')).toBe("'+cmd|calc");
    expect(escapeCsvCell('Surat, GJ')).toBe('"Surat, GJ"');

    const { objects, storage } = createMemoryStorage();
    const service = createExportService({
      store: createMemoryStore(),
      storage,
      loader: {
        loadRows: () =>
          Promise.resolve([
            {
              bookingCode: '=BK-1',
              rideId: 'r-1',
              status: 'completed',
              paymentStatus: 'paid',
              seats: 1,
              farePaise: 5000,
              commissionPaise: 250,
              driverEarningPaise: 4750,
              createdAt: new Date('2026-12-05T08:00:00.000Z'),
              // Sensitive fields that MUST NOT appear in exported CSV.
              rideOtpHash: 'secret-otp-hash',
              mobile: '+919876543210',
              email: 'passenger@example.com',
              bankAccountNumber: '123456789012',
            },
          ]),
      },
    });

    const perms = new Set<Permission>(['reports.export', 'bookings.read']);
    const job = await service.requestExport({
      adminId: 'admin-1',
      permissions: perms,
      reportType: 'bookings',
      from,
      to,
    });
    const done = await service.processExportJob(job.id);
    expect(done.status).toBe('completed');
    expect(done.rowCount).toBe(1);

    const csv = objects.get(done.objectKey!)!.toString('utf8');
    expect(csv).toContain("'=BK-1");
    expect(csv).not.toContain('secret-otp-hash');
    expect(csv).not.toContain('+919876543210');
    expect(csv).not.toContain('passenger@example.com');
    expect(csv).not.toContain('123456789012');

    // Requesting admin gets short-lived signed URL.
    const link = await service.getDownloadUrl({
      exportId: job.id,
      adminId: 'admin-1',
      permissions: perms,
    });
    expect(link.url).toContain('ttl=300');
    expect(link.expiresInSeconds).toBe(300);

    // Different admin cannot download (uniform 404).
    await expect(
      service.getDownloadUrl({
        exportId: job.id,
        adminId: 'admin-2',
        permissions: perms,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('enforces role-scoped permissions, max date range, and large-export row cap', async () => {
    const { storage, objects } = createMemoryStorage();
    const service = createExportService({
      store: createMemoryStore(),
      storage,
      maxRows: 3,
      loader: {
        loadRows: () =>
          Promise.resolve([
            { paymentId: 'p1', status: 'captured', amountPaise: 100, currency: 'INR' },
            { paymentId: 'p2', status: 'captured', amountPaise: 100, currency: 'INR' },
            { paymentId: 'p3', status: 'captured', amountPaise: 100, currency: 'INR' },
            { paymentId: 'p4', status: 'captured', amountPaise: 100, currency: 'INR' },
          ]),
      },
    });

    // Having reports.export WITHOUT payments.read is denied.
    await expect(
      service.requestExport({
        adminId: 'admin-1',
        permissions: new Set<Permission>(['reports.export', 'rides.read']),
        reportType: 'payments',
        from,
        to,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    const perms = new Set<Permission>(['reports.export', 'payments.read']);
    // Date range exceeding 90 days rejected.
    const tooFar = new Date(from.getTime() + (MAX_EXPORT_RANGE_DAYS + 1) * 24 * 3600 * 1_000);
    await expect(
      service.requestExport({
        adminId: 'admin-1',
        permissions: perms,
        reportType: 'payments',
        from,
        to: tooFar,
      }),
    ).rejects.toMatchObject({ statusCode: 422 });

    // Oversized export fails cleanly without uploading a truncated/huge file.
    const job = await service.requestExport({
      adminId: 'admin-1',
      permissions: perms,
      reportType: 'payments',
      from,
      to,
    });
    await expect(service.processExportJob(job.id)).rejects.toMatchObject({ statusCode: 422 });
    expect(objects.size).toBe(0);
  });
});
