# Daily Ride City Launch Readiness Checklist — Surat (I08)

> **Status:** Checklist prepared for **Surat (Gujarat, India)**. All legal, regulatory, insurance, and operational contacts require explicit business/ops sign-off (**PENDING**) before activating the city in production.

## 1. Platform Configuration & Seed Sign-Off

| Gate                           | Command / Source                                                 | Required State                                                                                                      | Status    | Owner             |
| ------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------- | ----------------- |
| Country / State / City catalog | `npm run seed:catalog`                                           | `IN` / `GJ` / `SURAT` seeded (`active` only at launch)                                                              | _PENDING_ | Ops               |
| Service-area polygon           | `npm run seed:service-areas`                                     | Approved Surat boundary active (`status: active`, valid `2dsphere`)                                                 | _PENDING_ | Ops / Product     |
| City config (`cityConfigs`)    | `npm run seed:city-configs` / `PUT /admin/cities/:cityId/config` | `INR`, `Asia/Kolkata`, commission (`5%` default), `minFarePaise`, `maxDetourMeters`, Bike & Car fare bands verified | _PENDING_ | Finance / Product |
| Document types & Vehicle types | `npm run seed:document-types`, `npm run vehicle-types`           | Approved KYC document list & vehicle limits seeded                                                                  | _PENDING_ | Compliance        |
| Global booking settings        | `GET/PUT /admin/settings/booking`                                | Approval timeout, cancellation windows/fees, driver strike threshold (`3`) verified                                 | _PENDING_ | Ops               |

## 2. Legal, Regulatory & Vehicle Approvals

| Item                                             | Requirement                                                                                                                     | Status      | Signed Off By     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ----------- | ----------------- |
| Ride-sharing / carpool legal opinion (Gujarat)   | Written legal clearance for cost-sharing model & platform commission                                                            | _PENDING_   | Legal             |
| Bike-pool / two-wheeler legality flag            | Confirm `vehicles.BIKE.enabled` in Surat `cityConfigs` matches Gujarat regulations (code enforces max 1 passenger seat on Bike) | _PENDING_   | Legal             |
| Commercial / passenger insurance                 | Policy / user-disclosure terms reviewed for both Car and Bike rides                                                             | _PENDING_   | Legal / Insurance |
| Terms of Service, Privacy Policy & Refund Policy | Published and linked in Passenger & Driver apps (`en`, `hi`, `gu`)                                                              | _PENDING_   | Legal             |
| DLT SMS templates (India / TRAI)                 | Production `MSG91`/`Twilio` approved sender ID + OTP template (`SMS_PROVIDER != fake                                            | evolution`) | _PENDING_         | Comms / Ops |

## 3. Operations, Support & Emergency Escalation

| Item                             | Requirement                                                                                             | Status    | Owner          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- | --------- | -------------- |
| Support desk staffing            | Hours of operation, SLA targets, `support.read` / `support.manage` admin accounts provisioned with MFA  | _PENDING_ | Support Lead   |
| Support contact channels         | Helpline number, support email, in-app ticket queue (`G09`) tested end-to-end                           | _PENDING_ | Support Lead   |
| SOS emergency escalation (`G10`) | 24x7 escalation roster, local Surat emergency helpline numbers, SMS/push/email delivery verified        | _PENDING_ | Safety Lead    |
| Finance payout & exception desk  | Process owner for `settlement_exception` alerts, RazorpayX payouts, and daily H03 reconciliation alerts | _PENDING_ | Finance        |
| Driver KYC review SLA            | `drivers.read` / `drivers.review` reviewers trained on `ReviewReasonCode` rejection policy              | _PENDING_ | Trust & Safety |

## 4. Multi-City Expansion Template

Repeat sections 1–3 for every subsequent Indian city before flipping `city.status = 'active'` and publishing its live `serviceAreas` + `cityConfigs` version.
