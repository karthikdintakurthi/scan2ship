import { prisma } from '@/lib/prisma'
import {
  ROLE_PERMISSIONS,
  PermissionLevel,
  type AuthenticatedUser,
  type UserRole,
} from '@/lib/auth-middleware'
import { clean, type Fields } from './fields'
import { parseRules } from './rules'

export async function context(senderId: string) {
  const s = await prisma.whatsapp_senders.findUnique({ where: { id: senderId }, include: { settings: true } })
  if (!s?.active || !s.verifiedAt || !s.settings.enabled) return
  const { clientId } = s
  const u = await prisma.users.findFirst({
    where: { id: s.userId, clientId, isActive: true, clients: { isActive: true } },
    select: {
      id: true,
      email: true,
      role: true,
      userPickupLocations: { select: { pickupLocationId: true } },
      clients: {
        select: {
          id: true,
          companyName: true,
          phone: true,
          isActive: true,
          subscriptionStatus: true,
          subscriptionExpiresAt: true,
        },
      },
    },
  })
  if (!u || !['client_admin', 'user', 'child_user'].includes(u.role)) return
  const role = u.role as UserRole
  const permissions = ROLE_PERMISSIONS[role]
  if (!permissions.includes(PermissionLevel.WRITE)) return
  const user: AuthenticatedUser = {
    id: u.id,
    email: u.email,
    clientId,
    client: u.clients,
    role,
    isActive: true,
    permissions,
    pickupLocations: u.userPickupLocations.map((p) => p.pickupLocationId),
  }
  const [config, all, couriers] = await Promise.all([
    prisma.client_order_configs.findUnique({ where: { clientId } }),
    prisma.pickup_locations.findMany({
      where: { clientId },
      select: { id: true, label: true, value: true },
      orderBy: { id: 'asc' },
    }),
    prisma.courier_services.findMany({ where: { clientId, isActive: true }, orderBy: { id: 'asc' } }),
  ])
  const pickup = all.filter(
    (p) =>
      (role !== 'child_user' || user.pickupLocations!.includes(p.id)) &&
      all.filter((other) => p.value.toLowerCase() === other.value.toLowerCase()).length === 1,
  )
  const courier = couriers.map((c) => ({ id: c.code, label: c.name }))
  const defaults: Fields = {
    pickup: s.pickup || s.settings.pickup || (pickup.length === 1 ? pickup[0].id : ''),
    courier:
      s.courier ||
      s.settings.courier ||
      couriers.find((c) => c.isDefault)?.code ||
      (courier.length === 1 ? courier[0].id : ''),
    payment: config?.codEnabledByDefault ? 'cod' : 'prepaid',
    product_description: clean(config?.defaultProductDescription),
    weight: clean(config?.defaultWeight),
    package_value: clean(config?.defaultPackageValue),
    total_items: clean(config?.defaultTotalItems),
  }
  const rules = parseRules(s.settings.fieldRules)
  return { s, user, client: u.clients, config, defaults, rules, options: { pickup, courier }, couriers }
}
export type Context = NonNullable<Awaited<ReturnType<typeof context>>>
