import type { NextRequest } from 'next/server'
import { fulfillOrder } from '../../fulfill-order'

export function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return fulfillOrder(request, context, false)
}
