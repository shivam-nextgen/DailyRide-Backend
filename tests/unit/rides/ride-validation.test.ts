import {
  createRideBodySchema,
  listDriverRidesQuerySchema,
  rideParamsSchema,
} from '../../../src/modules/rides/ride.validation.js';
import { fixedClock } from '../../../src/utils/date.js';

describe('createRideBodySchema', () => {
  const clock = fixedClock('2030-06-01T10:00:00Z');
  const schema = createRideBodySchema(clock);
  const valid = {
    vehicle_id: '507f1f77bcf86cd799439011',
    origin: { address: '  Surat   Station ', location: [72.8407, 21.2049] },
    destination: { address: 'Vesu VIP Road', location: [72.7711, 21.1418] },
    departure_at: '2030-06-01T10:30:00Z',
    total_passenger_seats: 3,
    price_per_seat_full_route_paise: 12_000,
    booking_mode: 'instant',
  };

  it('parses a valid ride request and applies defaults', () => {
    const parsed = schema.parse(valid);
    expect(parsed.origin.address).toBe('Surat Station');
    expect(parsed.departure_at).toEqual(new Date('2030-06-01T10:30:00Z'));
    expect(parsed.waypoints).toEqual([]);
    expect(parsed.women_only).toBe(false);
    expect(parsed.driver_detour_limit_meters).toBe(0);
    expect(parsed.rules).toEqual([]);
  });

  it.each([
    ['departure too soon (<10 min)', { departure_at: '2030-06-01T10:05:00Z' }],
    ['departure too far (>30 days)', { departure_at: '2030-07-05T10:00:00Z' }],
    ['departure without timezone offset', { departure_at: '2030-06-01T10:30:00' }],
    ['floating-point price', { price_per_seat_full_route_paise: 99.5 }],
    ['zero price', { price_per_seat_full_route_paise: 0 }],
    ['zero seats', { total_passenger_seats: 0 }],
    ['too many seats', { total_passenger_seats: 11 }],
    ['negative detour', { driver_detour_limit_meters: -100 }],
    ['invalid booking mode', { booking_mode: 'manual' }],
    ['out-of-range coordinate', { origin: { address: 'Bad', location: [190, 21.2] } }],
    ['unknown field (client cannot inject status or route)', { status: 'started' }],
    [
      'too many waypoints',
      {
        waypoints: Array.from({ length: 6 }, (_, i) => ({
          address: `Stop ${String(i)}`,
          location: [72.8, 21.2],
        })),
      },
    ],
    ['rule with control chars', { rules: ['No\nSmoking'] }],
  ])('rejects %s', (_name, override) => {
    expect(schema.safeParse({ ...valid, ...override }).success).toBe(false);
  });
});

describe('ride params & list query', () => {
  it('validates ObjectId rideId and list pagination/status', () => {
    expect(rideParamsSchema.safeParse({ rideId: '507f1f77bcf86cd799439011' }).success).toBe(true);
    expect(rideParamsSchema.safeParse({ rideId: 'bad-id' }).success).toBe(false);
    expect(
      listDriverRidesQuerySchema.parse({ status: 'scheduled', page: '2', limit: '10' }),
    ).toEqual({
      status: 'scheduled',
      page: 2,
      limit: 10,
    });
    expect(listDriverRidesQuerySchema.safeParse({ status: 'unknown' }).success).toBe(false);
  });
});
