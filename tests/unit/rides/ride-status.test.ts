import {
  allowedRidePredecessors,
  canTransitionRide,
  isEditableRideStatus,
  isTerminalRideStatus,
  RIDE_TRANSITIONS,
} from '../../../src/modules/rides/ride-status.js';
import { RideStatus } from '../../../src/types/enums.js';

describe('ride lifecycle state machine', () => {
  const states = [...RideStatus.values];

  it('covers every RideStatus enum value and nothing else', () => {
    expect(Object.keys(RIDE_TRANSITIONS).sort()).toEqual([...states].sort());
  });

  it('permits exactly the declared transitions across the full 7x7 matrix', () => {
    for (const from of states) {
      const allowed = new Set(RIDE_TRANSITIONS[from]);
      for (const to of states) {
        expect(canTransitionRide(from, to)).toBe(allowed.has(to));
      }
      expect(canTransitionRide(from, from)).toBe(false);
    }
  });

  it('keeps completed, cancelled, and expired strictly terminal', () => {
    for (const terminal of ['completed', 'cancelled', 'expired'] as const) {
      expect(isTerminalRideStatus(terminal)).toBe(true);
      expect(RIDE_TRANSITIONS[terminal]).toEqual([]);
    }
    expect(isEditableRideStatus('scheduled')).toBe(true);
    expect(isEditableRideStatus('paused')).toBe(true);
    expect(isEditableRideStatus('started')).toBe(false);
    expect(isEditableRideStatus('full')).toBe(false);
  });

  it('computes predecessors accurately', () => {
    expect(allowedRidePredecessors('paused')).toEqual(['scheduled']);
    expect(allowedRidePredecessors('started').sort()).toEqual(['full', 'scheduled']);
    expect(allowedRidePredecessors('completed')).toEqual(['started']);
    expect(allowedRidePredecessors('cancelled').sort()).toEqual([
      'full',
      'paused',
      'scheduled',
      'started',
    ]);
  });
});
