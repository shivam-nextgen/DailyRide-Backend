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
| `npm run build`                   | Compile production code into `dist/` |

More scripts (tests, OpenAPI, dev server) are added by later tasks.

## API documentation (OpenAPI 3.1)

The contract is `src/docs/openapi.yaml` and is the single source of truth. Swagger UI is at `/docs` and the raw JSON at `/docs.json`. Both are on by default outside production and off in production unless `SWAGGER_ENABLED=true`. `npm run openapi:lint` validates the file against the OpenAPI 3.1 schema and the project rules (unique `operationId`, summary, declared tags, success and error responses, resolvable `\`). `npm run build` copies the YAML into `dist/docs`.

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

## Conventions

- TypeScript strict mode, ES modules (`NodeNext`).
- Feature-first modules under `src/modules`. Business logic lives in services, not controllers or routes.
- Money is integer paise. Timestamps are UTC.
- Never commit secrets. `.env` is git-ignored.
- Work is delivered in small tasks, each ending with passing checks and user approval.
````
