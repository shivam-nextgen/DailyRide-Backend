import { matchPickupDropToRoute } from '../../../src/modules/rides/route-matching.js';
import {
  createRideBodySchema,
  updateRideBodySchema,
} from '../../../src/modules/rides/ride.validation.js';
import { cityConfigPatchSchema } from '../../../src/modules/city-config/city-config.validation.js';
import { fixedClock } from '../../../src/utils/date.js';

const clock = fixedClock('2030-06-01T10:00:00Z');
const ROUTE: [number, number][] = [
  [72.8, 21.2],
  [72.8, 21.25],
];

describe('T7: pickup and drop radius limits (separate from detour policy)', () => {
  it('accepts optional maxPickupRadiusMeters and maxDropRadiusMeters in city config patch', () => {
    expect(
      cityConfigPatchSchema.parse({ maxPickupRadiusMeters: 800, maxDropRadiusMeters: 1200 }),
    ).toEqual({ maxPickupRadiusMeters: 800, maxDropRadiusMeters: 1200 });
  });

  it('validates pickup_radius_meters and drop_radius_meters on ride create and update', () => {
    const createSchema = createRideBodySchema(clock);
    const parsed = createSchema.parse({
      vehicle_id: '507f1f77bcf86cd799439022',
      origin: { address: 'Ved Road', location: [72.8, 21.2] },
      destination: { address: 'Mota Varachha', location: [72.8, 21.25] },
      departure_at: '2030-06-01T12:00:00Z',
      total_passenger_seats: 2,
      price_per_seat_full_route_paise: 5_000,
      booking_mode: 'instant',
      driver_detour_limit_meters: 2_000,
      pickup_radius_meters: 500,
      drop_radius_meters: 750,
    });
    expect(parsed.pickup_radius_meters).toBe(500);
    expect(parsed.drop_radius_meters).toBe(750);
    expect(parsed.driver_detour_limit_meters).toBe(2_000);

    expect(
      createSchema.safeParse({
        vehicle_id: '507f1f77bcf86cd799439022',
        origin: { address: 'A', location: [72.8, 21.2] },
        destination: { address: 'B', location: [72.8, 21.25] },
        departure_at: '2030-06-01T12:00:00Z',
        total_passenger_seats: 2,
        price_per_seat_full_route_paise: 5_000,
        booking_mode: 'instant',
        pickup_radius_meters: 50,
      }).success,
    ).toBe(false);

    expect(updateRideBodySchema(clock).parse({ drop_radius_meters: 900 })).toEqual({
      drop_radius_meters: 900,
    });
  });

  it('enforces independent pickup and drop radius bounds in route matching', () => {
    // Shift pickup ~550m east (0.005 deg lng at 21.2 lat ≈ 520m)
    const pickupOff = matchPickupDropToRoute({
      pickup: [72.805, 21.21],
      drop: [72.8, 21.24],
      route: ROUTE,
      driverDetourLimitMeters: 5_000,
      maxPickupSnapDistanceMeters: 300,
      maxDropSnapDistanceMeters: 1_000,
    });
    expect(pickupOff).toMatchObject({ matched: false, reason: 'PICKUP_OFF_ROUTE' });

    // Shift drop ~550m east while pickup is on route
    const dropOff = matchPickupDropToRoute({
      pickup: [72.8, 21.21],
      drop: [72.805, 21.24],
      route: ROUTE,
      driverDetourLimitMeters: 5_000,
      maxPickupSnapDistanceMeters: 1_000,
      maxDropSnapDistanceMeters: 300,
    });
    expect(dropOff).toMatchObject({ matched: false, reason: 'DROP_OFF_ROUTE' });

    // Both within tighter asymmetric limits succeed
    const ok = matchPickupDropToRoute({
      pickup: [72.802, 21.21],
      drop: [72.805, 21.24],
      route: ROUTE,
      driverDetourLimitMeters: 5_000,
      maxPickupSnapDistanceMeters: 300,
      maxDropSnapDistanceMeters: 800,
    });
    expect(ok.matched).toBe(true);
  });
});
