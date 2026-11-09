import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import { PrismaService } from '@modules/prisma/prisma.service';
import { Pseudonymizer, type PseudonymMap } from './pseudonymizer';

/**
 * Builds the pseudonymizer of a conversation. The patterns come from the
 * environment (never from the repo) and from the data: the user's name, the
 * WhatsApp number, and the names of the loan borrowers.
 */
@Injectable()
export class PrivacyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  async pseudonymizerFor(
    userId: string,
    existing: PseudonymMap = {},
  ): Promise<Pseudonymizer> {
    const { ownerNames, ownPhones, privateNames } = this.config.get(
      'assistant',
      { infer: true },
    );
    const { myPhoneNumber } = this.config.get('whatsapp', { infer: true });
    const [user, loans] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { name: true },
      }),
      this.prisma.loan.findMany({
        where: { userId },
        select: { borrowerName: true },
      }),
    ]);
    return new Pseudonymizer(
      {
        ownerNames: [...ownerNames, ...(user?.name ? [user.name] : [])],
        ownPhones: [...ownPhones, ...(myPhoneNumber ? [myPhoneNumber] : [])],
        knownPeople: [...privateNames, ...loans.map((l) => l.borrowerName)],
      },
      existing,
    );
  }
}
