# Daily Ride Security Hardening Checklist (H07)

## 1. Automated CI Security Checks

- Added `security` job in `.github/workflows/ci.yml` running:
  - `npm audit --omit=dev --audit-level=high`
  - Committed `.env` guard (`! git ls-files --error-unmatch .env`)
- **Pending live/network execution (cannot run inside offline sandbox):**
  - Run `npm audit --omit=dev --audit-level=high` in CI/local with network access.
  - Add Gitleaks / secret scanning & container image scan (Trivy) once Dockerfile is finalized in `I07`.
  - Enable GitHub CodeQL / SAST on `main`.

## 2. Admin MFA Policy

- Implemented RFC 6238 TOTP & production enforcement helpers in `src/modules/admin/mfa-policy.ts`.
- Production rule: `isAdminMfaRequired('production') === true` — admins must have MFA enabled and verified in-session before accessing privileged admin operations.
- Existing admin protections already enforced:
  - Short-lived admin JWT (`ADMIN_ACCESS_TTL`, default `30m`), no refresh tokens.
  - `tokenVersion` revocation check on every admin request.
  - Distinct secrets required in production (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `ADMIN_JWT_SECRET`, `OTP_HASH_SECRET`).

## 3. HTTP, CORS, Proxy & Rate-Limit Review

- `Helmet` enabled globally (`src/middlewares/security.ts`).
- Strict CORS origin allowlist with `credentials: true`; never uses wildcard `*`.
- `TRUST_PROXY` must be set explicitly in production (`src/config/env.ts`).
- Redis-backed fail-closed `createRouteLimit` (503 when store down) active on OTP send/verify, refresh, Maps, and KYC document uploads.
- **Follow-up before I02/I09:** Add Redis-backed per-user/IP `createRouteLimit` policies to booking create, wallet top-up create-order, payout requests, support ticket creation, and SOS trigger endpoints.

## 4. Upload & Export Controls

- KYC documents (`C07`) and support attachments (`G09`): strict MIME allowlist, size limits (5 MB), private bucket storage, prefix ownership checks, and `..` traversal rejection.
- **Follow-up before production:** Replace `NoopMalwareScanner` with a real antivirus scanner (ClamAV / cloud scan service).
- CSV exports (`H04`): allowlisted columns, 90-day / 50k-row bounds, formula-injection neutralization, owner-only short-lived signed URLs.

## 5. Static Pattern Scan (Local Snapshot)

- Verified zero occurrences of `rejectUnauthorized: false`, `new Function`, hardcoded private keys, or `rzp_live_` secrets under `src/`.
- Only `.eval(...)` match in `src/` is Redis Lua script execution in `src/services/rate-limiter.ts`.
