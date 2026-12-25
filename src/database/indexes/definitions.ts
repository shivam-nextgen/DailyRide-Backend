/**
 * Versioned MongoDB index definitions: the single source of truth for every index.
 *
 * Rules:
 * - Indexes are NOT declared on Mongoose schemas and Mongoose never builds them on its own
 *   (createSchema sets autoIndex: false). They are created by `npm run db:indexes`, so production
 *   rollouts are deliberate and reviewable.
 * - A released migration is never edited. To add, change or remove an index, append a new
 *   migration with the next version number. Changing an index means dropping the old name and
 *   creating a new one in the same migration.
 * - Every index has an explicit, stable name.
 * - Migration v1 mirrors section 5 of the architecture document, with the two deliberate
 *   deviations noted below.
 */

/** Sort or geo index direction supported by MongoDB index definitions. */
export type IndexKeyDirection = 1 | -1 | '2dsphere';

/** Single index specification owned by a versioned migration. */
export interface IndexDefinition {
  collection: string;
  /** Stable explicit name, unique within the collection. */
  name: string;
  /** Field order matters for compound indexes. */
  key: Readonly<Record<string, IndexKeyDirection>>;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Readonly<Record<string, unknown>>;
}

/** Reference to a previously created index removed by a later migration. */
export interface DroppedIndex {
  collection: string;
  name: string;
}

/** Versioned index migration unit applied sequentially by `applyIndexMigrations`. */
export interface IndexMigration {
  /** Positive integer, strictly increasing, no gaps required. */
  version: number;
  description: string;
  create: readonly IndexDefinition[];
  drop?: readonly DroppedIndex[];
}

const asc = 1 as const;
const desc = -1 as const;
const geo = '2dsphere' as const;

function index(
  collection: string,
  name: string,
  key: IndexDefinition['key'],
  options: Omit<IndexDefinition, 'collection' | 'name' | 'key'> = {},
): IndexDefinition {
  return { collection, name, key, ...options };
}

const unique = { unique: true } as const;
const sparseUnique = { unique: true, sparse: true } as const;

/**
 * v1 deviations from the architecture document, on purpose:
 *
 * 1. `bookings.expiresAt` is a plain partial index for the expiry job, not a TTL index.
 *    A TTL index would make MongoDB DELETE pending bookings at expiry, before the job has released
 *    the wallet hold and the capacity reservation, leaving both orphaned. Financial and booking
 *    records are never TTL-deleted (section 19.5).
 * 2. `rideTrackingPoints.recordedAt` has no TTL. The tracking retention period is still an
 *    open decision (section 16, item 13). A TTL is added by a later migration once it is decided.
 */
export const INDEX_MIGRATIONS: readonly IndexMigration[] = [
  {
    version: 1,
    description: 'Initial indexes from the architecture document (section 5)',
    create: [
      // Users and authentication
      index('users', 'mobile_unique', { mobile: asc }, unique), // single-role rule: one mobile, one account
      index('users', 'role_status_createdAt', { role: asc, status: asc, createdAt: desc }),
      index('otpVerifications', 'expiresAt_ttl', { expiresAt: asc }, { expireAfterSeconds: 0 }),
      index('userDevices', 'userId_deviceId_unique', { userId: asc, deviceId: asc }, unique),
      index('refreshTokens', 'tokenHash_unique', { tokenHash: asc }, unique), // lookup and replay detection
      index('refreshTokens', 'expiresAt_ttl', { expiresAt: asc }, { expireAfterSeconds: 0 }),
      index('emergencyContacts', 'userId', { userId: asc }),
      index('savedPlaces', 'location_2dsphere', { location: geo }),
      index('savedPlaces', 'userId', { userId: asc }),

      // Drivers, documents and vehicles
      index('driverProfiles', 'userId_unique', { userId: asc }, unique),
      index('driverProfiles', 'kycStatus', { kycStatus: asc }),
      index('driverDocuments', 'driverId_status', { driverId: asc, status: asc }),
      index('driverDocuments', 'expiryDate_status', { expiryDate: asc, status: asc }),
      index('vehicles', 'plateNumber_unique', { plateNumber: asc }, unique),
      index('vehicles', 'driverId_isActive', { driverId: asc, isActive: asc }),

      // Service areas and settings
      index('serviceAreas', 'boundary_2dsphere', { boundary: geo }),
      index('appSettings', 'key_unique', { key: asc }, unique),

      // Rides and segment capacity
      index('recurringRides', 'driverId_isActive', { driverId: asc, isActive: asc }),
      index('rides', 'routeGeometry_2dsphere', { 'route.geometry': geo }),
      index('rides', 'originLocation_2dsphere', { 'origin.location': geo }),
      index('rides', 'destinationLocation_2dsphere', { 'destination.location': geo }),
      index('rides', 'status_departureAt', { status: asc, departureAt: asc }),
      index('rides', 'driverId_departureAt_status', {
        driverId: asc,
        departureAt: asc,
        status: asc,
      }),
      index(
        'rideCapacitySegments',
        'rideId_segmentIndex_unique',
        { rideId: asc, segmentIndex: asc },
        unique,
      ),
      index('capacityReservations', 'bookingId_unique', { bookingId: asc }, unique), // one reservation per booking
      index('capacityReservations', 'rideId_status', { rideId: asc, status: asc }),

      // Bookings
      index('bookings', 'bookingCode_unique', { bookingCode: asc }, unique),
      index('bookings', 'rideId_status', { rideId: asc, status: asc }),
      index('bookings', 'passengerId_status_createdAt', {
        passengerId: asc,
        status: asc,
        createdAt: desc,
      }),
      index('bookings', 'driverId_status_createdAt', {
        driverId: asc,
        status: asc,
        createdAt: desc,
      }),
      index(
        'bookings',
        'expiry_pending_partial',
        { status: asc, expiresAt: asc },
        { partialFilterExpression: { status: { $in: ['pending', 'awaiting_driver'] } } },
      ),

      // Wallets and payments
      index('wallets', 'userId_unique', { userId: asc }, unique),
      index('walletTransactions', 'idempotencyKey_unique', { idempotencyKey: asc }, unique), // no duplicate ledger entries
      index('walletTransactions', 'walletId_createdAt', { walletId: asc, createdAt: desc }),
      index('walletTransactions', 'userId_createdAt', { userId: asc, createdAt: desc }),
      index('walletTransactions', 'referenceType_referenceId', {
        referenceType: asc,
        referenceId: asc,
      }),
      index('walletHolds', 'bookingId_unique', { bookingId: asc }, unique), // one hold per booking
      index('walletHolds', 'walletId_status', { walletId: asc, status: asc }),
      index('payments', 'gatewayOrderId_unique_sparse', { gatewayOrderId: asc }, sparseUnique),
      index('payments', 'gatewayPaymentId_unique_sparse', { gatewayPaymentId: asc }, sparseUnique),
      index('payments', 'idempotencyKey_unique', { idempotencyKey: asc }, unique),
      index('payments', 'userId_createdAt', { userId: asc, createdAt: desc }),
      index('refunds', 'gatewayRefundId_unique_sparse', { gatewayRefundId: asc }, sparseUnique),
      index('webhookEvents', 'provider_eventId_unique', { provider: asc, eventId: asc }, unique), // webhook dedupe
      index('payoutRequests', 'driverId_createdAt', { driverId: asc, createdAt: desc }),
      index('payoutRequests', 'idempotencyKey_unique', { idempotencyKey: asc }, unique),
      index(
        'payoutRequests',
        'gatewayPayoutId_unique_sparse',
        { gatewayPayoutId: asc },
        sparseUnique,
      ),

      // Tracking
      index('rideTrackingPoints', 'rideId_recordedAt', { rideId: asc, recordedAt: desc }),
      index('rideTrackingPoints', 'location_2dsphere', { location: geo }),
      index('routeDeviations', 'rideId_detectedAt', { rideId: asc, detectedAt: desc }),
      index('routeDeviations', 'location_2dsphere', { location: geo }),

      // Engagement, support and administration
      index('reviews', 'bookingId_reviewerId_unique', { bookingId: asc, reviewerId: asc }, unique),
      index('notifications', 'userId_createdAt', { userId: asc, createdAt: desc }),
      index('sosAlerts', 'status_createdAt', { status: asc, createdAt: desc }),
      index('sosAlerts', 'location_2dsphere', { location: geo }),
      index('ticketMessages', 'ticketId_createdAt', { ticketId: asc, createdAt: asc }),
      index(
        'blockedUsers',
        'userId_blockedUserId_unique',
        { userId: asc, blockedUserId: asc },
        unique,
      ),
      index('admins', 'email_unique', { email: asc }, unique),
      index('cmsPages', 'slug_unique', { slug: asc }, unique),
      index('auditLogs', 'entity_entityId_createdAt', {
        entity: asc,
        entityId: asc,
        createdAt: desc,
      }),
      index('auditLogs', 'actorId_createdAt', { actorId: asc, createdAt: desc }),
    ],
  },
  {
    version: 2,
    description: 'RBAC: unique role names, unique role-permission pairs, admins by role (B04)',
    create: [
      index('roles', 'name_unique', { name: asc }, unique),
      index(
        'rolePermissions',
        'roleId_permissionKey_unique',
        { roleId: asc, permissionKey: asc },
        unique,
      ),
      index('admins', 'roleId', { roleId: asc }),
      // At most one admin can ever be created by the bootstrap command, even if it runs concurrently.
      index(
        'admins',
        'bootstrap_once_unique',
        { bootstrap: asc },
        { unique: true, partialFilterExpression: { bootstrap: true } },
      ),
    ],
  },
  {
    version: 3,
    description: 'Country, state and city catalog: unique codes and active-city listing (B05)',
    create: [
      index('countries', 'countryCode_unique', { countryCode: asc }, unique),
      index('states', 'countryCode_stateCode_unique', { countryCode: asc, stateCode: asc }, unique),
      index(
        'cities',
        'countryCode_stateCode_cityCode_unique',
        { countryCode: asc, stateCode: asc, cityCode: asc },
        unique,
      ),
      index('cities', 'status_name', { status: asc, name: asc }),
    ],
  },
  {
    version: 4,
    description: 'Service-area versions: unique version numbers, one active version per zone (B06)',
    create: [
      index(
        'serviceAreas',
        'cityId_zoneCode_version_unique',
        { cityId: asc, zoneCode: asc, version: asc },
        unique,
      ),
      // At most one live version per zone: activating a new version retires the old one in the same transaction.
      index(
        'serviceAreas',
        'cityId_zoneCode_active_unique',
        { cityId: asc, zoneCode: asc },
        { unique: true, partialFilterExpression: { status: 'active' } },
      ),
      index('serviceAreas', 'status_cityId', { status: asc, cityId: asc }),
    ],
  },
  {
    version: 5,
    description:
      'City configuration versions: unique version numbers, one active version per city (B07)',
    create: [
      index('cityConfigs', 'cityId_version_unique', { cityId: asc, version: asc }, unique),
      // At most one live configuration per city. Publishing a new version retires the old one in the same transaction.
      index(
        'cityConfigs',
        'cityId_active_unique',
        { cityId: asc },
        { unique: true, partialFilterExpression: { status: 'active' } },
      ),
    ],
  },
  {
    version: 6,
    description: 'OTP verification: at most one unused code per mobile, purpose and role (C02)',
    create: [
      index(
        'otpVerifications',
        'otp_active_unique',
        { mobile: asc, purpose: asc, appRole: asc },
        { unique: true, partialFilterExpression: { isUsed: false } },
      ),
    ],
  },
  {
    version: 7,
    description: 'Sessions: refresh-token chains per user and device, push-token ownership (C03)',
    create: [
      // Revoking a session, replacing a device's session and revoking all of a user's sessions.
      index('refreshTokens', 'userId_deviceId_familyId', {
        userId: asc,
        deviceId: asc,
        familyId: asc,
      }),
      // Removing a push token from its previous owner when another user signs in on that phone.
      index('userDevices', 'fcmToken_sparse', { fcmToken: asc }, { sparse: true }),
    ],
  },
  {
    version: 8,
    description:
      'Driver documents: document type codes, one current document per driver and type (C07)',
    create: [
      index('documentTypes', 'code_unique', { code: asc }, unique),
      // The list shown to the driver: active types of one kind in display order.
      index('documentTypes', 'appliesTo_isActive_sortOrder', {
        appliesTo: asc,
        isActive: asc,
        sortOrder: asc,
      }),
      // At most one pending or approved document per driver and type. Rejected and expired ones stay as history.
      index(
        'driverDocuments',
        'driverId_documentTypeId_current_unique',
        { driverId: asc, documentTypeId: asc },
        { unique: true, partialFilterExpression: { status: { $in: ['pending', 'approved'] } } },
      ),
    ],
  },
  {
    version: 9,
    description: 'Driver review queue: drivers by review status, oldest change first (C08)',
    create: [
      // Matches the queue's sort (oldest change first, then id), so a page is read from the index without sorting.
      index('driverProfiles', 'kycStatus_updatedAt_id', {
        kycStatus: asc,
        updatedAt: asc,
        _id: asc,
      }),
    ],
  },
  {
    version: 10,
    description:
      'Vehicles: vehicle types, a vehicle limit and one default per driver, vehicle documents, review queue (C09)',
    create: [
      index('vehicleTypes', 'code_unique', { code: asc }, unique),
      // Each vehicle of a driver takes one of a few slots, which caps the number of vehicles under parallel requests.
      index('vehicles', 'driverId_slot_unique', { driverId: asc, slot: asc }, unique),
      index(
        'vehicles',
        'driverId_default_unique',
        { driverId: asc },
        { unique: true, partialFilterExpression: { isDefault: true } },
      ),
      index('vehicles', 'status_updatedAt_id', { status: asc, updatedAt: asc, _id: asc }),
      // One current document per driver, vehicle and type. Driver documents have no vehicleId (indexed as null).
      index(
        'driverDocuments',
        'driverId_vehicleId_documentTypeId_current_unique',
        { driverId: asc, vehicleId: asc, documentTypeId: asc },
        { unique: true, partialFilterExpression: { status: { $in: ['pending', 'approved'] } } },
      ),
    ],
    // Replaced by the index above, which also tells the documents of different vehicles apart.
    drop: [{ collection: 'driverDocuments', name: 'driverId_documentTypeId_current_unique' }],
  },
  {
    version: 11,
    description: 'Rides: multi-city search index by city, status and departure time (D05)',
    create: [
      index('rides', 'cityId_status_departureAt', {
        cityId: asc,
        status: asc,
        departureAt: asc,
      }),
    ],
  },
  {
    version: 12,
    description:
      'Recurring rides: active templates by driver and idempotent ride occurrence key (D06)',
    create: [
      index(
        'rides',
        'recurringOccurrenceKey_unique_sparse',
        { recurringOccurrenceKey: asc },
        sparseUnique,
      ),
    ],
  },
  {
    version: 13,
    description: 'Transactional outbox events for reliable async dispatch (F04)',
    create: [
      index('outboxEvents', 'dedupeKey_unique', { dedupeKey: asc }, unique),
      index('outboxEvents', 'status_createdAt', { status: asc, createdAt: asc }),
    ],
  },
  {
    version: 14,
    description: 'Booking quotes: passenger history and TTL cleanup for ephemeral quotes (F05)',
    create: [
      index('bookingQuotes', 'passengerId_createdAt', { passengerId: asc, createdAt: desc }),
      index('bookingQuotes', 'expiresAt_ttl', { expiresAt: asc }, { expireAfterSeconds: 0 }),
    ],
  },
  {
    version: 15,
    description: 'Bookings: sparse unique idempotency key for duplicate-safe creation (F06)',
    create: [
      index('bookings', 'idempotencyKey_unique_sparse', { idempotencyKey: asc }, sparseUnique),
    ],
  },
  {
    version: 16,
    description: 'Tracking retention: 30-day TTL on sampled rideTrackingPoints (G05)',
    create: [
      index(
        'rideTrackingPoints',
        'recordedAt_ttl',
        { recordedAt: asc },
        { expireAfterSeconds: 30 * 24 * 3600 },
      ),
    ],
  },
  {
    version: 17,
    description: 'Reviews: indexed public lookup by reviewee and moderation status (G08)',
    create: [
      index('reviews', 'revieweeId_moderationStatus_createdAt', {
        revieweeId: asc,
        moderationStatus: asc,
        createdAt: desc,
      }),
    ],
  },
  {
    version: 18,
    description: 'Support tickets: user history, admin queue, and assignee lookup (G09)',
    create: [
      index('supportTickets', 'ticketCode_unique', { ticketCode: asc }, unique),
      index('supportTickets', 'userId_createdAt', { userId: asc, createdAt: desc }),
      index('supportTickets', 'status_priority_createdAt', {
        status: asc,
        priority: asc,
        createdAt: asc,
      }),
      index('supportTickets', 'assignedAdminId_status', { assignedAdminId: asc, status: asc }),
    ],
  },
  {
    version: 19,
    description: 'Vehicles: allow at most one Bike and one Car per driver',
    create: [
      index(
        'vehicles',
        'driverId_vehicleTypeCode_unique',
        { driverId: asc, vehicleTypeCode: asc },
        unique,
      ),
    ],
  },
  {
    version: 20,
    description:
      'Wallets: separate passenger spending wallet and driver earnings wallet per account',
    create: [index('wallets', 'userId_ownerRole_unique', { userId: asc, ownerRole: asc }, unique)],
    drop: [{ collection: 'wallets', name: 'userId_unique' }],
  },
  {
    version: 21,
    description: 'Driver payout accounts: one saved bank/UPI payout destination per driver',
    create: [index('driverPayoutAccounts', 'driverId_unique', { driverId: asc }, unique)],
  },
];
