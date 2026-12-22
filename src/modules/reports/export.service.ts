import { randomBytes } from 'node:crypto';
import { AppError } from '../../errors/app-error.js';
import type { ObjectStorage } from '../../services/storage/object-storage.js';
import type { Permission } from '../admin/permissions.js';

export const MAX_EXPORT_RANGE_DAYS = 90;
export const MAX_EXPORT_RANGE_MS = MAX_EXPORT_RANGE_DAYS * 24 * 3600 * 1_000;
export const MAX_EXPORT_ROWS = 50_000;
export const DEFAULT_EXPORT_SIGNED_URL_TTL_SECONDS = 300;

export const REPORT_TYPES = ['rides', 'bookings', 'payments', 'payouts'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

export type ExportStatus = 'pending' | 'processing' | 'completed' | 'failed';

/**
 * Each export type requires `reports.export` PLUS the underlying domain read permission so a
 * support/finance admin cannot export datasets outside their role scope.
 */
export const EXPORT_REQUIRED_PERMISSIONS: Readonly<Record<ReportType, readonly Permission[]>> = {
  rides: ['reports.export', 'rides.read'],
  bookings: ['reports.export', 'bookings.read'],
  payments: ['reports.export', 'payments.read'],
  payouts: ['reports.export', 'payouts.read'],
};

/**
 * Strict per-report column allowlists. Sensitive fields (passwords, OTP hashes, raw mobiles,
 * emails, bank account numbers, webhook secrets) can never leak even if a query returned them.
 */
export const REPORT_ALLOWED_COLUMNS: Readonly<Record<ReportType, readonly string[]>> = {
  rides: ['rideId', 'cityCode', 'vehicleTypeCode', 'status', 'departureAt', 'seats'],
  bookings: [
    'bookingCode',
    'rideId',
    'status',
    'paymentStatus',
    'seats',
    'farePaise',
    'commissionPaise',
    'driverEarningPaise',
    'createdAt',
  ],
  payments: ['paymentId', 'status', 'amountPaise', 'currency', 'createdAt'],
  payouts: ['payoutId', 'status', 'amountPaise', 'method', 'createdAt', 'paidAt'],
};

export interface ExportJobRecord {
  id: string;
  requestedByAdminId: string;
  reportType: ReportType;
  from: Date;
  to: Date;
  status: ExportStatus;
  rowCount: number;
  objectKey?: string | undefined;
  errorMessage?: string | undefined;
  createdAt: Date;
  completedAt?: Date | undefined;
}

export interface RequestExportInput {
  adminId: string;
  permissions: ReadonlySet<Permission>;
  reportType: ReportType;
  from: Date;
  to: Date;
}

export interface ExportJobStore {
  create(record: ExportJobRecord): Promise<ExportJobRecord>;
  findById(exportId: string): Promise<ExportJobRecord | null>;
  save(record: ExportJobRecord): Promise<ExportJobRecord>;
}

export interface ExportDataLoader {
  loadRows(
    reportType: ReportType,
    range: { from: Date; to: Date },
    maxRows: number,
  ): Promise<Record<string, unknown>[]>;
}

/**
 * Escapes a single CSV field per RFC 4180 and neutralizes spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, `\t`, `\r`) so exported CSVs open safely in Excel/Sheets.
 */
export function escapeCsvCell(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) {
    text = '';
  } else if (value instanceof Date) {
    text = value.toISOString();
  } else if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    text = String(value);
  } else {
    text = '';
  }

  if (
    text.length > 0 &&
    (text[0] === '=' ||
      text[0] === '+' ||
      text[0] === '-' ||
      text[0] === '@' ||
      text[0] === '\t' ||
      text[0] === '\r')
  ) {
    text = `'${text}`;
  }

  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function serializeAllowlistedCsv(
  reportType: ReportType,
  rows: readonly Record<string, unknown>[],
): string {
  const columns = REPORT_ALLOWED_COLUMNS[reportType];
  const lines: string[] = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map((col) => escapeCsvCell(row[col])).join(','));
  }
  return lines.join('\n');
}

export function assertExportPermission(
  reportType: ReportType,
  permissions: ReadonlySet<Permission>,
): void {
  const required = EXPORT_REQUIRED_PERMISSIONS[reportType];
  if (!required.every((perm) => permissions.has(perm))) {
    throw new AppError('FORBIDDEN', 'You do not have permission to perform this action');
  }
}

export function createExportService(deps: {
  store: ExportJobStore;
  loader: ExportDataLoader;
  storage: ObjectStorage;
  maxRows?: number;
  signedUrlTtlSeconds?: number;
  clock?: () => Date;
}) {
  const maxRows = deps.maxRows ?? MAX_EXPORT_ROWS;
  const signedUrlTtlSeconds = deps.signedUrlTtlSeconds ?? DEFAULT_EXPORT_SIGNED_URL_TTL_SECONDS;
  const now = deps.clock ?? (() => new Date());

  return {
    async requestExport(input: RequestExportInput): Promise<ExportJobRecord> {
      assertExportPermission(input.reportType, input.permissions);
      const fromMs = input.from.getTime();
      const toMs = input.to.getTime();
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
        throw new AppError('VALIDATION_ERROR', 'Export date range is invalid');
      }
      if (toMs - fromMs > MAX_EXPORT_RANGE_MS) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Export date range cannot exceed ${String(MAX_EXPORT_RANGE_DAYS)} days`,
        );
      }

      const record: ExportJobRecord = {
        id: randomBytes(12).toString('hex'),
        requestedByAdminId: input.adminId,
        reportType: input.reportType,
        from: input.from,
        to: input.to,
        status: 'pending',
        rowCount: 0,
        createdAt: now(),
      };
      return deps.store.create(record);
    },

    async processExportJob(exportId: string): Promise<ExportJobRecord> {
      const record = await deps.store.findById(exportId);
      if (!record) throw new AppError('NOT_FOUND', 'Export job not found');
      if (record.status === 'completed') return record;

      record.status = 'processing';
      await deps.store.save(record);

      try {
        // Ask loader for maxRows + 1 to detect oversized exports cleanly without buffering millions of rows.
        const rows = await deps.loader.loadRows(
          record.reportType,
          { from: record.from, to: record.to },
          maxRows + 1,
        );
        if (rows.length > maxRows) {
          throw new AppError(
            'VALIDATION_ERROR',
            `Export exceeds maximum limit of ${String(maxRows)} rows; narrow the date range`,
          );
        }

        const csv = serializeAllowlistedCsv(record.reportType, rows);
        const objectKey = `exports/${record.requestedByAdminId}/${record.id}.csv`;
        await deps.storage.put({
          key: objectKey,
          body: Buffer.from(csv, 'utf8'),
          contentType: 'text/csv; charset=utf-8',
        });

        record.status = 'completed';
        record.rowCount = rows.length;
        record.objectKey = objectKey;
        record.completedAt = now();
        return deps.store.save(record);
      } catch (err) {
        record.status = 'failed';
        record.errorMessage = err instanceof Error ? err.message.slice(0, 300) : 'Export failed';
        await deps.store.save(record);
        throw err;
      }
    },

    async getDownloadUrl(input: {
      exportId: string;
      adminId: string;
      permissions: ReadonlySet<Permission>;
    }): Promise<{ url: string; expiresInSeconds: number; rowCount: number }> {
      const record = await deps.store.findById(input.exportId);
      // Uniform 404 prevents another admin from probing or downloading someone else's export.
      if (!record || record.requestedByAdminId !== input.adminId) {
        throw new AppError('NOT_FOUND', 'Export job not found');
      }
      assertExportPermission(record.reportType, input.permissions);
      if (record.status !== 'completed' || !record.objectKey) {
        throw new AppError('CONFLICT', 'Export file is not ready for download');
      }
      const url = await deps.storage.getSignedUrl(record.objectKey, {
        ttlSeconds: signedUrlTtlSeconds,
      });
      return { url, expiresInSeconds: signedUrlTtlSeconds, rowCount: record.rowCount };
    },
  };
}
