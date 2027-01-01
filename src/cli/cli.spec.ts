import { createPrivateKey } from 'node:crypto';
import { createAdmin, parseCreateAdminArgs, type CreateAdminInput } from './create-admin';
import { formatSecrets, generateSecrets } from './generate-secrets';

function fakePrisma(existing: { id: string } | null) {
  const user = {
    findUnique: jest.fn().mockResolvedValue(existing),
    update: jest.fn().mockResolvedValue({ id: existing?.id, email: 'ops@campuspulse.ng' }),
    create: jest.fn().mockResolvedValue({ id: 'new-id', email: 'ops@campuspulse.ng' }),
  };
  const auditLog = { create: jest.fn().mockResolvedValue({}) };
  const prisma = {
    user,
    auditLog,
    $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn({ user, auditLog })),
  };
  return prisma;
}

const passwords = { hash: jest.fn().mockResolvedValue('scrypt$hash') };

describe('parseCreateAdminArgs', () => {
  it('normalizes the email and defaults to SUPER_ADMIN', () => {
    const input = parseCreateAdminArgs(['--email', ' Ops@CampusPulse.ng ', '--name', 'Ops'], {
      ADMIN_PASSWORD: 'a-very-long-password',
    });
    expect(input).toEqual({
      email: 'ops@campuspulse.ng',
      name: 'Ops',
      role: 'SUPER_ADMIN',
      password: 'a-very-long-password',
    });
  });

  it('rejects non-staff roles, bad emails and short passwords', () => {
    expect(() => parseCreateAdminArgs(['--email', 'a@b.co', '--role', 'ORGANIZER'], {})).toThrow(
      /--role/,
    );
    expect(() => parseCreateAdminArgs(['--email', 'nope'], {})).toThrow(/--email/);
    expect(() => parseCreateAdminArgs(['--email', 'a@b.co'], { ADMIN_PASSWORD: 'short' })).toThrow(
      /ADMIN_PASSWORD/,
    );
  });
});

describe('createAdmin', () => {
  const base: CreateAdminInput = { email: 'ops@campuspulse.ng', role: 'SUPER_ADMIN' };

  it('creates a new staff account with a hashed password and an audit entry', async () => {
    const prisma = fakePrisma(null);
    const result = await createAdmin(prisma as never, passwords, {
      ...base,
      name: 'Ops',
      password: 'a-very-long-password',
    });
    expect(result).toEqual({
      id: 'new-id',
      email: 'ops@campuspulse.ng',
      role: 'SUPER_ADMIN',
      created: true,
    });
    expect(prisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ passwordHash: 'scrypt$hash', role: 'SUPER_ADMIN' }),
      }),
    );
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'staff.created_by_cli', targetId: 'new-id' }),
      }),
    );
  });

  it('refuses to create an account without a password or a name', async () => {
    await expect(createAdmin(fakePrisma(null) as never, passwords, base)).rejects.toThrow(
      /ADMIN_PASSWORD/,
    );
    await expect(
      createAdmin(fakePrisma(null) as never, passwords, { ...base, password: 'x'.repeat(12) }),
    ).rejects.toThrow(/--name/);
  });

  it('promotes an existing account without touching its password', async () => {
    const prisma = fakePrisma({ id: 'existing-id' });
    const result = await createAdmin(prisma as never, passwords, { ...base, role: 'VERIFIER' });
    expect(result.created).toBe(false);
    const [[update]] = prisma.user.update.mock.calls as [[{ data: Record<string, unknown> }]];
    expect(update.data).toEqual({ role: 'VERIFIER', suspendedAt: null });
  });
});

describe('generateSecrets', () => {
  it('produces secrets that pass the production env rules', () => {
    const secrets = generateSecrets();
    expect(secrets.JWT_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(secrets.QR_SIGNING_SECRET.length).toBeGreaterThanOrEqual(32);
    const key = createPrivateKey({
      key: Buffer.from(secrets.QR_SIGNING_PRIVATE_KEY, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    expect(key.asymmetricKeyType).toBe('ed25519');
    expect(secrets.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{48}$/);
    expect(formatSecrets(secrets)).toContain(`VAPID_PUBLIC_KEY="${secrets.VAPID_PUBLIC_KEY}"`);
  });
});
