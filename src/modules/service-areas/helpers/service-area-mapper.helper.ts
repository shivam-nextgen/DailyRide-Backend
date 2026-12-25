import type {
  ServiceAreaDetail,
  ServiceAreaSummary,
} from '../interfaces/service-area.interface.js';
import type { ServiceArea } from '../models/service-area.model.js';

/** Converts a persisted service-area document into a lightweight `ServiceAreaSummary` without boundary coordinates. */
export function toServiceAreaSummary(doc: object): ServiceAreaSummary {
  const {
    _id,
    __v: _v,
    schemaVersion: _sv,
    boundary: _boundary,
    cityId,
    ...rest
  } = doc as Record<string, unknown>;
  return {
    ...rest,
    id: (_id as { toString(): string }).toString(),
    cityId: (cityId as { toString(): string }).toString(),
  } as ServiceAreaSummary;
}

/** Converts a persisted service-area document into a full `ServiceAreaDetail` including GeoJSON boundary. */
export function toServiceAreaDetail(doc: object): ServiceAreaDetail {
  return {
    ...toServiceAreaSummary(doc),
    boundary: (doc as { boundary: ServiceArea['boundary'] }).boundary,
  };
}
