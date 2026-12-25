import {
  createDocumentTypeSchema,
  listAdminDocumentTypesQuerySchema,
  updateDocumentTypeSchema,
} from '../../../src/modules/driver/document-type.service.js';

describe('admin document type validation schemas', () => {
  describe('listAdminDocumentTypesQuerySchema', () => {
    it('accepts empty query and filters by applies_to / is_active', () => {
      expect(listAdminDocumentTypesQuerySchema.parse({})).toEqual({});
      expect(
        listAdminDocumentTypesQuerySchema.parse({ applies_to: 'driver', is_active: 'true' }),
      ).toEqual({ applies_to: 'driver', is_active: true });
      expect(
        listAdminDocumentTypesQuerySchema.parse({ applies_to: 'vehicle', is_active: 'false' }),
      ).toEqual({ applies_to: 'vehicle', is_active: false });
    });

    it('rejects unknown query params and invalid values', () => {
      expect(listAdminDocumentTypesQuerySchema.safeParse({ applies_to: 'admin' }).success).toBe(
        false,
      );
      expect(listAdminDocumentTypesQuerySchema.safeParse({ is_active: 'yes' }).success).toBe(false);
      expect(listAdminDocumentTypesQuerySchema.safeParse({ extra: '1' }).success).toBe(false);
    });
  });

  describe('createDocumentTypeSchema', () => {
    it('normalizes code to uppercase and fills safe defaults', () => {
      expect(
        createDocumentTypeSchema.parse({
          code: '  police_verification ',
          name: '  Police verification certificate ',
          applies_to: 'driver',
        }),
      ).toEqual({
        code: 'POLICE_VERIFICATION',
        name: 'Police verification certificate',
        applies_to: 'driver',
        is_required: false,
        has_expiry: false,
        has_number: false,
        is_active: true,
        sort_order: 0,
      });
    });

    it('accepts full vehicle document configuration', () => {
      expect(
        createDocumentTypeSchema.parse({
          code: 'VEHICLE_PERMIT',
          name: 'Commercial permit',
          applies_to: 'vehicle',
          is_required: true,
          has_expiry: true,
          has_number: true,
          is_active: true,
          sort_order: 15,
        }),
      ).toMatchObject({
        code: 'VEHICLE_PERMIT',
        applies_to: 'vehicle',
        is_required: true,
        sort_order: 15,
      });
    });

    it.each(['a', '123_BAD', 'BAD-CODE', 'BAD SPACE', 'A'.repeat(51)])(
      'rejects invalid document type code %j',
      (code) => {
        expect(
          createDocumentTypeSchema.safeParse({ code, name: 'Test', applies_to: 'driver' }).success,
        ).toBe(false);
      },
    );

    it('rejects unknown fields and invalid sort_order', () => {
      expect(
        createDocumentTypeSchema.safeParse({
          code: 'VALID_CODE',
          name: 'Test',
          applies_to: 'driver',
          extra: true,
        }).success,
      ).toBe(false);
      expect(
        createDocumentTypeSchema.safeParse({
          code: 'VALID_CODE',
          name: 'Test',
          applies_to: 'driver',
          sort_order: -1,
        }).success,
      ).toBe(false);
    });
  });

  describe('updateDocumentTypeSchema', () => {
    it('accepts partial updates including deactivation', () => {
      expect(updateDocumentTypeSchema.parse({ is_active: false })).toEqual({ is_active: false });
      expect(
        updateDocumentTypeSchema.parse({
          name: 'Updated RC',
          is_required: true,
          has_expiry: true,
          has_number: false,
          sort_order: 20,
        }),
      ).toEqual({
        name: 'Updated RC',
        is_required: true,
        has_expiry: true,
        has_number: false,
        sort_order: 20,
      });
    });

    it('refuses empty updates and locked fields (code, applies_to)', () => {
      expect(updateDocumentTypeSchema.safeParse({}).success).toBe(false);
      expect(updateDocumentTypeSchema.safeParse({ code: 'NEW_CODE' }).success).toBe(false);
      expect(updateDocumentTypeSchema.safeParse({ applies_to: 'vehicle' }).success).toBe(false);
    });
  });
});
