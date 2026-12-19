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

## Local MongoDB (replica set)

Transactions need a replica set. Start a single-node one with Docker:

````bash
npm run db:setup   # docker compose up -d --wait mongodb (initiates rs0 on first start)
npm run db:down    # stop it (data is kept in a Docker volume)
```n
It listens on `localhost:27018` (not 27017, to avoid clashing with other local MongoDB instances). The default `MONGODB_URI` already points to it. Integration tests use the `dailyride_test` database.

## Scripts

| Script                            | Purpose                              |
| --------------------------------- | ------------------------------------ |
| `npm run format` / `format:check` | Write / verify Prettier formatting   |
| `npm run lint`                    | ESLint (type-aware)                  |
| `npm run typecheck`               | TypeScript strict check, no emit     |
| `npm run build`                   | Compile production code into `dist/` |

More scripts (tests, OpenAPI, dev server) are added by later tasks.

## Conventions

- TypeScript strict mode, ES modules (`NodeNext`).
- Feature-first modules under `src/modules`. Business logic lives in services, not controllers or routes.
- Money is integer paise. Timestamps are UTC.
- Never commit secrets. `.env` is git-ignored.
- Work is delivered in small tasks, each ending with passing checks and user approval.
````
