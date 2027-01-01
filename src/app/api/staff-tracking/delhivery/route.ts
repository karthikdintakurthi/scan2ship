import type { NextRequest } from 'next/server'
import { liveTracking } from '../live'

export function POST(request: NextRequest) {
  return liveTracking(request, 'delhivery')
}
