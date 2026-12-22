import { AsyncLocalStorage } from 'node:async_hooks';
import type { Principal } from '../../types/auth.js';

/** Who is performing an action, for the audit trail. */
export interface Actor {
  type: 'admin' | 'user' | 'system';
  /** Admin or user id, or a fixed label such as `bootstrap` for system actors. */
  id: string;
  ip?: string;
}

const storage = new AsyncLocalStorage<Actor>();

export function getActor(): Actor | undefined {
  return storage.getStore();
}

/** Like getActor, but a missing actor is a programming error: an audited write must say who did it. */
export function requireActor(): Actor {
  const actor = storage.getStore();
  if (!actor)
    throw new Error('No audit actor in context. Run the operation inside runWithActor().');
  return actor;
}

/** Runs `fn` with `actor` as the current actor. Use it in jobs, seeds and scripts. */
export function runWithActor<T>(actor: Actor, fn: () => T): T {
  return storage.run(actor, fn);
}

export function actorFromPrincipal(principal: Principal, ip?: string): Actor {
  return {
    type: principal.kind,
    id: principal.kind === 'admin' ? principal.adminId : principal.userId,
    ...(ip === undefined ? {} : { ip }),
  };
}

/** Actor for automated work with no human behind it, for example bootstrap or expiry jobs. */
export function systemActor(label: string): Actor {
  return { type: 'system', id: label };
}
