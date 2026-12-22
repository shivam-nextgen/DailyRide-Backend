# Daily Ride Backup, PITR & Restore Runbook (H06)

> **Status:** Runbook documented. **Live restore drill evidence is PENDING** (cannot be executed inside the sandbox — must be run against a staging/production MongoDB replica set before go-live in `I09`).

## 1. Recovery Objectives (Targets)

| Component                                       | Backup Strategy                                                                           | Retention                                        | Target RPO                                                            | Target RTO    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------- | ------------- |
| MongoDB (Replica Set — primary source of truth) | Continuous Cloud Backup with Point-in-Time Recovery (PITR) + daily snapshots              | PITR: 7 days, Daily: 30 days, Monthly: 12 months | <= 5 minutes                                                          | <= 30 minutes |
| Redis 7 (`--appendonly yes`)                    | AOF persistence for BullMQ durability + ephemeral cache/hot GPS rehydration               | Local/managed AOF                                | N/A for cache/GPS; BullMQ outbox replayed from MongoDB `outboxEvents` | <= 10 minutes |
| Cloudflare R2 (KYC docs & CSV exports)          | Private bucket, versioning enabled on `kyc/`, lifecycle expiration on `exports/` (7 days) | KYC per legal retention; Exports: 7 days         | <= 1 hour                                                             | <= 30 minutes |

## 2. Production MongoDB Backup Configuration (Atlas Recommended)

1. Deploy a **3-node Replica Set** (minimum M10+ for production; enables multi-document transactions and continuous backup).
2. Enable **Continuous Cloud Backup** with **Point-in-Time Restore (PITR)** window >= 7 days.
3. Enable encryption at rest (KMS-managed key) and restrict snapshot restore permissions to Break-Glass / SRE admin roles with MFA.
4. Configure cross-region snapshot copy for disaster recovery before multi-city expansion.

## 3. Local / Self-Hosted Backup & Restore Drill Procedure

The local stack (`docker-compose.yml`) runs `mongo:8.0` as replica set `rs0` on `127.0.0.1:27018`.

### Take a consistent snapshot (with oplog)

```bash
mongodump \
  --uri="mongodb://127.0.0.1:27018/dailyride?replicaSet=rs0" \
  --oplog \
  --gzip \
  --archive="./backups/dailyride-$(date -u +%Y%m%dT%H%M%SZ).archive.gz"
```

### Restore to an isolated drill database / cluster (never overwrite live prod blindly)

```bash
mongorestore \
  --uri="<DRILL_MONGODB_URI>" \
  --oplogReplay \
  --gzip \
  --archive="./backups/<ARCHIVE_NAME>.archive.gz"
```

## 4. Mandatory Post-Restore Verification Checklist

Run these checks before pointing application traffic at the restored database:

1. **Replica set health:** Confirm writable primary (`db.hello().isWritablePrimary === true`).
2. **Schema & indexes:** Run `npm run db:indexes:verify` (all migrations `v1`–`v18` must match).
3. **Financial & capacity consistency (H03):** Run the 5-domain reconciliation runner (`wallet_ledger`, `wallet_holds`, `segment_capacity`, `payments`, `payouts`) against the restored DB and confirm `totalDiscrepancies === 0`.
4. **Outbox replay:** Identify any `outboxEvents` with `status: 'pending'` created before the restore timestamp and replay safely (dedupe keys prevent duplicate notifications/credits).
5. **Smoke checks:** Hit `GET /health/ready`, verify admin login, verify one wallet balance read, and check recent ride/booking lookup counts.
6. **Cleanup:** Destroy the temporary drill database/cluster once evidence is recorded.

## 5. Restore Drill Evidence Log

| Drill Date (UTC) | Environment | Backup Type / Timestamp  | Measured RTO | Measured RPO | `db:indexes:verify` | H03 Reconciliation | Signed Off By |
| ---------------- | ----------- | ------------------------ | ------------ | ------------ | ------------------- | ------------------ | ------------- |
| _PENDING_        | staging     | _Atlas PITR / mongodump_ | _TBD_        | _TBD_        | _TBD_               | _TBD_              | _TBD_         |
