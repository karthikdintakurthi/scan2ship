// Do not expose internal user IDs or confirmation keys to readers.
export const printHistory = {
  orderBy: { id: 'desc' },
  select: { userName: true, printedAt: true, format: true, revision: true },
} as const

export const latestPrint = { ...printHistory, take: 1 }
