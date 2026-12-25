import { AsyncLocalStorage } from 'node:async_hooks';
import type { Principal } from '@/types/auth.js';
import type { Actor } from '../interfaces/audit.interface.js';

const storage = new AsyncLocalStorage<Actor>();

/** Returns the active audit actor bound to the current async execution context, if any. */
export function getActor(): Actor | undefined {
  return storage.getStore();
}

/**
 * Returns the active audit actor or throws when invoked outside `runWithActor`.
 * Ensures audited mutations never record an anonymous change.
 */
export function requireActor(): Actor {
  const actor = storage.getStore();
  if (!actor) {
    throw new Error('No audit actor in context. Run the operation inside runWithActor().');
  }
  return actor;
}

/** Runs `fn` with `actor` bound to its `AsyncLocalStorage` context. */
export function runWithActor<T>(actor: Actor, fn: () => T): T {
  return storage.run(actor, fn);
}

/** Derives an `Actor` from an authenticated HTTP/socket principal and optional IP address. */
export function actorFromPrincipal(principal: Principal, ip?: string): Actor {
  return {
    type: principal.kind,
    id: principal.kind === 'admin' ? principal.adminId : principal.userId,
    ...(ip === undefined ? {} : { ip }),
  };
}

/** Creates an audit actor for background jobs, CLI seeds, or bootstrap tasks. */
export function systemActor(label: string): Actor {
  return { type: 'system', id: label };
}
