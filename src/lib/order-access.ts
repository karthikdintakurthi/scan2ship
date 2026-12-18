import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { UserRole, type AuthenticatedUser } from '@/lib/auth-middleware'

export async function orderAccessWhere(id: number, user: AuthenticatedUser): Promise<Prisma.ordersWhereUniqueInput> {
  return { ...await orderAccessScope(user), id }
}

export async function orderAccessScope(user: AuthenticatedUser): Promise<Prisma.ordersWhereInput> {
  const where: Prisma.ordersWhereInput = { clientId: user.clientId };
  if (user.role === UserRole.CHILD_USER) {
    // Match the ownership rules of the order list, including subgroup orders.
    try {
      const membership = await prisma.user_sub_groups.findFirst({
        where: { userId: user.id }, select: { subGroups: { select: { name: true } } }
      });
      if (membership?.subGroups?.name) {
        where.OR = [{ sub_group: membership.subGroups.name }, { created_by: user.id }];
      } else {
        where.created_by = user.id;
      }
    } catch {
      where.created_by = user.id;
    }
  }
  return where;
}
