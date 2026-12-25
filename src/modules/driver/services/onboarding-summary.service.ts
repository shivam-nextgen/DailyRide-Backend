import { Types } from 'mongoose';
import { getUserProfileSummary } from '@/modules/users/index.js';
import { VehicleModel, type VehicleDocument } from '@/modules/vehicles/index.js';
import type { DocumentStatus } from '@/types/enums.js';
import type {
  OnboardingDocumentItem,
  OnboardingSummaryDependencies,
  OnboardingSummaryService,
} from '../interfaces/driver.interface.js';
import {
  DocumentTypeModel,
  DriverDocumentModel,
  type DocumentTypeDocument,
  type DriverDocumentRecord,
} from '../models/document.model.js';
import { DriverProfileModel, type DriverProfileDocument } from '../models/driver.model.js';

/**
 * Computes a single dynamic onboarding summary for Driver KYC screens so clients know
 * which steps are mandatory, which are optional, and explicitly tracks `DRIVER_SELFIE`.
 */
export function createOnboardingSummaryService(
  deps: OnboardingSummaryDependencies,
): OnboardingSummaryService {
  return {
    async getSummary(userId) {
      const ownerId = new Types.ObjectId(userId);
      const [user, driverProfile, docTypes, uploadedDocs, vehicles, payoutAccount] =
        await Promise.all([
          getUserProfileSummary(userId),
          DriverProfileModel.findOne({
            userId: ownerId,
          }).lean() as unknown as Promise<DriverProfileDocument | null>,
          DocumentTypeModel.find({ isActive: true })
            .sort({ appliesTo: 1, sortOrder: 1, code: 1 })
            .lean() as unknown as Promise<DocumentTypeDocument[]>,
          DriverDocumentModel.find({ driverId: ownerId })
            .sort({ createdAt: -1 })
            .lean() as unknown as Promise<DriverDocumentRecord[]>,
          VehicleModel.find({ driverId: ownerId, isActive: true })
            .sort({ createdAt: 1 })
            .lean() as unknown as Promise<VehicleDocument[]>,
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

      const vehicleSummaries = vehicles.map((v) => ({
        id: v._id.toHexString(),
        vehicleTypeCode: v.vehicleTypeCode,
        plateNumber: v.plateNumber,
        status: v.status,
        documents: vehicleDocTypes.map((t) => ({
          id: t._id.toHexString(),
          code: t.code,
          name: t.name,
          appliesTo: 'vehicle' as const,
          isRequired: t.isRequired,
          hasExpiry: t.hasExpiry,
          hasNumber: t.hasNumber,
          status: latestVehicleDocStatus(v._id, t._id),
        })),
      }));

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
        vehicleRegistered: vehicles.length > 0,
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
