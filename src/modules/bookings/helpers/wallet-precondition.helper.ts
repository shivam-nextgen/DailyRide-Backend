import { AppError } from '@/errors/app-error.js';
import type { WalletStatus } from '@/types/enums.js';
import type { WalletPrecondition } from '../interfaces/bookings.interface.js';

/**
 * Pure wallet precondition check reused by both quote display and authoritative booking creation.
 * Rejects bookings when available funds are below the estimated fare or when the wallet is
 * frozen/closed.
 */
export function evaluateWalletPrecondition(input: {
  estimatedFarePaise: number;
  walletStatus: WalletStatus | 'missing';
  availableBalancePaise: number;
}): WalletPrecondition {
  const available =
    input.walletStatus === 'missing' ? 0 : Math.max(0, Math.trunc(input.availableBalancePaise));
  const estimated = Math.max(0, Math.trunc(input.estimatedFarePaise));
  const shortfall = Math.max(0, estimated - available);

  if (input.walletStatus === 'frozen') {
    return {
      walletStatus: 'frozen',
      availableBalancePaise: available,
      estimatedFarePaise: estimated,
      shortfallPaise: shortfall,
      canBook: false,
      reason: 'wallet_frozen',
    };
  }
  if (input.walletStatus === 'closed') {
    return {
      walletStatus: 'closed',
      availableBalancePaise: available,
      estimatedFarePaise: estimated,
      shortfallPaise: shortfall,
      canBook: false,
      reason: 'wallet_closed',
    };
  }
  if (available < estimated) {
    return {
      walletStatus: input.walletStatus,
      availableBalancePaise: available,
      estimatedFarePaise: estimated,
      shortfallPaise: shortfall,
      canBook: false,
      reason: 'insufficient_balance',
    };
  }
  return {
    walletStatus: input.walletStatus,
    availableBalancePaise: available,
    estimatedFarePaise: estimated,
    shortfallPaise: 0,
    canBook: true,
    reason: 'ok',
  };
}

/** Throws `INSUFFICIENT_WALLET_BALANCE` (409) or `FORBIDDEN` (403) when booking cannot proceed. */
export function assertWalletPrecondition(precondition: WalletPrecondition): void {
  if (precondition.canBook) return;
  if (precondition.reason === 'wallet_frozen') {
    throw new AppError('FORBIDDEN', 'Wallet is frozen and cannot be used for bookings');
  }
  if (precondition.reason === 'wallet_closed') {
    throw new AppError('FORBIDDEN', 'Wallet is closed and cannot be used for bookings');
  }
  throw new AppError(
    'INSUFFICIENT_WALLET_BALANCE',
    'Insufficient available wallet balance for the estimated fare',
    {
      errors: [
        {
          estimatedFarePaise: precondition.estimatedFarePaise,
          availableBalancePaise: precondition.availableBalancePaise,
          shortfallPaise: precondition.shortfallPaise,
        },
      ],
    },
  );
}
