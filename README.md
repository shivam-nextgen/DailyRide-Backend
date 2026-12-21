# DailyRide-Backend

Backend for Daily Ride, a daily-commute carpooling platform. Stack: Node.js 24 LTS, Express 5, TypeScript, MongoDB (Mongoose), Redis (BullMQ), Socket.IO.

## Requirements

- Node.js 24 (see `.nvmrc`)
- npm 10 or newer

## Setup

```bash
npm ci
```

## Configuration

Copy `.env.example` to `.env`. Environment variables are validated with Zod at startup (`src/config/env.ts`). An invalid environment stops the server with a message that names the variables but never prints their values. With `NODE_ENV=production` the JWT, Maps, Razorpay, FCM and S3 settings are required, secrets must be at least 32 characters and not placeholders, and the fake SMS provider is rejected.

## MongoDB Atlas (current database)

Put the Atlas connection string in `.env` (git-ignored) as `MONGODB_URI`, with `MONGODB_DB_NAME=dailyride`. The server and the integration tests read `.env` automatically. Integration tests always use the separate `dailyride_test` database. Your IP must be allowed in Atlas Network Access.

If Node reports `unable to verify the first certificate`, your machine intercepts TLS with a locally installed root CA. Run Node with `--use-system-ca` (the test scripts already do), for example `node --use-system-ca dist/server.js`. Do not disable TLS verification.

## Local MongoDB (optional, Docker)

Transactions need a replica set. Start a single-node one with Docker:

````bash
npm run db:setup   # docker compose up -d --wait mongodb (initiates rs0 on first start)
npm run db:down    # stop it (data is kept in a Docker volume)
```n
It listens on `localhost:27018` (not 27017, to avoid clashing with other local MongoDB instances). The default `MONGODB_URI` already points to it. Integration tests use the `dailyride_test` database.

## Local Redis (Docker)

```bash
npm run redis:setup   # docker compose up -d --wait redis (localhost:6379)
```n
The server needs Redis at startup and exits with code 1 if it cannot connect within 5 seconds. After startup, outages are handled by automatic reconnection with capped, jittered backoff. `GET /health/ready` reports both MongoDB and Redis.

## Scripts

| Script                            | Purpose                              |
| --------------------------------- | ------------------------------------ |
| `npm run format` / `format:check` | Write / verify Prettier formatting   |
| `npm run lint`                    | ESLint (type-aware)                  |
| `npm run typecheck`               | TypeScript strict check, no emit     |
| `npm run build` | Compile into `dist/` and copy the OpenAPI file |
| `npm run dev` / `npm start` | Run from source (tsx watch) / run the build |
| `npm test` / `test:integration` / `test:e2e` / `test:all` | Test layers (see Testing) |
| `npm run openapi:lint` | Validate `openapi.yaml` |
| `npm run openapi:coverage` | Fail if a registered route is undocumented |
| `npm run check` | Static checks, OpenAPI checks, unit tests and build |

Database and Redis helpers: `db:setup`, `db:down`, `redis:setup`.

## API documentation (OpenAPI 3.1)

The contract is `src/docs/openapi.yaml` and is the single source of truth. Swagger UI is at `/docs` and the raw JSON at `/docs.json`. Both are on by default outside production and off in production unless `SWAGGER_ENABLED=true`. `npm run openapi:lint` validates the file against the OpenAPI 3.1 schema and the project rules (unique `operationId`, summary, declared tags, success and error responses, resolvable `\`). `npm run build` copies the YAML into `dist/docs`.

Every route must be registered in `src/modules/index.ts` (`createRouteRegistry`). `npm run openapi:coverage` lists the registered routes and fails when a route is missing from `openapi.yaml`, or when the contract documents an operation no route implements. Routers must be flat (no nested `router.use('/x', child)`) and use plain string paths, otherwise the check fails closed. Health probes are documented with a root-level path server. All product routes are documented under the `/api/v1` server.

## Testing

| Layer | Folder | Command | Uses |
|---|---|---|---|
| Unit | `tests/unit` | `npm test` | No external services, ignores `.env` |
| Integration | `tests/integration` | `npm run test:integration` | Real MongoDB and Redis |
| E2E | `tests/e2e` | `npm run test:e2e` | Real HTTP server plus real MongoDB and Redis |

`npm run test:all` runs the three layers in order. Helpers live in `tests/support`:

- `useTestDatabase()` gives a test file its own `dailyride_test_<random>` database, empties every collection before each test and drops the database afterwards. Destructive helpers refuse any other database name.
- Integration and e2e runs always switch `MONGODB_DB_NAME` to a throwaway name, so tests cannot touch the application database even if `.env` points at it.
- `createTestApp()` and the fixture helpers build apps, mobiles, emails and ids for tests.

## Indexes

Every index is defined in `src/database/indexes/definitions.ts` as a versioned migration. Mongoose never builds indexes on its own, and schemas do not declare them.

| Command | Purpose |
|---|---|
| `npm run db:indexes` | Create the indexes of every migration not yet applied (idempotent) |
| `npm run db:indexes:verify` | Read-only check. Exit code 1 if an index is missing, different, or a migration is unapplied |
| `npm run db:indexes:status` | Same report, never fails |

To change an index, add a new migration with the next version (drop the old name, create the new one). Never edit a released migration. Financial, booking and audit collections never get a TTL index. These commands act on the database in `MONGODB_DB_NAME`, so run them deliberately against the real database.

## Admin bootstrap and RBAC

- **First admin:** run `npm run db:indexes` once, then set `ADMIN_SEED_EMAIL` and `ADMIN_SEED_PASSWORD` (and optionally `ADMIN_SEED_NAME`) and run `npm run seed:admin`. Input comes from the environment, never from arguments, so the password stays out of shell history. The command does nothing if a super admin exists, rejects weak passwords, stores only a scrypt hash, forces a password change at first login, and writes the admin and its audit entry in one transaction. Unset the password variable afterwards. In production add `--confirm-production`.
- **Permissions** are a catalog in `src/modules/admin/permissions.ts` (`area.action`). Roles list permission keys in `rolePermissions`. The built-in `super_admin` role gets every permission, and seeding re-syncs it when the catalog grows.
- **Guards** (`src/middlewares/authorize.ts`): `requireAuthenticated`, `requireUserRole('driver')`, `requirePermission(...)` (all) and `requireAnyPermission(...)`. They read `req.auth`, which the authentication middleware sets, so until then every guarded route answers 401. A mistyped permission fails at startup.
- **Audit:** mount `actorContext` after authentication, then call `recordAudit({ action, entity, entityId, oldValue, newValue }, { session })` for every admin write. Sensitive fields are redacted and entries are append-only.

## Catalog (country, state, city)

`src/modules/catalog` owns the geographic catalog. Codes are unique and immutable (country `IN`, state `GJ`, city `SUR`), and every other module refers to a city by its id. Nothing is ever deleted: a place leaves service by becoming `inactive`. A state or city can only be active while its parents are active, a parent cannot be deactivated while it has active children, and the check is transactional so two admins cannot break it by acting at the same moment. Every write records an audit entry in the same transaction (an audit actor is required). The service layer is ready for the admin APIs in H01, which must check the `masterdata.manage` permission.

`npm run seed:catalog` creates India, Gujarat and Surat (active, English, Hindi and Gujarati). It only creates what is missing and never overwrites an admin's changes. Surat still needs a service area (B06) and city configuration (B07) before rides can run there.

## Service areas

`src/modules/service-areas` stores where Daily Ride operates as versioned GeoJSON zones per city (Polygon or MultiPolygon, `[longitude, latitude]`). A boundary is never edited: a change is a new version (`draft`, then `active`), and activating it retires the previous live version in the same transaction. At most one version per zone is live (unique index), and rides will store the version they were created under. Boundaries are validated (ranges, closed rings, winding order, size limits, and inside the country, which catches swapped coordinates), and MongoDB's 2dsphere index rejects self-intersecting shapes. `locateServiceArea([lng, lat])` finds the live zone for a point using the index. A point exactly on the boundary counts as inside. Edges are geodesics, so do not rely on points lying exactly on a long straight edge.

`npm run service-area:build` merges ward polygons into one outline (`data/service-areas/IN-GJ-SUR-MAIN.geojson` came from `SURAT.geojson`, 30 Surat wards, kept locally and git-ignored). `npm run seed:service-areas` loads the files in `data/service-areas` (after `db:indexes` and `seed:catalog`). It is idempotent and creates a new version only when a boundary changes.
## City configuration

`src/modules/city-config` holds each city's currency, time zone, vehicle availability, commission, minimum fare, detour limit and fare bands. **These values live in the database, not in code.** Anything that prices a ride or checks a limit must call `getActiveCityConfig(cityId)`. The defaults (commission 5%, minimum fare 20 rupees, Bike off, detour limit and fare bands unset) are only copied into the first version of a new city, and a test makes sure no other module imports them.

Every change publishes a new immutable version and retires the old one in the same transaction, with a required reason and an audit entry, so a past fare can always be explained with the exact rates that were in force. Commission is stored in basis points and the minimum fare in paise. Safety ceilings: commission at most 50%, minimum fare at most 1,000 rupees, detour at most 50 km.

Change values without a deployment:

```bash
npm run city-config -- show --city IN-GJ-SUR
npm run city-config -- set --city IN-GJ-SUR --commission 6 --min-fare 25 --reason "Summer pricing"
npm run city-config -- set --city IN-GJ-SUR --max-detour-km 5 --bike on --reason "Approvals received"
```

Running `npm run city-config` with no options prints every flag (vehicle availability, fare bands, time zone and more). `npm run seed:city-configs` creates the first version for every active city that has none and never changes an existing one.
## SMS (OTP delivery)

`src/services/sms` is the only place that knows about SMS gateways. The OTP code calls the `SmsProvider` interface (`sendOtp({ mobile, otp, purpose, ttlMinutes })`) and never a gateway directly. `SMS_PROVIDER=fake` (the default) sends nothing and keeps the last 100 messages in memory. Set `SMS_FAKE_PRINT=true` to print each OTP to the terminal while developing. The OTP is never written to the application log, and the production configuration refuses the fake provider.

Every provider is wrapped in a timeout and retry policy: 5 s per attempt, up to 3 attempts, exponential backoff with jitter (200 ms, doubling, capped at 2 s), and 12 s in total. Only failures that can pass are retried (timeouts, rate limits, gateway trouble). A rejected template, an invalid number or an unexpected error is returned at once. The caller gets a generic 503 (or a 422 for a number that cannot receive SMS), and gateway detail stays in the server-side cause.

MSG91 and Twilio adapters are not written yet. Selecting them stops the server at startup with a clear message. They need the account credentials and, for India, the approved DLT template.
## Authentication (OTP)

`POST /api/v1/auth/send-otp` and `POST /api/v1/auth/verify-otp` (body fields are snake_case: `mobile`, `app_role` = `passenger` or `driver`, `otp`). A correct code signs the person in (see Sessions below).

- The mobile number is stored as E.164 (`+91XXXXXXXXXX`). `9876543210`, `+91 98765 43210` and `09876543210` are the same number.
- The code has 6 digits (`crypto.randomInt`). Only an HMAC-SHA256 hash is stored, keyed with `OTP_HASH_SECRET` and bound to the number, role and record. A leaked database does not reveal usable codes. `OTP_HASH_SECRET` must be set in production, be at least 32 characters, and differ from the JWT secrets.
- One live code per number and role. A new code replaces the old one (a unique partial index enforces it, index migration v6: run `npm run db:indexes`).
- Resend cooldown `OTP_RESEND_SECONDS`; at most `OTP_SEND_LIMIT_PER_HOUR` codes per number per hour (Redis counter shared by all instances); `AUTH_IP_LIMIT_PER_MINUTE` requests per IP per minute on each endpoint. If Redis is unavailable these endpoints answer 503 and do not send SMS. Limits answer 429 with `Retry-After`.
- A code is valid for `OTP_TTL_MIN` minutes, allows `OTP_MAX_ATTEMPTS` guesses in total (counted atomically, so parallel requests cannot exceed it) and works once.
- If the SMS cannot be sent the stored code is removed, so the user can retry at once.
- In development `SMS_FAKE_PRINT=true` prints `[DEV ONLY] OTP for <mobile>: <code>` in the server terminal. The code is never logged and mobile numbers in logs are masked.

### Sessions (access and refresh tokens)

- `POST /auth/verify-otp` (also needs `device_id`; optional `fcm_token`, `platform`, `app_version`) creates the account on the first sign-in with the role of the app, records the device, and returns `accessToken`, `refreshToken`, `isNewUser`, `profileComplete` and the user. A number registered for the other role gets 403 `ROLE_MISMATCH`, a blocked or deleted account 403 `FORBIDDEN`.
- Access token: HS256 JWT, `JWT_ACCESS_TTL` (15m), claims `sub`, `role`, `sid` (session id), `jti`. No personal data. Protected routes use `createAuthenticate` (`src/middlewares/authenticate.ts`), which sets `req.auth`.
- Refresh token: 256-bit random string, valid `JWT_REFRESH_TTL` (30d) from the moment it was issued. The database stores only an HMAC of it keyed with `JWT_REFRESH_SECRET` (changing that secret signs everybody out).
- `POST /auth/refresh-token` swaps a refresh token for a new pair. Each refresh token works once. Presenting a used one again is treated as theft: the whole session is revoked. Two parallel requests with the same token also look like that, so a client must send one refresh at a time and store the new token before using it.
- `POST /auth/logout` (Bearer) ends the session of that access token. A new sign-in on the same `device_id` ends that device's earlier session. Other devices are not affected.
- An access token cannot be recalled, so ended sessions are written to Redis (`dailyride:session-revoked:<sid>`, kept for the access-token lifetime) and checked on every authenticated request. If Redis is down those requests answer 503 instead of accepting a possibly revoked token. If Redis fails while a session is ended, the refresh tokens are still revoked in MongoDB and the old access token works until it expires (at most 15 minutes).
- Used refresh tokens stay for 7 days (their expiry is shortened when they are used) so a replay can be recognised, then MongoDB's TTL index removes them. A replay of a token older than that is just an unknown token (401).
- A push token belongs to one user: when someone else signs in on the same phone it moves to them.

### One number, one role

- A mobile number is one account with one role, passenger or driver. The unique index `mobile_unique` makes a second account impossible, and the numbers are always stored in the normalised form (`+91` and ten digits), so every way of writing a number is the same account.
- The first sign-in creates the account with the role of the app (`app_role`). Later sign-ins must use the same role. The other app gets 403 `ROLE_MISMATCH` after the code is verified, so the response does not tell anyone whether a number is registered or with which role. A refused attempt uses up the code and writes nothing to the account.
- Two sign-ins racing for a new number, even from the two apps, end with one account: the unique index lets one insert win and the other is judged against it.
- `role` and `mobile` are immutable and locked in the model, so no update, replace, bulk write or `save()` in the application can change them. There is no role-switch endpoint. An admin correction will be a separate audited operation (task H02).

### Profile

- `GET /users/me` and `PUT /users/me` (name, email, gender, dob) and `PUT /users/me/language` work for the signed-in passenger or driver. The user comes from the access token. There is no user id in any path or body, so one person cannot read or change another's profile.
- `PUT` changes only the fields that are sent. `null` clears email, gender or dob. The name cannot be cleared. At least one field is required. Unknown fields, including role, mobile, status and ratings, are a 422, so they cannot be set here.
- Name: letters of any script, spaces folded, 1 to 100 characters, no control characters. Email: lowercased, not verified. Gender: `male`, `female` or `other`. Dob: `YYYY-MM-DD`, a real date from 1900-01-01 to today.
- A blocked or deleted account gets 403 on these endpoints even with a valid token; an account that no longer exists gets 401.
- Email and dob are redacted in logs.

### Driver profile and review status

- `POST /driver/register` creates the driver profile (collection `driverProfiles`, one per driver, unique on `userId`) with review status `incomplete`. Calling it again returns the same profile (200), also when called in parallel. `GET /driver/verification-status` shows the review state and, for `rejected` and `suspended`, the reason (404 before registering).
- Only driver-app accounts get in (a passenger gets 403), and the driver is always the owner of the access token: there is no driver id in any path or body, and a body with fields is refused.
- To register, the account needs a name and a date of birth that makes the person at least 18 (`MIN_DRIVER_AGE` in `driver.service.ts`). Otherwise 422 with one error per field, fixed through `PUT /users/me`.
- Review status is a state machine (`kyc-status.ts`): `incomplete -> pending -> approved | rejected`, `rejected -> pending`, `approved -> suspended`, `suspended -> approved | pending`. Nothing else is allowed, a repeated decision is a 409, and rejecting or suspending needs a written reason (max 500 characters).
- The only way to change the status is `transitionKycStatus` in the driver service. It needs an audit actor, applies the state check and the write as one conditional update (so two admins deciding at once cannot both win), and writes the audit entry in the same transaction. Only an admin actor can approve; a system job (document expiry) can suspend. The document upload (C07) and admin review (C08) tasks call it. There is no HTTP endpoint for it yet.
- Not here yet: documents (C07), vehicles (C09) and bank details (payout task). Counters (rides, earnings, strikes) exist and start at 0; later tasks update them.

### KYC documents and file storage (Cloudflare R2)

- Files go to a **private Cloudflare R2 bucket** through its S3-compatible API (`src/services/storage`). The app only knows the `ObjectStorage` interface. `STORAGE_PROVIDER=fake` (default) keeps files in memory for development and tests, and production refuses it.
- Set up R2: create a bucket (leave **public access off**: no r2.dev address, no custom domain), create an API token with *Object Read & Write* for that bucket, and set `STORAGE_PROVIDER=r2`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (and `R2_ENDPOINT` for the EU jurisdiction). Then run `npm run storage:check`: it stores a test file, downloads it through a signed link, proves the address without the signature is refused, and deletes it.
- `DATA_ENCRYPTION_KEY` (32 random bytes as base64, required in production) encrypts the document number with AES-256-GCM, bound to the driver. Losing it makes the stored numbers unreadable, so keep a backup in the secret store.
- `GET /driver/document-types`, `GET /driver/documents`, `POST /driver/documents` (multipart: `file_front`, optional `file_back`, `document_type_id`, `expiry_date`, `document_number`). Only a registered, active driver can use them, and only for themselves: there is no driver id in any path or body.
- Upload checks: JPEG, PNG or WebP only, found from the file's own bytes (the declared type and the file name are ignored); at most 5 MB per file; two files; unknown fields refused; a limit of `DOCUMENT_UPLOAD_LIMIT_PER_HOUR` uploads per driver. Authentication and the rate limit run before a file is read.
- Every file goes through the `MalwareScanner` (`src/services/malware-scan.ts`) before it is stored: infected means refused, a scanner that fails means refused (503). **No real scanner is connected yet**: the default records the file as `skipped`. Connecting one means writing one class.
- Files are stored as `kyc/<driver id>/<random>.<ext>` with `Cache-Control: private, no-store`. A client never gets a storage key, only a signed link that works for `STORAGE_SIGNED_URL_TTL` seconds (default 300), made when the list is requested.
- A document waiting for review is replaced by a new upload of the same type (the old files are deleted). An approved document is not replaced (409). Rejected and expired ones stay as history. When the last required document arrives, a driver whose status is `incomplete` or `rejected` goes to `pending` (audited as the driver); a suspended or approved driver's status is never changed by an upload.
- Document types are master data (`documentTypes`, `npm run seed:document-types`): driving licence and government ID to start with. The seed never overwrites a type that exists. Which documents the product must collect is still to be confirmed. The government ID has no number field on purpose (Aadhaar numbers must not be stored).
### Admin sign-in and driver review

- **Admin sign-in:** `POST /admin/auth/login` (email and password) returns an admin access token (`ADMIN_JWT_SECRET`, audience `dailyride:admin`, `ADMIN_ACCESS_TTL`, default 30 minutes). There is no refresh token: an admin signs in again. Passenger and driver tokens do not work on admin endpoints and the other way round. Wrong email and wrong password give the same 401 and take the same time. Attempts are limited per email (10 in 15 minutes) and per IP, and sign-in is refused if the counter store is down. Passwords are scrypt hashes; a weaker hash is upgraded on the next sign-in.
- **First password:** the seeded admin has `mustChangePassword`. Until it is replaced with `POST /admin/auth/change-password` (current and new password, strength rules, 5 attempts in 15 minutes), every other admin endpoint answers 403 `PASSWORD_CHANGE_REQUIRED`. Changing the password ends all older tokens of that admin.
- **Permissions are read on every request** (`loadAdminAccess`), so deactivating an admin or removing a permission works at once. Not done yet: two-factor sign-in (the `twoFactorSecretEncrypted` field exists, the policy is task H07) and sign-out (a token simply expires).
- **Review queue:** `GET /admin/drivers?status=pending` (`drivers.read`), oldest change first, with page and limit. `GET /admin/drivers/:userId` shows the driver, the account and every document with private links and the **full document number**. Each look at a driver is written to the audit log (`driver.kyc_viewed`, who and which documents, never the number).
- **Decisions** (`drivers.review`): `POST /admin/driver-documents/:id/approve|reject` and `POST /admin/drivers/:userId/approve|reject`. A document is decided once (`pending` to `approved` or `rejected`); an expired document cannot be approved. Rejecting a document while the driver is in review also rejects the driver, with the same reason, so that the replacement upload puts them back in review. Approving a driver needs every required document approved and not expired, and only a driver in review can be approved (bringing a suspended driver back is a different permission, `drivers.manage`). Each decision and its audit entry are written in one transaction; two admins deciding at once cannot both win.
- **Reason codes:** a rejection carries `reason_code` (`DOCUMENT_UNREADABLE`, `DOCUMENT_EXPIRED`, `DOCUMENT_MISMATCH`, `DOCUMENT_INVALID`, `DOCUMENT_MISSING`, `OTHER`) and a note (up to 300 characters, required for `OTHER`). The driver sees the code (apps can show it in their language) and an English sentence made from it.
### Vehicles (Car and Bike)

- **Vehicle types** are master data (`vehicleTypes`): Car (up to 6 passenger seats) and Bike. Seed with `npm run vehicle-types -- seed`. **Bike starts switched off** because paid bike rides need a legal approval; it can only be switched on with the reference of that approval: `npm run vehicle-types -- enable --type BIKE --legal-ref "order no." --reason "why"`. Every change is audited. A switched-off type cannot be registered or approved. Existing vehicles are not changed, and each city has its own switch too (`npm run city-config`).
- **A bike carries exactly one passenger.** This is a rule in code (`vehicle-rules.ts`), not only a database value: it holds when a bike is added or changed, when it is approved, for the bike type itself, and for documents saved and update queries in the model. The driver is never counted as a seat.
- **Driver endpoints** (driver app, registered driver): `GET /driver/vehicle-types`, `GET|POST /driver/vehicles`, `GET|PUT /driver/vehicles/:vehicleId`, `POST /driver/vehicles/:vehicleId/documents`. Another driver's vehicle is a 404. The registration number is normalised (`GJ 05 AB 1234` to `GJ05AB1234`, also the BH series) and unique across all drivers. At most 5 vehicles per driver (held under parallel requests by a unique slot) and one default (unique too). Make, model, year, number and seats can only change while the vehicle is `incomplete` or `rejected`.
- **Vehicle documents** (RC, insurance, PUC, photo; `GET /driver/document-types?applies_to=vehicle`) use the same upload checks as driver documents and are stored under `kyc/<driver>/vehicles/<vehicle>/`. When the last required one arrives, the vehicle goes from `incomplete` (or `rejected`) to `pending`.
- **Review** (`vehicles.review`): `GET /admin/vehicles`, `GET /admin/vehicles/:id` (documents with full numbers, looking is audited), `POST /admin/vehicle-documents/:id/approve|reject`, `POST /admin/vehicles/:id/approve` with `passenger_seats` (the number verified on the RC; it becomes `passengerSeatCapacity`, the only number rides use) and `/reject`. Approval needs every required vehicle document approved and not expired and the type switched on. Rejecting a document of a vehicle in review rejects the vehicle too. Driver documents and vehicle documents cannot be decided through each other's routes.
- States: `incomplete -> pending -> approved | rejected`, `rejected -> pending`, `approved -> suspended`, `suspended -> approved | pending`. Suspending (expired documents) and reactivating are later tasks.
## Model conventions

Build every collection schema with `createSchema()` (mutable) or `createAppendOnlySchema()` (ledgers, audit logs) from `src/database/schema-conventions.ts`:

- `createdAt` / `updatedAt` (UTC), a `schemaVersion` field, camelCase plural collection names, strict mode that throws on undeclared fields, and optimistic concurrency (a stale `save()` fails with a VersionError).
- Append-only schemas have no `updatedAt` and reject every update, delete, `bulkWrite` and re-save through Mongoose. This is an application guard. Production also limits the app user's permissions on those collections.
- Field helpers: `paiseField` (integer paise), `enumField` (shared enums), `refField`, `countField` and `geoPointSchema` (`[longitude, latitude]`, add the `2dsphere` index on the parent schema).
- Soft delete is opt-in (`softDeletePlugin`) and only for collections that must outlive a deletion request, which today is `users`. It never filters queries automatically: spread `NOT_DELETED` where needed.
- Register models with `defineModel()`.

## Conventions

- TypeScript strict mode, ES modules (`NodeNext`).
- Feature-first modules under `src/modules`. Business logic lives in services, not controllers or routes.
- Money is integer paise. Timestamps are UTC.
- Never commit secrets. `.env` is git-ignored.
- Work is delivered in small tasks, each ending with passing checks and user approval.
````
