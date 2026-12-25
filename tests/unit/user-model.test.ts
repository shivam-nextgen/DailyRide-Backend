import { UserModel } from '@/modules/users/index.js';

const valid = { role: 'passenger', countryCode: '+91', mobile: '+919876543210' };
async function errorsFor(input: Record<string, unknown>): Promise<string[]> {
  try {
    await new UserModel(input).validate();
    return [];
  } catch (error) {
    return Object.keys((error as { errors?: Record<string, unknown> }).errors ?? {});
  }
}

describe('User model rules', () => {
  it('accepts a normalised Indian mobile number and a known role', async () => {
    expect(await errorsFor(valid)).toEqual([]);
    expect(await errorsFor({ ...valid, role: 'driver' })).toEqual([]);
  });

  it.each(['9876543210', '+91 98765 43210', '+449876543210', '+915876543210', '+91987654321', ''])(
    'rejects the mobile number %j',
    async (mobile) => {
      expect(await errorsFor({ ...valid, mobile })).toContain('mobile');
    },
  );

  it.each(['admin', 'both', 'PASSENGER', ''])('rejects the role %j', async (role) => {
    expect(await errorsFor({ ...valid, role })).toContain('role');
  });

  it('requires a role and a mobile number', async () => {
    expect((await errorsFor({ countryCode: '+91' })).sort()).toEqual(['mobile', 'role']);
  });

  it('marks role and mobile as immutable, so a loaded document cannot change them', () => {
    expect(UserModel.schema.path('role').options['immutable']).toBe(true);
    expect(UserModel.schema.path('mobile').options['immutable']).toBe(true);
  });

  it('defines only the dual-role schema paths (role and roles)', () => {
    const paths = Object.keys(UserModel.schema.paths).filter((p) => /role/i.test(p));
    expect(paths.sort()).toEqual(['role', 'roles']);
  });
});
