import type { RequestHandler } from 'express';
import { AppError } from '@/errors/app-error.js';
import { getAuthenticatedUserId } from '@/middlewares/index.js';
import { successBody } from '@/utils/response.js';
import type { DriverDocumentsRouterDependencies } from '../interfaces/driver.interface.js';
import type {
  DocumentCorrectionBody,
  DocumentTypesQuery,
  UploadDocumentFields,
} from '../validations/driver.validation.js';

/** Allowed file field keys accepted by driver and vehicle document uploads. */
export const DOCUMENT_FILE_FIELDS = [
  'file_front',
  'file_back',
  'file_side',
  'file_interior',
] as const;

/** HTTP controller adapters for driver KYC document types, uploads, listings, and OCR corrections. */
export interface DriverDocumentsController {
  listDocumentTypes: RequestHandler;
  listDocuments: RequestHandler;
  uploadDocument: RequestHandler;
  saveCorrection: RequestHandler;
}

/** Creates the HTTP controller adapter delegating KYC document requests to `DocumentService`. */
export function createDriverDocumentsController({
  documents,
}: Pick<DriverDocumentsRouterDependencies, 'documents'>): DriverDocumentsController {
  return {
    async listDocumentTypes(req, res) {
      const { applies_to: appliesTo } = req.query as unknown as DocumentTypesQuery;
      res
        .status(200)
        .json(successBody(await documents.listTypes(getAuthenticatedUserId(req), appliesTo), 'OK'));
    },

    async listDocuments(req, res) {
      res.status(200).json(successBody(await documents.list(getAuthenticatedUserId(req)), 'OK'));
    },

    async uploadDocument(req, res) {
      const files = (req.files ?? {}) as Partial<
        Record<(typeof DOCUMENT_FILE_FIELDS)[number], Express.Multer.File[]>
      >;
      const front = files.file_front?.[0];
      if (!front) {
        throw new AppError('VALIDATION_ERROR', 'The front of the document is required.', {
          errors: [{ path: 'file_front', message: 'The front of the document is required' }],
        });
      }
      const result = await documents.upload({
        userId: getAuthenticatedUserId(req),
        fields: req.body as UploadDocumentFields,
        front: front.buffer,
        back: files.file_back?.[0]?.buffer,
        side: files.file_side?.[0]?.buffer,
        interior: files.file_interior?.[0]?.buffer,
        vehicleId: req.params['vehicleId'] as string | undefined,
      });
      res
        .status(201)
        .json(
          successBody(
            { ...result.document, submittedForReview: result.submittedForReview },
            'Document uploaded',
          ),
        );
    },

    async saveCorrection(req, res) {
      const result = await documents.saveCorrection(
        getAuthenticatedUserId(req),
        req.params['documentId'] as string,
        req.body as DocumentCorrectionBody,
      );
      res.status(200).json(successBody(result, 'Document correction saved for review'));
    },
  };
}
