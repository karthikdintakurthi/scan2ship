export const waybillFormats = { standard: 'Standard', thermal: 'Thermal', a5: 'A5', r4: '4R' }
export type WaybillFormat = keyof typeof waybillFormats
export type PrintLabel = { id: number; revision: number }
export type PrintRecord = { revision: number; userName: string; printedAt: string; format: WaybillFormat }
export type PrintSummary = {
  id: number
  waybillRevision: number
  waybillPrintCount: number
  waybillPrints: PrintRecord[]
}

export function printStatus(order: PrintSummary) {
  if (order.waybillPrintCount > 1) return 'Reprinted'
  if (order.waybillPrintCount === 1) return 'Printed'
  return order.waybillPrints?.length ? 'Label updated — reprint required' : 'No print recorded'
}
