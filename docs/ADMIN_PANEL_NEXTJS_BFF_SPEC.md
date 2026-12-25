# Daily Ride Admin Panel — Next.js (App Router) + BFF Master Spec

> **How to use this document:** Drop this file directly into your new Next.js Admin Panel repository and give it to Antigravity (or any coding agent) as the single source of truth. Every endpoint, response shape, pagination format, and security rule below is verified against the live **Daily Ride Backend** (`113` OpenAPI routes, `50` implemented `/admin/*` endpoints).

---

## 1. Architecture Overview (Why BFF?)

```text
┌───────────────────────────┐
│   Admin Browser (Client)  │  • Never sees raw JWT (no localStorage!)
│   React 19 + TanStack Q   │  • Calls ONLY same-origin /api/* routes
│   shadcn/ui + Leaflet     │  • Zero browser CORS issues
└─────────────┬─────────────┘
              │ Cookie: dr_admin_token (httpOnly, sameSite=lax, secure in prod)
              ▼
┌──────────────────────────────────────────────────────────┐
│     Next.js 15+ App Router — BFF (Backend for Frontend)  │
│  • src/middleware.ts         (auth + mustChangePassword) │
│  • /api/auth/login           (sets httpOnly cookies)     │
│  • /api/auth/change-password (rotates JWT cookie)        │
│  • /api/auth/logout          (clears cookies)            │
│  • /api/auth/me              (safe profile, no token!)   │
│  • /api/backend/[...path]    (strict /admin/* proxy)     │
└─────────────┬────────────────────────────────────────────┘
              │ Server-to-Server HTTPS (Authorization: Bearer <jwt>, X-Request-Id)
              ▼
┌──────────────────────────────────────────────────────────┐
│   Daily Ride Backend (Render)                            │
│   BACKEND_API_BASE_URL=https://dailyride-backend...      │
│   OpenAPI Contract: <ORIGIN>/docs.json                   │
└──────────────────────────────────────────────────────────┘
```

### Key Benefits

- **Zero XSS token theft:** Short-lived admin JWT (`30m` default, **no refresh token**) lives strictly inside an `httpOnly` cookie.
- **Zero CORS configuration issues:** Browser talks only to the Next.js same-origin server.
- **Centralized error normalization & request tracing:** Every proxied request carries `X-Request-Id` and handles `401` session expiration, `403` permission errors, and `502`/`504` upstream failures uniformly.
- **Server-only backend URL:** `BACKEND_API_BASE_URL` is never exposed to the client JS bundle.

---

## 2. Tech Stack & Folder Structure

- **Framework:** Next.js 15+ (App Router), React 19, TypeScript (`strict: true`, zero `any`)
- **Styling:** Tailwind CSS, shadcn/ui, Lucide Icons, `next-themes` (light/dark mode)
- **Data & Forms:** TanStack Query v5, TanStack Table v8, React Hook Form, Zod
- **Charts & Maps:** Recharts, Leaflet / React-Leaflet (**MUST** load via `next/dynamic(..., { ssr: false })` — GeoJSON is `[lng, lat]`, Leaflet is `[lat, lng]`!)
- **Testing:** Vitest + Testing Library

```text
dailyride-admin/
├── .env.example
├── .env.local
├── next.config.ts
├── src/
│   ├── middleware.ts                         # Auth + mustChangePassword gate
│   ├── app/
│   │   ├── layout.tsx                        # Theme + QueryClientProvider + Toaster
│   │   ├── (auth)/
│   │   │   ├── login/page.tsx
│   │   │   └── change-password/page.tsx
│   │   ├── (dashboard)/
│   │   │   ├── layout.tsx                    # Sidebar, Topbar, Env Badge, Logout
│   │   │   ├── page.tsx                      # Live Overview KPIs
│   │   │   ├── drivers/page.tsx              # KYC queue + detail drawer
│   │   │   ├── vehicles/page.tsx             # Vehicle & doc review
│   │   │   ├── rides/page.tsx                # Rides lookup
│   │   │   ├── bookings/page.tsx             # Bookings lookup + exception badges
│   │   │   ├── reviews/page.tsx              # Moderate review by ID / status
│   │   │   ├── support/page.tsx              # Helpdesk split-view
│   │   │   ├── sos/page.tsx                  # Live SOS desk (15s polling + map)
│   │   │   ├── cities/page.tsx               # City catalog CRUD + status
│   │   │   ├── service-areas/page.tsx        # GeoJSON polygon preview + lifecycle
│   │   │   ├── city-config/page.tsx          # Versioned fare/commission/detour
│   │   │   ├── settings/page.tsx             # Global booking policy settings
│   │   │   └── (pending)/                    # Honest "Coming Soon" placeholders
│   │   │       ├── payouts/page.tsx
│   │   │       ├── reconciliation/page.tsx
│   │   │       ├── exports/page.tsx
│   │   │       └── notifications/page.tsx
│   │   └── api/
│   │       ├── auth/
│   │       │   ├── login/route.ts
│   │       │   ├── change-password/route.ts
│   │       │   ├── logout/route.ts
│   │       │   └── me/route.ts
│   │       └── backend/[...path]/route.ts    # Hardened /admin/* BFF proxy
│   ├── components/
│   │   ├── layout/                           # Sidebar, Topbar, Breadcrumbs
│   │   ├── shared/                           # DataTable, ConfirmDialog, ReasonModal,
│   │   │                                     # StatusBadge, EmptyState, ErrorBanner,
│   │   │                                     # ForbiddenState, MapPreview (ssr:false)
│   │   └── ui/                               # shadcn/ui components
│   ├── features/                             # Domain modules (api, schemas, types, ui)
│   │   ├── auth/
│   │   ├── drivers/
│   │   ├── vehicles/
│   │   ├── rides/
│   │   ├── bookings/
│   │   ├── reviews/
│   │   ├── support/
│   │   ├── sos/
│   │   ├── cities/
│   │   ├── service-areas/
│   │   ├── city-config/
│   │   └── settings/
│   └── lib/
│       ├── auth-session.ts                   # Cookie names & secure options
│       ├── backend-fetch.ts                  # Server-only fetch wrapper w/ timeout
│       ├── api-client.ts                     # Browser fetch wrapper (/api/backend/*)
│       ├── pagination.ts                     # Normalizes BOTH backend list shapes
│       └── format.ts                         # formatPaiseToInr, formatIstDateTime
└── tests/
    ├── unit/                                 # format, pagination, proxy security, zod
```

---

## 3. Environment Variables (`.env.example`)

```bash
# Server-only — NEVER prefix with NEXT_PUBLIC_
BACKEND_API_BASE_URL=https://dailyride-backend.onrender.com/api/v1
# Optional upstream request timeout in milliseconds (default: 15000)
BACKEND_TIMEOUT_MS=15000

# Safe public display badge in topbar ("staging" | "production")
NEXT_PUBLIC_APP_ENV=staging
```

---

## 4. Complete BFF Implementation Specification

### 4.1 Cookies (`src/lib/auth-session.ts`)

| Cookie Name      | `httpOnly` | `secure`                    | `sameSite` | Contents                                                                       | `maxAge`                |
| ---------------- | ---------- | --------------------------- | ---------- | ------------------------------------------------------------------------------ | ----------------------- |
| `dr_admin_token` | `true`     | `NODE_ENV === 'production'` | `'lax'`    | Raw short-lived admin JWT                                                      | `data.expiresInSeconds` |
| `dr_admin_meta`  | `true`     | `NODE_ENV === 'production'` | `'lax'`    | JSON `{ admin: { id, name, email }, mustChangePassword, expiresAt }`           | `data.expiresInSeconds` |
| `dr_admin_mcp`   | `true`     | `NODE_ENV === 'production'` | `'lax'`    | `'1'` when `mustChangePassword === true` (read easily in Edge `middleware.ts`) | `data.expiresInSeconds` |

Helper functions: `setAdminSessionCookies(res, payload)`, `clearAdminSessionCookies(res)`, `readAdminTokenFromCookies()`, `readAdminMetaFromCookies()`.

> **Important Backend Fact:** `POST /admin/auth/login` returns:
>
> ```json
> {
>   "success": true,
>   "message": "Signed in",
>   "data": {
>     "accessToken": "<jwt>",
>     "tokenType": "Bearer",
>     "expiresInSeconds": 1800,
>     "mustChangePassword": false,
>     "admin": { "id": "...", "name": "...", "email": "..." }
>   }
> }
> ```
>
> **It does NOT return `permissions[]`.** Permissions are enforced per request by the backend. Therefore, do NOT hide all menu items expecting `permissions[]` in login — instead, show the navigation grouped cleanly and gracefully handle any `403 FORBIDDEN` response with a clear `<ForbiddenState />` component!

### 4.2 Auth Route Handlers (`src/app/api/auth/*`)

1. **`POST /api/auth/login`**
   - Validate body with Zod: `{ email, password }`.
   - Call `POST ${BACKEND_API_BASE_URL}/admin/auth/login` via `backendFetch`.
   - On `200`: set the 3 `httpOnly` cookies using `data.accessToken`, `data.expiresInSeconds`, `data.mustChangePassword`, `data.admin`.
   - Return **safe** JSON to browser (**strip `accessToken`!**): `{ success: true, message, data: { admin, mustChangePassword, expiresInSeconds } }`.
   - On error (`401`/`429`/`503`): forward backend status & error envelope verbatim.

2. **`POST /api/auth/change-password`**
   - Read `dr_admin_token` cookie; if missing → return `401`.
   - Validate body: `{ current_password, new_password }`.
   - Call `POST ${BACKEND_API_BASE_URL}/admin/auth/change-password` with `Authorization: Bearer <token>`.
   - Note: backend returns `{ accessToken, tokenType, expiresInSeconds }` (rotated token!).
   - On `200`: update `dr_admin_token` with the new token, set `mustChangePassword: false`, delete `dr_admin_mcp` cookie!
   - Return `{ success: true, message, data: { mustChangePassword: false, expiresInSeconds } }`.

3. **`POST /api/auth/logout`**
   - Clear all 3 cookies and return `{ success: true, message: 'Signed out', data: {} }`.
   - _(Admin tokens have no refresh token — clearing the cookie ends the browser session cleanly.)_

4. **`GET /api/auth/me`**
   - Read `dr_admin_token` + `dr_admin_meta`. If missing or `expiresAt <= Date.now()` → clear cookies and return `401`.
   - Return `{ success: true, message: 'OK', data: meta }` (never returns the JWT!).

### 4.3 Hardened BFF Proxy (`src/app/api/backend/[...path]/route.ts`)

Support `GET`, `POST`, `PUT`, `PATCH`, `DELETE`. Enforce ALL security rules:

1. **Require session:** Read `dr_admin_token` cookie; if missing → `401 { success: false, code: 'UNAUTHORIZED', message: 'Authentication required', errors: [] }`.
2. **Strict path allowlist (anti-SSRF / anti-traversal):**
   - Join `path` segments.
   - Reject any segment containing `..`, `\`, `%2e`, null bytes, or empty segments (`400`).
   - Require the normalized path to start with **`admin/`** (so the proxy can NEVER reach `/auth/*`, `/payments/webhook`, `/health`, or arbitrary URLs).
   - Reject `admin/auth/login` and `admin/auth/change-password` through the generic proxy (must go through `/api/auth/*` so cookies stay in sync!).
3. **Request forwarding:**
   - Construct target URL strictly from `new URL(`${base}/${safePath}`)`; verify `target.origin === new URL(base).origin`.
   - Preserve query string (`req.nextUrl.search`).
   - Generate/propagate `X-Request-Id` (`crypto.randomUUID()`).
   - Attach `Authorization: Bearer ${token}` and `Content-Type: application/json` (for non-GET/HEAD requests).
   - Apply timeout via `AbortSignal.timeout(BACKEND_TIMEOUT_MS)`.
   - Never forward browser `Cookie` header to the backend.
4. **Response handling:**
   - Echo `X-Request-Id` header back to the browser.
   - If backend returns **`401`**, clear all 3 auth cookies before returning `401` so the UI redirects straight to `/login`.
   - If upstream times out (`TimeoutError`/`AbortError`) → return `504 GATEWAY_TIMEOUT` in standard error envelope.
   - If upstream unreachable → return `502 BAD_GATEWAY` in standard error envelope (never leak `BACKEND_API_BASE_URL` or stack traces).
   - Never cache admin responses (`Cache-Control: no-store`).

### 4.4 Edge Middleware (`src/middleware.ts`)

Match all page routes except `/_next/*`, `/api/*`, `/favicon.ico`:

- Public routes: `/login`.
- If no `dr_admin_token` cookie and route !== `/login` → redirect to `/login?next=<pathname>`.
- If `dr_admin_token` exists AND `dr_admin_mcp === '1'` AND route !== `/change-password` → redirect to `/change-password`.
- If `dr_admin_token` exists AND `dr_admin_mcp !== '1'` AND route === `/login` → redirect to `/`.

### 4.5 Pagination Normalizer (`src/lib/pagination.ts`)

> **Important Backend Fact:** Two pagination shapes exist in the live backend:
>
> - **Shape A (nested):** `{ items: T[], pagination: { page, limit, total, totalPages, hasNext } }` → used by `/admin/drivers`, `/admin/vehicles`, `/admin/cities`, `/admin/service-areas`.
> - **Shape B (flat):** `{ items: T[], page, limit, total, hasNext }` → used by `/admin/rides`, `/admin/bookings`, `/admin/support/tickets`, `/admin/sos/alerts`.

Write `normalizePaginatedResponse<T>(data)` returning one unified shape: `{ items: T[], page: number, limit: number, total: number, totalPages: number, hasNext: boolean }`.

### 4.6 Formatting & Safety Helpers (`src/lib/format.ts`)

- `formatPaiseToInr(paise: number): string` → uses `Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(paise / 100)`.
- `rupeesToPaise(input: string | number): number` → validates finite non-negative number, max 2 decimals, returns `Math.round(Number(input) * 100)`.
- `formatIst(isoUtc: string | null): string` → formats UTC ISO string in `Asia/Kolkata` (`dd MMM yyyy, hh:mm a IST`).
- `bpsToPercentLabel(bps: number): string` → e.g. `1000` → `"10%"`.

---

## 5. Complete Backend API Reference (All 50 Real `/admin/*` Endpoints)

### Standard Envelopes

- **Success:** `{ success: true, message: string, data: T }`
- **Error:** `{ success: false, message: string, code: string, errors: Array<Record<string, unknown>> }`

### A. Auth (`/api/auth/*`)

| Method | Backend Path                  | Body                                 |
| ------ | ----------------------------- | ------------------------------------ |
| `POST` | `/admin/auth/login`           | `{ email, password }`                |
| `POST` | `/admin/auth/change-password` | `{ current_password, new_password }` |

### B. Driver KYC & Documents (`drivers.read` / `drivers.review` / `drivers.manage`) — Shape A Pagination

| Method | Backend Path                                  | Permission       | Query / Body                                                                                |
| ------ | --------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------- |
| `GET`  | `/admin/drivers`                              | `drivers.read`   | `?status=incomplete\|pending\|approved\|rejected\|suspended&search=&page=1&limit=20`        |
| `GET`  | `/admin/drivers/:userId`                      | `drivers.read`   | Returns profile, user (incl. signed `profilePhotoUrl`), and documents with **OCR metadata** |
| `POST` | `/admin/drivers/:userId/approve`              | `drivers.review` | — (fails `409` if any required document is missing/unapproved/expired)                      |
| `POST` | `/admin/drivers/:userId/reject`               | `drivers.review` | `{ reason_code, note }`                                                                     |
| `POST` | `/admin/drivers/:userId/suspend`              | `drivers.manage` | `{ reason }` (3–500 chars; only from `approved`)                                            |
| `POST` | `/admin/drivers/:userId/reactivate`           | `drivers.manage` | — (only from `suspended`)                                                                   |
| `POST` | `/admin/driver-documents/:documentId/approve` | `drivers.review` | —                                                                                           |
| `POST` | `/admin/driver-documents/:documentId/reject`  | `drivers.review` | `{ reason_code, note }`                                                                     |

- `search` matches driver name or mobile fragment safely (ReDoS-escaped on backend).
- Default driver KYC document types: `DRIVING_LICENCE`, **`AADHAAR_CARD`** (`hasNumber: false`, masked last-4 only), **`PAN_CARD`** (`hasNumber: true`, encrypted at rest).
- Uploaded files support **JPEG, PNG, WebP, and PDF (`%PDF-`)** (max 5 MB, private Cloudflare R2 signed URLs).
- Each document in `GET /admin/drivers/:userId` returns: `ocrStatus` (`not_started|queued|processing|completed|failed|mismatch`), `ocrProvider`, `ocrConfidence` (`0..1`), `ocrExtracted`, `ocrMismatchFlags` (`LOW_CONFIDENCE`, `PLATE_MISMATCH`, `PLATE_UNREADABLE`, `DOCUMENT_EXPIRED`, `INVALID_PAN_FORMAT`), and `driverCorrections`. _(Live OCR uses `MockOcrProvider` until a vendor is configured — OCR never auto-approves.)_
- `reason_code`: `DOCUMENT_UNREADABLE | DOCUMENT_EXPIRED | DOCUMENT_MISMATCH | DOCUMENT_INVALID | DOCUMENT_MISSING | OTHER` (`OTHER` requires `note`).
- Viewing `GET /admin/drivers/:userId` automatically records an immutable `driver.kyc_viewed` audit entry.
- **Unified Dual-Role Single Account:** One mobile number maps to one `userId` (`mobile_unique`). `user.roles` lists all enabled roles (e.g. `['passenger', 'driver']`); users enable the second role post-profile via `POST /users/me/roles/enable` (requires `18+` for `'driver'`) and rotate tokens via `POST /users/me/switch-role`. Wallets remain cleanly separated per `{ userId, ownerRole }` (index migration `v20`). Role upgrades emit audit action `user.role_enabled`.

### C. Vehicle Onboarding & Documents (`vehicles.review` / `drivers.manage`) — Shape A Pagination

| Method | Backend Path                                   | Permission        | Query / Body                                                                         |
| ------ | ---------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------ |
| `GET`  | `/admin/vehicles`                              | `vehicles.review` | `?status=incomplete\|pending\|approved\|rejected\|suspended&search=&page=1&limit=20` |
| `GET`  | `/admin/vehicles/:vehicleId`                   | `vehicles.review` | Returns vehicle, owner, and docs with **OCR metadata & plate comparison**            |
| `POST` | `/admin/vehicles/:vehicleId/approve`           | `vehicles.review` | `{ passenger_seats }` (**BIKE = max 1!**, `CAR = 1..max`)                            |
| `POST` | `/admin/vehicles/:vehicleId/reject`            | `vehicles.review` | `{ reason_code, note }`                                                              |
| `POST` | `/admin/vehicles/:vehicleId/suspend`           | `drivers.manage`  | `{ reason }` (3–500 chars; only from `approved`)                                     |
| `POST` | `/admin/vehicles/:vehicleId/reactivate`        | `drivers.manage`  | — (only from `suspended`; blocked `409` if vehicle type is disabled)                 |
| `POST` | `/admin/vehicle-documents/:documentId/approve` | `vehicles.review` | —                                                                                    |
| `POST` | `/admin/vehicle-documents/:documentId/reject`  | `vehicles.review` | `{ reason_code, note }`                                                              |

- `search` matches normalized `plateNumber` fragment (e.g. `GJ05AB` or `GJ 05 AB`).
- **Per-driver vehicle limit:** max **1 `BIKE` + 1 `CAR`** (enforced by unique DB index `driverId_vehicleTypeCode_unique`).
- Default vehicle document types: **`VEHICLE_RC`** (**mandatory**), **`VEHICLE_PHOTO`** (**mandatory** unless changed by Admin), **`VEHICLE_INSURANCE`** (**optional** for onboarding), **`VEHICLE_PUC`** (**optional** for onboarding).
- Viewing `GET /admin/vehicles/:vehicleId` automatically records `vehicle.documents_viewed` in audit logs.

### D. Rides Lookup (`rides.read`) — Shape B Pagination

| Method | Backend Path           | Query                                                                                                              |
| ------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET`  | `/admin/rides`         | `?status=&city_id=&driver_id=&page=1&limit=20` (`scheduled\|paused\|full\|started\|completed\|cancelled\|expired`) |
| `GET`  | `/admin/rides/:rideId` | —                                                                                                                  |

### E. Bookings Lookup (`bookings.read`) — Shape B Pagination

| Method | Backend Path                 | Query                                                        |
| ------ | ---------------------------- | ------------------------------------------------------------ |
| `GET`  | `/admin/bookings`            | `?status=&ride_id=&passenger_id=&driver_id=&page=1&limit=20` |
| `GET`  | `/admin/bookings/:bookingId` | —                                                            |

`status`: `pending|awaiting_driver|confirmed|rejected|expired|picked_up|completed|cancelled_by_passenger|cancelled_by_driver|no_show`.
Urgently badge `paymentStatus === 'settlement_exception'` or `aboveHoldPaise > 0`. (`rideOtpHash` is already redacted by backend.)

### F. Review Moderation (`reviews.moderate`)

| Method | Backend Path                        | Body                                                   |
| ------ | ----------------------------------- | ------------------------------------------------------ |
| `PUT`  | `/admin/reviews/:reviewId/moderate` | `{ decision: 'visible' \| 'hidden', reason?: string }` |

Handle `409 CONFLICT` cleanly (concurrent admin moderation).

### G. Support Tickets (`support.read` / `support.manage`) — Shape B Pagination

| Method | Backend Path                                | Query / Body                                            |
| ------ | ------------------------------------------- | ------------------------------------------------------- |
| `GET`  | `/admin/support/tickets`                    | `?status=&priority=&assigned_admin_id=&page=1&limit=20` |
| `GET`  | `/admin/support/tickets/:ticketId`          | —                                                       |
| `PUT`  | `/admin/support/tickets/:ticketId/assign`   | `{ assigned_admin_id }`                                 |
| `PUT`  | `/admin/support/tickets/:ticketId/status`   | `{ status, resolution_note?: string }`                  |
| `POST` | `/admin/support/tickets/:ticketId/messages` | `{ body, attachments?: [] }`                            |

`status`: `open|assigned|in_progress|waiting_user|resolved|closed`. `priority`: `low|medium|high|urgent`. Lock reply/assign when `closed`.

### H. Emergency SOS Operations (`sos.read` / `sos.manage`) — Shape B Pagination

| Method | Backend Path                          | Query / Body                                                                        |
| ------ | ------------------------------------- | ----------------------------------------------------------------------------------- |
| `GET`  | `/admin/sos/alerts`                   | `?status=triggered\|acknowledged\|escalated\|resolved\|false_alarm&page=1&limit=20` |
| `PUT`  | `/admin/sos/alerts/:alertId/escalate` | `{ reason?: string }`                                                               |
| `PUT`  | `/admin/sos/alerts/:alertId/resolve`  | `{ status: 'resolved' \| 'false_alarm', resolution_note }` (min 3 chars)            |

Poll every 15s (`refetchInterval: 15_000`), show Leaflet map pin (`ssr: false`), lock terminal alerts.

### I. Cities Catalog (`masterdata.manage`) — Shape A Pagination

| Method | Backend Path                   | Query / Body                                                                         |
| ------ | ------------------------------ | ------------------------------------------------------------------------------------ |
| `GET`  | `/admin/cities`                | `?status=&countryCode=&stateCode=&page=1&limit=20`                                   |
| `POST` | `/admin/cities`                | `{ countryCode, stateCode, cityCode, name, localNames, supportedLanguages, status }` |
| `PUT`  | `/admin/cities/:cityId`        | `{ name?, localNames?, supportedLanguages? }`                                        |
| `PUT`  | `/admin/cities/:cityId/status` | `{ status: 'active' \| 'inactive' }`                                                 |

### J. Service Areas / Geofences (`masterdata.manage`) — Shape A Pagination

| Method | Backend Path                            | Query / Body                                                                           |
| ------ | --------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET`  | `/admin/service-areas`                  | `?cityId=&zoneCode=&status=draft\|active\|retired&page=1&limit=20`                     |
| `POST` | `/admin/service-areas`                  | `{ cityId, zoneCode, name, boundary (GeoJSON Polygon/MultiPolygon), source?, notes? }` |
| `POST` | `/admin/service-areas/:areaId/activate` | —                                                                                      |
| `POST` | `/admin/service-areas/:areaId/retire`   | —                                                                                      |

### K. City Config (`settings.read` / `settings.manage`)

| Method | Backend Path                   | Body                                 |
| ------ | ------------------------------ | ------------------------------------ |
| `GET`  | `/admin/cities/:cityId/config` | —                                    |
| `POST` | `/admin/cities/:cityId/config` | `{ values?, reason }`                |
| `PUT`  | `/admin/cities/:cityId/config` | `{ patch, reason, expectedVersion }` |

Fields: `currency` (`INR`), `timezone` (`Asia/Kolkata`), `commissionPercent` (`0-50`, max 2 decimals), `minFarePaise` (default `2000` = ₹20 — strictly enforced on ride create, update & recurring!), `maxDetourMeters` (nullable), **`maxPickupRadiusMeters`** (nullable, `100–10000`, separate from detour), **`maxDropRadiusMeters`** (nullable, `100–10000`, separate from detour), `vehicles.BIKE` / `vehicles.CAR` (`enabled`, `minPricePerKmPaise`, `maxPricePerKmPaise`).
Handle `409 CONFLICT` on stale `expectedVersion` by prompting reload. Mandatory `reason` (3–500 chars).

### L. Global Booking Settings (`settings.read` / `settings.manage`)

| Method | Backend Path              | Body                |
| ------ | ------------------------- | ------------------- |
| `GET`  | `/admin/settings/booking` | —                   |
| `PUT`  | `/admin/settings/booking` | `{ patch, reason }` |

Fields: `approvalTimeoutMinutes` (1–120), `instantBookingAllowed`, `freeCancelMinutesBeforeDeparture`, `lateCancelMinutesBeforeDeparture` (`<= freeCancel`), `lateCancelFeeBasisPoints` (0–10000), `veryLateCancelFeeBasisPoints` (`>= lateCancelFee`), `driverStrikeSuspensionThreshold` (1–10).

### M. Document Types Management (`masterdata.manage`) — Plain Array Response

> Note: Request bodies & query params use `snake_case`; response objects use `camelCase`. Not paginated (`data: AdminDocumentType[]`).

| Method | Backend Path                            | Query / Body                                                                                                       |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET`  | `/admin/document-types`                 | `?applies_to=driver\|vehicle&is_active=true\|false`                                                                |
| `POST` | `/admin/document-types`                 | `{ code, name, applies_to, is_required, has_expiry, has_number, is_active, sort_order }`                           |
| `PUT`  | `/admin/document-types/:documentTypeId` | Partial `{ name?, is_required?, has_expiry?, has_number?, is_active?, sort_order? }` (**code/applies_to locked!**) |

- Duplicate `code` returns `409 CONFLICT`. Deactivate with `{ is_active: false }` (never hard-delete).
- Changes reflect immediately in driver app (`GET /driver/document-types`).

### N. Vehicle Types Management (`masterdata.manage`) — Plain Array Response

| Method | Backend Path                 | Body                                                                                                                                                              |
| ------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/admin/vehicle-types`       | — (`data: AdminVehicleType[]`)                                                                                                                                    |
| `PUT`  | `/admin/vehicle-types/:code` | `{ name?, default_passenger_seats?, max_passenger_seats?, required_doc_codes?, optional_doc_codes?, is_active?, legal_approval_reference?, sort_order?, reason }` |

- `:code` is `BIKE` or `CAR` (case-insensitive). Mandatory `reason` (1–300 chars) + at least 1 changed field.
- Platform safety guards: `BIKE` stays locked to **`default = 1, max = 1`**, `default <= max`, no overlap between `required_doc_codes` and `optional_doc_codes`, and enabling `BIKE` requires `legal_approval_reference`.

### O. Audit Logs Viewer (`audit.read`) — Shape B Pagination

| Method | Backend Path        | Query                                                                                  |
| ------ | ------------------- | -------------------------------------------------------------------------------------- |
| `GET`  | `/admin/audit-logs` | `?entity=&entity_id=&action=&actor_id=&actor_type=admin\|user\|system&page=1&limit=20` |

- Ordered newest first (`createdAt desc`), max `limit = 100`.
- Sensitive keys (`password`, `token`, `aadhaar`, `panNumber`, `licenceNumber`, `frontUrl`, `backUrl`, `ocrRawText`, etc.) are automatically `[REDACTED]`.

---

## 6. UI/UX, Honesty & Quality Gates

- **Brand & Palette:** "Daily Ride Admin" — slate/neutral surfaces, emerald (approved/active), amber (pending/warnings), red (SOS/rejections/exceptions).
- **Overview (`/`):** Live KPI cards sourced strictly from real endpoint totals (`Pending Drivers`, `Pending Vehicles`, `Active Rides`, `Open Support Tickets`, `Active SOS Alerts`, `Settlement Exceptions`). **Do NOT invent fake revenue charts or call non-existent endpoints.**
- **Pending Placeholder Pages:** Clean badged "Coming Soon — Backend API Pending" pages for _Payout Approvals_, _Reconciliation Reports_, _CSV Exports_, and _Broadcast Notifications_.
- **UX Polish:** Skeleton loaders, empty states, copyable `X-Request-Id` on error banners, confirmation dialogs for approve/reject/retire/resolve/publish actions, URL-synced filters/pagination, responsive mobile/tablet layout.
- **Definition of Done:**
  1. `npm run lint`, `npx tsc --noEmit`, and `npm run build` pass cleanly (zero `any`).
  2. Unit tests pass for: BFF proxy path allowlist & traversal rejection, `normalizePaginatedResponse` (both shapes), `formatPaiseToInr` / `rupeesToPaise`, IST date formatting, and Zod schemas (booking settings invariants & city config).
  3. Complete `README.md` with local setup & Vercel/Render deployment steps.
