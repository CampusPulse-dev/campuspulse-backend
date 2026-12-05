import { ConflictException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../common/prisma.service';
import type { OrganizerAccessService } from './organizer-access.service';
import { OrganizerTeamService } from './organizer-team.service';

const organizer = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'ui-drama',
  name: 'UI Drama Society',
  bio: null,
  logoUrl: null,
  isVerified: false,
  followerCount: 0,
  ownerId: 'owner',
  createdAt: new Date(),
  updatedAt: new Date(),
};

function setup(opts: { club?: typeof organizer | null; latest?: { status: string } | null }) {
  const tx = {
    organizer: { findUnique: jest.fn().mockResolvedValue(opts.club ?? null) },
    verificationRequest: {
      findFirst: jest.fn().mockResolvedValue(opts.latest ?? null),
      create: jest.fn().mockResolvedValue({}),
    },
  };
  const prisma = {
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const service = new OrganizerTeamService(prisma, {} as OrganizerAccessService);
  return { service, tx };
}

const body = { evidenceUrl: 'https://sub.ui.edu.ng/clubs/drama' };

describe('OrganizerTeamService.resubmit', () => {
  it.each(['REJECTED', 'INFO_REQUESTED'])('re-opens review after %s', async (status) => {
    const { service, tx } = setup({ club: organizer, latest: { status } });
    await expect(service.resubmit('owner', body)).resolves.toMatchObject({
      role: 'OWNER',
      verificationStatus: 'PENDING',
      reviewerNote: null,
    });
    expect(tx.verificationRequest.create).toHaveBeenCalledWith({
      data: { subject: 'ORGANIZER_CLUB', submittedById: 'owner', evidenceUrl: body.evidenceUrl },
    });
  });

  it.each(['PENDING', 'IN_REVIEW'])('refuses while a request is %s', async (status) => {
    const { service, tx } = setup({ club: organizer, latest: { status } });
    await expect(service.resubmit('owner', body)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.verificationRequest.create).not.toHaveBeenCalled();
  });

  it('refuses for a verified club and for a caller without one', async () => {
    await expect(
      setup({ club: { ...organizer, isVerified: true } }).service.resubmit('owner', body),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(setup({ club: null }).service.resubmit('owner', body)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
