import { NotFoundException } from '@nestjs/common';
import { Category } from '@prisma/client';
import type { CurrentUserService } from '@common/services/current-user.service';
import type { PrismaService } from '@modules/prisma/prisma.service';
import { BudgetRulesService } from './budget-rules.service';

function setup(count: number) {
  const deleteMany = jest.fn().mockResolvedValue({ count });
  const service = new BudgetRulesService(
    { budgetRule: { deleteMany } } as unknown as PrismaService,
    {
      getUserId: jest.fn().mockResolvedValue('user_1'),
    } as unknown as CurrentUserService,
  );
  return { service, deleteMany };
}

describe('BudgetRulesService.remove', () => {
  it('borra la regla de la categoría del usuario', async () => {
    const { service, deleteMany } = setup(1);

    await expect(service.remove(Category.FOOD)).resolves.toBeUndefined();
    expect(deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user_1', category: Category.FOOD },
    });
  });

  it('404 si la categoría no tiene regla', async () => {
    const { service } = setup(0);

    await expect(service.remove(Category.HEALTH)).rejects.toThrow(
      NotFoundException,
    );
  });
});
