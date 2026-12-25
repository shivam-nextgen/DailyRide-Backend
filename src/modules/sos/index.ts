export type {
  EmergencyContact,
  PaginatedSosAlerts,
  SosAlertDto,
  SosAuditWriter,
  SosNotificationDeps,
  SosRouterDependencies,
  SosService,
  SosStore,
  TriggerSosInput,
  TriggerSosResult,
} from './interfaces/sos.interface.js';
export {
  ALLOWED_SOS_TRANSITIONS,
  canTransitionSosStatus,
  SosAlertModel,
  SosSeverity,
  SosStatus,
  type SosAlert,
  type SosAlertDocument,
} from './models/sos.model.js';
export { createSosRouter, inertSosDependencies } from './routes/sos.routes.js';
export {
  createSosService,
  DEFAULT_SOS_PAGE_LIMIT,
  MAX_SOS_ADMIN_LIMIT,
  MAX_SOS_USER_LIMIT,
} from './services/sos.service.js';
export {
  emergencyContactSchema,
  escalateSosBodySchema,
  listAdminSosQuerySchema,
  resolveSosBodySchema,
  sosAlertParamsSchema,
  triggerSosBodySchema,
  type TriggerSosBody,
} from './validations/sos.validation.js';
