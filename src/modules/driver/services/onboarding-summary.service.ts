import { Types } from 'mongoose';
import { getUserProfileSummary } from '@/modules/users/index.js';
import { createVehicleService } from '@/modules/vehicles/index.js';
import type { DocumentStatus } from '@/types/enums.js';
import type {
  OnboardingDocumentItem,
  OnboardingSummaryDependencies,
  OnboardingSummaryService,
} from '../interfaces/driver.interface.js';
import { createDocumentRepository } from '../repositories/document.repository.js';
import { createDriverRepository } from '../repositories/driver.repository.js';
import { createDriverService } from './driver.service.js';

const SUMMARY_DOC_LIMIT = 100;

/**
 * Computes a single dynamic onboarding summary for Driver KYC screens so clients know
 * which steps are mandatory, which are optional, and explicitly tracks `DRIVER_SELFIE`.
 */
export function createOnboardingSummaryService(
  deps: OnboardingSummaryDependencies,
): OnboardingSummaryService {
  const drivers = deps.drivers ?? createDriverRepository();
  const documents = deps.documents ?? createDocumentRepository();
  const vehicles =
    deps.vehicles ?? createVehicleService({ driver: createDriverService({ repository: drivers }) });

  return {
    async getSummary(userId) {
      const ownerId = new Types.ObjectId(userId);
      const [user, driverProfile, docTypes, uploadedDocs, activeVehicles, payoutAccount] =
        await Promise.all([
          getUserProfileSummary(userId),
          drivers.findByUserId(userId),
          documents.listAllActiveTypes(),
          documents.listByDriver(ownerId, SUMMARY_DOC_LIMIT),
          vehicles.list(userId),
          deps.payoutAccounts.get(userId),
        ]);

      const driverDocTypes = docTypes.filter((t) => t.appliesTo === 'driver');
      const vehicleDocTypes = docTypes.filter((t) => t.appliesTo === 'vehicle');

      const latestDriverDocStatus = (typeId: Types.ObjectId): DocumentStatus | 'not_uploaded' => {
        const match = uploadedDocs.find((d) => !d.vehicleId && d.documentTypeId.equals(typeId));
        return match?.status ?? 'not_uploaded';
      };

      const latestVehicleDocStatus = (
        vehicleId: Types.ObjectId,
        typeId: Types.ObjectId,
      ): DocumentStatus | 'not_uploaded' => {
        const match = uploadedDocs.find(
          (d) => d.vehicleId?.equals(vehicleId) && d.documentTypeId.equals(typeId),
        );
        return match?.status ?? 'not_uploaded';
      };

      const driverDocuments: OnboardingDocumentItem[] = driverDocTypes.map((t) => ({
        id: t._id.toHexString(),
        code: t.code,
        name: t.name,
        appliesTo: 'driver',
        isRequired: t.isRequired,
        hasExpiry: t.hasExpiry,
        hasNumber: t.hasNumber,
        status: latestDriverDocStatus(t._id),
      }));

      const selfieItem = driverDocuments.find((d) => d.code === 'DRIVER_SELFIE');
      const driverSelfieStatus: DocumentStatus | 'not_uploaded' =
        selfieItem?.status ?? 'not_uploaded';

      const nonSelfieDriverDocs = driverDocuments.filter((d) => d.code !== 'DRIVER_SELFIE');
      const requiredDriverDone = nonSelfieDriverDocs
        .filter((d) => d.isRequired)
        .every((d) => d.status === 'pending' || d.status === 'approved');

      const vehicleSummaries = activeVehicles.map((vehicle) => {
        const vehicleObjectId = new Types.ObjectId(vehicle.id);
        return {
          id: vehicle.id,
          vehicleTypeCode: vehicle.vehicleTypeCode,
          plateNumber: vehicle.plateNumber,
          status: vehicle.status,
          documents: vehicleDocTypes.map((t) => ({
            id: t._id.toHexString(),
            code: t.code,
            name: t.name,
            appliesTo: 'vehicle' as const,
            isRequired: t.isRequired,
            hasExpiry: t.hasExpiry,
            hasNumber: t.hasNumber,
            status: latestVehicleDocStatus(vehicleObjectId, t._id),
          })),
        };
      });

      const vehicleDocsDone = vehicleSummaries.some((v) =>
        v.documents
          .filter((d) => d.isRequired)
          .every((d) => d.status === 'pending' || d.status === 'approved'),
      );

      const personalInfoDone = Boolean(user?.name && user.dob);
      const selfieDone = driverSelfieStatus === 'pending' || driverSelfieStatus === 'approved';
      const payoutDone = payoutAccount !== null;

      const steps = {
        personalInfo: personalInfoDone,
        selfie: selfieDone,
        driverDocuments: requiredDriverDone,
        vehicleRegistered: activeVehicles.length > 0,
        vehicleDocuments: vehicleDocsDone,
        payoutAccount: payoutDone,
      };
      const values = Object.values(steps);
      const completedSteps = values.filter(Boolean).length;

      return {
        kycStatus: driverProfile?.kycStatus ?? 'not_started',
        driverSelfieStatus,
        steps,
        completedSteps,
        totalSteps: values.length,
        driverDocuments,
        vehicles: vehicleSummaries,
        payoutAccountSaved: payoutDone,
      };
    },
  };
}
