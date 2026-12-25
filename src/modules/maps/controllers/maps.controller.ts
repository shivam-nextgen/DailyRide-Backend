import type { RequestHandler } from 'express';
import { successBody } from '@/utils/response.js';
import type { MapsService } from '../interfaces/maps.interface.js';
import type {
  AutocompleteQuery,
  PlaceDetailsQuery,
  PlaceIdParams,
  ReverseGeocodeQuery,
} from '../validations/maps.validation.js';

/** HTTP controller adapters for Maps autocomplete, place details, and reverse geocoding. */
export interface MapsController {
  autocomplete: RequestHandler;
  getPlaceDetails: RequestHandler;
  reverseGeocode: RequestHandler;
}

/** Creates the HTTP controller adapter delegating Maps requests to `MapsService`. */
export function createMapsController(maps: MapsService): MapsController {
  return {
    async autocomplete(req, res) {
      const predictions = await maps.autocomplete(req.query as unknown as AutocompleteQuery);
      res.status(200).json(successBody(predictions, 'OK'));
    },

    async getPlaceDetails(req, res) {
      const { placeId } = req.params as unknown as PlaceIdParams;
      const query = req.query as unknown as PlaceDetailsQuery;
      const place = await maps.getPlaceDetails(placeId, query);
      res.status(200).json(successBody(place, 'OK'));
    },

    async reverseGeocode(req, res) {
      const result = await maps.reverseGeocode(req.query as unknown as ReverseGeocodeQuery);
      res.status(200).json(successBody(result, 'OK'));
    },
  };
}
