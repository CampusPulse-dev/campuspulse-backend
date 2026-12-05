/**
 * Creates — or promotes — a platform staff account. This is how the first
 * Super Admin exists in a fresh production database (the demo seed is never
 * run there). It ships inside the runtime image:
 *
 *   ADMIN_PASSWORD='…' node dist/cli/create-admin.js --email ops@campuspulse.ng --name "Ops Lead"
 *
 * The password comes from the environment, never argv, so it stays out of
 * shell history and `ps`. Omit ADMIN_PASSWORD to promote an existing account
 * without touching its password.
 */
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { PasswordService } from '../modules/identity/auth/password.service';

export const STAFF_ROLES = ['SUPER_ADMIN', 'VERIFIER', 'MODERATOR'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export interface CreateAdminInput {
  email: string;
  name?: string;
  role: StaffRole;
  password?: string;
}

export interface CreateAdminResult {
  id: string;
  email: string;
  role: StaffRole;
  created: boolean;
}

type StaffPrisma = Pick<PrismaClient, 'user' | 'auditLog' | '$transaction'>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_PASSWORD_LENGTH = 12;

export function parseCreateAdminArgs(argv: string[], env: NodeJS.ProcessEnv): CreateAdminInput {
  const { values } = parseArgs({
    args: argv,
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      role: { type: 'string', default: 'SUPER_ADMIN' },
    },
    strict: true,
  });
  const email = values.email?.trim().toLowerCase() ?? '';
  if (!EMAIL.test(email)) throw new Error('--email must be a valid email address');
  const role = values.role as StaffRole;
  if (!STAFF_ROLES.includes(role)) {
    throw new Error(`--role must be one of ${STAFF_ROLES.join(', ')}`);
  }
  const password = env.ADMIN_PASSWORD || undefined;
  if (password !== undefined && password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const name = values.name?.trim() || undefined;
  return { email, name, role, password };
}

export async function createAdmin(
  prisma: StaffPrisma,
  passwords: Pick<PasswordService, 'hash'>,
  input: CreateAdminInput,
): Promise<CreateAdminResult> {
  const existing = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true },
  });
  if (!existing && !input.password) {
    throw new Error('ADMIN_PASSWORD is required to create a new account');
  }
  if (!existing && !input.name) {
    throw new Error('--name is required to create a new account');
  }
  const passwordHash = input.password ? await passwords.hash(input.password) : undefined;

  return prisma.$transaction(async (tx) => {
    const user = existing
      ? await tx.user.update({
          where: { id: existing.id },
          data: {
            role: input.role,
            suspendedAt: null,
            ...(passwordHash ? { passwordHash, refreshTokenHash: null } : {}),
            ...(input.name ? { displayName: input.name } : {}),
          },
          select: { id: true, email: true },
        })
      : await tx.user.create({
          data: {
            email: input.email,
            displayName: input.name!,
            passwordHash: passwordHash!,
            role: input.role,
          },
          select: { id: true, email: true },
        });
    // No human actor exists yet for a bootstrap, so the account records its own grant.
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: existing ? 'staff.promoted_by_cli' : 'staff.created_by_cli',
        targetType: 'User',
        targetId: user.id,
        metadata: { role: input.role, passwordSet: !!passwordHash },
      },
    });
    return { id: user.id, email: user.email, role: input.role, created: !existing };
  });
}

async function main(): Promise<void> {
  const input = parseCreateAdminArgs(process.argv.slice(2), process.env);
  const prisma = new PrismaClient();
  try {
    const result = await createAdmin(prisma, new PasswordService(), input);
    process.stdout.write(
      `${result.created ? 'Created' : 'Updated'} ${result.role} account ${result.id}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `create-admin failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
