# Daily Ride — Driver KYC Onboarding Screen-by-Screen API Guide

> **Base URL:** `<SERVER_ORIGIN>/api/v1`  
> **Auth:** `Authorization: Bearer <accessToken>` on all protected routes  
> **OpenAPI Spec:** `<SERVER_ORIGIN>/docs.json` (`118` routes)  
> **Postman Collection:** `docs/postman/DailyRide-Backend.postman_collection.json`

---

## Dynamic Mandatory vs Optional Rule

Never hardcode `document_type_id` or mandatory steps in the mobile app.  
Always fetch **`GET /driver/onboarding/summary`** (or **`GET /driver/document-types?applies_to=driver|vehicle`**) first:

- Show **mandatory** UI + block progression only when `isRequired === true && isActive === true`.
- Allow **skip / optional** upload when `isRequired === false` (for example `VEHICLE_PUC` or `VEHICLE_INSURANCE`).
- If an Admin updates a document type via `/admin/document-types`, the change reflects **immediately** in the driver app without any app deployment.
- **`DRIVER_SELFIE`** is a **separate mandatory KYC document** — distinct from the profile photo uploaded via `PUT /users/me`.

---

## Pre-Step — Auth & Dual-Role Entry

| Action                                                  | Method & Endpoint             | Body / Notes                                                                                        |
| ------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------- |
| Send OTP                                                | `POST /auth/send-otp`         | `{ "mobile": "+919876543210", "app_role": "driver" }`                                               |
| Verify OTP                                              | `POST /auth/verify-otp`       | `{ "mobile", "app_role", "otp", "device" }` → returns `accessToken`, `refreshToken`, `user.roles[]` |
| Enable Driver Role _(existing Passenger, 18+ required)_ | `POST /users/me/roles/enable` | `{ "role": "driver" }`                                                                              |
| Switch Active Mode                                      | `POST /users/me/switch-role`  | `{ "role": "driver" }` → returns rotated `accessToken`                                              |
| Register Driver Profile _(first time only)_             | `POST /driver/register`       | `{}` (empty body)                                                                                   |

---

## Image 1 Screens — Driver Personal KYC

| Screen # | Screen Name                                      | API to Call                      | Request Type & Payload Fields                                                                                                                                                                                                                                                                               |
| -------- | ------------------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0**    | **KYC Verification Overview**                    | `GET /driver/onboarding/summary` | Returns `kycStatus`, `driverSelfieStatus`, `steps` (6 booleans), `completedSteps`, `totalSteps`, dynamic `driverDocuments[]`, `vehicles[].documents[]`, `payoutAccountSaved`                                                                                                                                |
| **1**    | **Personal Info (Step 1/7)**                     | `PUT /users/me`                  | `application/json` (or `multipart/form-data` if also updating `photo`):<br>`name`, `dob` (`YYYY-MM-DD`, **18+ required for drivers**), `gender`, `email`, `address`, `city`, `pincode` (6 digits), `emergency_contact` (`+91...`)                                                                           |
| **2**    | **Driver Selfie Capture (Step 2/7)**             | `POST /driver/documents`         | **`multipart/form-data`:**<br>• `document_type_id`: ID of **`DRIVER_SELFIE`**<br>• `file_front`: JPEG / PNG / WebP / PDF (max 5 MB)                                                                                                                                                                         |
| **3–4**  | **Driving Licence Front & Back (Steps 3–4/7)**   | `POST /driver/documents`         | **`multipart/form-data`:**<br>• `document_type_id`: ID of **`DRIVING_LICENCE`**<br>• `document_number`: DL number (stored AES-256-GCM encrypted)<br>• `expiry_date`: `YYYY-MM-DD` (future date)<br>• `vehicle_class`: optional (e.g. `"LMV / MCWG"`)<br>• `file_front`: required<br>• `file_back`: optional |
| **5**    | **Identity Document — Aadhaar / PAN (Step 5/7)** | `POST /driver/documents`         | **`multipart/form-data`:**<br>• **Aadhaar:** `document_type_id` = **`AADHAAR_CARD`**, `file_front`, `file_back` _(no full Aadhaar number accepted — `hasNumber: false`)_<br>• **PAN:** `document_type_id` = **`PAN_CARD`**, `document_number` (encrypted), `file_front`                                     |

### Optional OCR & Document Helpers (Steps 2–5)

| Action                                   | Method & Endpoint                              | Notes                                                                                                                                                                                              |
| ---------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List uploaded driver & vehicle documents | `GET /driver/documents`                        | Includes signed URLs (`urlExpiresInSeconds`), masked numbers, OCR status & flags                                                                                                                   |
| Save driver OCR correction               | `PUT /driver/documents/:documentId/correction` | JSON: `{ holder_name?, owner_name?, dob?, expiry_date?, plate_number?, manufacturer?, model?, document_number? }` _(never auto-approves; `409` if already approved; full Aadhaar number stripped)_ |

---

## Image 2 Screens — Vehicle & Payout Account

| Screen # | Screen Name                                                       | API to Call                                                                                           | Request Type & Payload Fields                                                                                                                                                                                                                                                                                                                                                                              |
| -------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **6**    | **Vehicle Information (Step 6/7)**                                | `GET /driver/vehicle-types`<br>`POST /driver/vehicles`<br>_(edit: `PUT /driver/vehicles/:vehicleId`)_ | `application/json`:<br>`{ "vehicle_type_code": "CAR", "make": "Honda", "model": "City", "color": "White", "year": 2024, "fuel_type": "cng", "plate_number": "GJ05AB1234", "passenger_seats": 4, "ac_available": true }`<br>• `fuel_type` (optional): `"petrol" \| "diesel" \| "cng" \| "ev"`<br>• Max **1 Bike + 1 Car** per driver (Bike locked to `1` seat)<br>• Save returned `data.id` as `:vehicleId` |
| **7**    | **Vehicle RC Upload**                                             | `POST /driver/vehicles/:vehicleId/documents`                                                          | **`multipart/form-data`:**<br>• `document_type_id`: ID of **`VEHICLE_RC`**<br>• `document_number`: RC number (encrypted)<br>• `expiry_date`: `YYYY-MM-DD`<br>• `file_front`: image or PDF (max 5 MB)<br>• `file_back`: optional                                                                                                                                                                            |
| **8**    | **Insurance Document Upload** _(optional if `isRequired: false`)_ | `POST /driver/vehicles/:vehicleId/documents`                                                          | **`multipart/form-data`:**<br>• `document_type_id`: ID of **`VEHICLE_INSURANCE`**<br>• `document_number`: policy number (encrypted)<br>• `expiry_date`: `YYYY-MM-DD`<br>• `file_front`: image or PDF                                                                                                                                                                                                       |
| **9**    | **PUC Certificate Upload** _(optional if `isRequired: false`)_    | `POST /driver/vehicles/:vehicleId/documents`                                                          | **`multipart/form-data`:**<br>• `document_type_id`: ID of **`VEHICLE_PUC`**<br>• `expiry_date`: `YYYY-MM-DD`<br>• `document_number`: send only if Admin sets `hasNumber: true`<br>• `file_front`: image or PDF                                                                                                                                                                                             |
| **10**   | **Vehicle Photos Upload (4 tiles)**                               | `POST /driver/vehicles/:vehicleId/documents`                                                          | **`multipart/form-data`:**<br>• `document_type_id`: ID of **`VEHICLE_PHOTO`**<br>• `file_front`: Front + Number Plate (required)<br>• `file_back`: Rear + Number Plate (optional)<br>• `file_side`: Side Profile (optional)<br>• `file_interior`: Interior (optional)<br>_All 4 photos upload in one single request!_                                                                                      |
| **11**   | **Bank Account & UPI Details (Step 7/7)**                         | `GET /driver/payout-account`<br>`PUT /driver/payout-account`                                          | `application/json`:<br>• **Bank:** `{ "method": "bank", "account_holder_name": "Rohan Patel", "account_number": "50100482918442", "ifsc_code": "HDFC0001234" }` _(account number encrypted at rest, returned masked as `****8442`)_<br>• **UPI:** `{ "method": "upi", "upi_id": "rohan@okaxis" }`                                                                                                          |

---

## Final Review & Status Polling (After Step 7)

| Screen / Action                   | Method & Endpoint                 |
| --------------------------------- | --------------------------------- |
| Overall Onboarding Review Summary | `GET /driver/onboarding/summary`  |
| Driver KYC Status                 | `GET /driver/verification-status` |
| Driver's Vehicles List            | `GET /driver/vehicles`            |
| Driver's Documents List           | `GET /driver/documents`           |

---

## Private Cloudflare R2 Storage Layout

All uploads for a user are organized under one folder inside the **`dailyride`** private bucket:

```text
dailyride/
└── <first5mobile>_<firstName>/          # e.g. 98765_Asha (fallback: 98765_user)
    ├── profilePic/<uuid>.jpg            # PUT /users/me (profile photo)
    ├── kyc/<uuid>.pdf                   # POST /driver/documents (selfie, DL, Aadhaar, PAN)
    └── vehicles/<vehicleId>/<uuid>.pdf  # POST /driver/vehicles/:vehicleId/documents
```

- Every file is served via short-lived signed URLs (`STORAGE_SIGNED_URL_TTL`, default `300s`).
- Accepted formats:
  - Profile photo (`PUT /users/me`): **JPEG, PNG, WebP** (max `2 MB`).
  - KYC & Vehicle documents: **JPEG, PNG, WebP, PDF** (`%PDF-`, max `5 MB`).

---

## Admin Panel APIs (Dynamic Configuration & Review)

| Feature                                                                                                         | Method & Endpoint                                                                                                                                                                                          | Permission                        |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Manage Driver & Vehicle Document Types (`is_required`, `is_active`, `has_expiry`, `has_number`)                 | `GET / POST /admin/document-types`<br>`PUT /admin/document-types/:documentTypeId`                                                                                                                          | `masterdata.manage`               |
| Manage Dynamic Vehicle Types (`CAR`, `BIKE`, `AUTO`, etc.)                                                      | `GET / POST /admin/vehicle-types`<br>`PUT /admin/vehicle-types/:code`                                                                                                                                      | `masterdata.manage`               |
| Review Driver KYC & Documents (shows `frontUrl`, `backUrl`, `sideUrl`, `interiorUrl`, `vehicleClass`, OCR data) | `GET /admin/drivers?status=&search=&page=&limit=`<br>`GET /admin/drivers/:userId`<br>`POST /admin/driver-documents/:documentId/approve\|reject`<br>`POST /admin/drivers/:userId/approve\|reject`           | `drivers.read` / `drivers.review` |
| Review Vehicles & Vehicle Documents                                                                             | `GET /admin/vehicles?status=&search=&page=&limit=`<br>`GET /admin/vehicles/:vehicleId`<br>`POST /admin/vehicle-documents/:documentId/approve\|reject`<br>`POST /admin/vehicles/:vehicleId/approve\|reject` | `vehicles.review`                 |
| Suspend / Reactivate Driver or Vehicle                                                                          | `POST /admin/drivers/:userId/suspend\|reactivate`<br>`POST /admin/vehicles/:vehicleId/suspend\|reactivate`                                                                                                 | `drivers.manage`                  |
| Audit Trail                                                                                                     | `GET /admin/audit-logs`                                                                                                                                                                                    | `audit.read`                      |
| Dashboard Summary KPIs                                                                                          | `GET /admin/dashboard/summary`                                                                                                                                                                             | `dashboard.view`                  |
