# DailyRide-Backend

Backend for Daily Ride, a daily-commute carpooling platform. Stack: Node.js 24 LTS, Express 5, TypeScript, MongoDB (Mongoose), Redis (BullMQ), Socket.IO.

## Requirements

- Node.js 24 (see `.nvmrc`)
- npm 10 or newer

## Setup

```bash
npm ci
```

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
