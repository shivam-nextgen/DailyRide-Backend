import type { RequestHandler } from 'express';
import { successBody } from '@/utils/response.js';
import type { DriverReviewRouterDependencies } from '../interfaces/driver.interface.js';
import type {
  ApproveVehicleBody,
  ListReviewDriversQuery,
  ListReviewVehiclesQuery,
  RejectBody,
  SuspendReviewBody,
} from '../validations/review.validation.js';

/** HTTP controller adapters for admin driver KYC and vehicle verification review endpoints. */
export interface DriverReviewController {
  listDrivers: RequestHandler;
  getDriver: RequestHandler;
  approveDriver: RequestHandler;
  rejectDriver: RequestHandler;
  suspendDriver: RequestHandler;
  reactivateDriver: RequestHandler;
  approveDocument: RequestHandler;
  rejectDocument: RequestHandler;
  listVehicles: RequestHandler;
  getVehicle: RequestHandler;
  approveVehicle: RequestHandler;
  rejectVehicle: RequestHandler;
  suspendVehicle: RequestHandler;
  reactivateVehicle: RequestHandler;
  approveVehicleDocument: RequestHandler;
  rejectVehicleDocument: RequestHandler;
}

/** Creates the HTTP controller adapter delegating admin review actions to `ReviewService`. */
export function createDriverReviewController({
  review,
}: Pick<DriverReviewRouterDependencies, 'review'>): DriverReviewController {
  return {
    async listDrivers(req, res) {
      const { status, page, limit, search } = req.query as unknown as ListReviewDriversQuery;
      res
        .status(200)
        .json(
          successBody(await review.listDrivers({ status, page: { page, limit }, search }), 'OK'),
        );
    },

    async getDriver(req, res) {
      res
        .status(200)
        .json(successBody(await review.getDriver(req.params['userId'] as string), 'OK'));
    },

    async approveDriver(req, res) {
      const result = await review.approveDriver(req.params['userId'] as string);
      res.status(200).json(successBody(result, 'Driver approved'));
    },

    async rejectDriver(req, res) {
      const body = req.body as RejectBody;
      const result = await review.rejectDriver(req.params['userId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Driver rejected'));
    },

    async suspendDriver(req, res) {
      const { reason } = req.body as SuspendReviewBody;
      const result = await review.suspendDriver(req.params['userId'] as string, reason);
      res.status(200).json(successBody(result, 'Driver suspended'));
    },

    async reactivateDriver(req, res) {
      const result = await review.reactivateDriver(req.params['userId'] as string);
      res.status(200).json(successBody(result, 'Driver reactivated'));
    },

    async approveDocument(req, res) {
      const result = await review.approveDocument(req.params['documentId'] as string);
      res.status(200).json(successBody(result, 'Document approved'));
    },

    async rejectDocument(req, res) {
      const body = req.body as RejectBody;
      const result = await review.rejectDocument(req.params['documentId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Document rejected'));
    },

    async listVehicles(req, res) {
      const { status, page, limit, search } = req.query as unknown as ListReviewVehiclesQuery;
      res
        .status(200)
        .json(
          successBody(await review.listVehicles({ status, page: { page, limit }, search }), 'OK'),
        );
    },

    async getVehicle(req, res) {
      res
        .status(200)
        .json(successBody(await review.getVehicle(req.params['vehicleId'] as string), 'OK'));
    },

    async approveVehicle(req, res) {
      const { passenger_seats: seats } = req.body as ApproveVehicleBody;
      const result = await review.approveVehicle(req.params['vehicleId'] as string, seats);
      res.status(200).json(successBody(result, 'Vehicle approved'));
    },

    async rejectVehicle(req, res) {
      const body = req.body as RejectBody;
      const result = await review.rejectVehicle(req.params['vehicleId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Vehicle rejected'));
    },

    async suspendVehicle(req, res) {
      const { reason } = req.body as SuspendReviewBody;
      const result = await review.suspendVehicle(req.params['vehicleId'] as string, reason);
      res.status(200).json(successBody(result, 'Vehicle suspended'));
    },

    async reactivateVehicle(req, res) {
      const result = await review.reactivateVehicle(req.params['vehicleId'] as string);
      res.status(200).json(successBody(result, 'Vehicle reactivated'));
    },

    async approveVehicleDocument(req, res) {
      const result = await review.approveVehicleDocument(req.params['documentId'] as string);
      res.status(200).json(successBody(result, 'Document approved'));
    },

    async rejectVehicleDocument(req, res) {
      const body = req.body as RejectBody;
      const result = await review.rejectVehicleDocument(req.params['documentId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Document rejected'));
    },
  };
}
