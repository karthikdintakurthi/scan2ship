import { prisma } from '@/lib/prisma'

// Assignment IDs are supplied by the browser. Verify them before changing any user record.
export async function validAssignments(clientId: string, groups: unknown = [], pickups: unknown = []) {
  if (![groups, pickups].every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string' && id))) return false
  const subGroupIds = groups as string[]
  const pickupIds = pickups as string[]
  if (subGroupIds.length && await prisma.sub_groups.count({ where: { clientId, id: { in: subGroupIds } } }) !== subGroupIds.length) return false
  if (pickupIds.length && await prisma.pickup_locations.count({ where: { clientId, id: { in: pickupIds } } }) !== pickupIds.length) return false
  return true
}
