import type { CurrentUserService } from '@common/services/current-user.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { FinancialPeriodService } from './financial-period.service';

function setup(open: object | null, latest: object | null) {
  const findFirst = jest
    .fn()
    .mockResolvedValueOnce(open)
    .mockResolvedValueOnce(latest);
  const write = jest.fn();
  const client = {
    financialPeriod: {
      findFirst,
      create: write,
      update: write,
      upsert: write,
      deleteMany: write,
    },
  };
  const service = new FinancialPeriodService(
    {} as PrismaService,
    {} as CurrentUserService,
  );
  return { service, client, findFirst, write };
}

describe('FinancialPeriodService.findCurrentReadOnly', () => {
  it('devuelve el abierto', async () => {
    const { service, client, findFirst } = setup({ id: 'open' }, null);

    await expect(
      service.findCurrentReadOnly(client as never, 'u'),
    ).resolves.toEqual({ id: 'open' });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('sin abierto devuelve el último cerrado', async () => {
    const { service, client, findFirst } = setup(null, { id: 'closed' });

    await expect(
      service.findCurrentReadOnly(client as never, 'u'),
    ).resolves.toEqual({ id: 'closed' });
    expect(findFirst).toHaveBeenLastCalledWith({
      where: { userId: 'u' },
      orderBy: { startDate: 'desc' },
    });
  });

  it('sin ninguno devuelve null y no escribe nada', async () => {
    const { service, client, write } = setup(null, null);

    await expect(
      service.findCurrentReadOnly(client as never, 'u'),
    ).resolves.toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
});
