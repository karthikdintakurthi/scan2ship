import { NextRequest, NextResponse } from 'next/server';
import { delhiveryWaybill, isSingleWaybill } from '@/lib/delhivery/courier';
import { trackDelhiveryOrder } from './carrier.server';
import { prisma } from '@/lib/prisma';
import { orderAccessScope } from '@/lib/order-access'
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';

export async function GET(request: NextRequest) {
  try {
    // Apply security middleware
    const securityResponse = await applySecurityMiddleware(
      request,
      new NextResponse(),
      { rateLimit: 'api', cors: true, securityHeaders: true }
    );
    
    if (securityResponse) {
      console.log(`🚫 [API_TRACKING_DELHIVERY] Security middleware blocked request`);
      securityHeaders(securityResponse);
      return securityResponse;
    }

    // Authorize user
    const authResult = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER,
      requiredPermissions: [PermissionLevel.READ],
      requireActiveUser: true,
      requireActiveClient: true
    });

    if (authResult.response) {
      console.log(`🚫 [API_TRACKING_DELHIVERY] Authorization failed: ${authResult.response.status}`);
      securityHeaders(authResult.response);
      return authResult.response;
    }

    const user = authResult.user!;
    const { searchParams } = new URL(request.url);
    const waybillNumber = searchParams.get('waybill');

    if (!isSingleWaybill(waybillNumber)) {
      return NextResponse.json({ error: 'Waybill number is required' }, { status: 400 });
    }

    // Older callers pass only the waybill. The modal can also identify the exact order.
    const orderId = searchParams.has('orderId') ? Number(searchParams.get('orderId')) : undefined;
    if (orderId !== undefined && (!Number.isSafeInteger(orderId) || orderId < 1 || orderId > 2147483647)) {
      return NextResponse.json({ error: 'Invalid order.' }, { status: 400 });
    }
    const scope = await orderAccessScope(user);
    const orders = await prisma.orders.findMany({
      where: {
        AND: [scope, {
          ...(orderId !== undefined ? { id: orderId } : {}),
          courier_service: { equals: 'delhivery', mode: 'insensitive' },
          OR: [{ delhivery_waybill_number: waybillNumber }, { tracking_id: waybillNumber }]
        }]
      },
      select: { id: true, pickup_location: true, delhivery_waybill_number: true, tracking_id: true },
      take: 2
    });
    if (orders.length !== 1 || delhiveryWaybill(orders[0]) !== waybillNumber) {
      return NextResponse.json({ error: 'No unique shipment match.' }, { status: 404 });
    }
    const [order] = orders;
    const result = await trackDelhiveryOrder(user.clientId, order.pickup_location, waybillNumber);
    if (!result.data) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    // Update the order's updated_at timestamp
    // Note: tracking_status field is temporarily disabled until migration is applied to production
    try {
      await prisma.orders.update({
        where: { ...scope, id: order.id },
        data: {
          updated_at: new Date()
        }
      });
      console.log(`📝 [API_TRACKING_DELHIVERY] Updated order ${order.id} timestamp (tracking_status temporarily disabled)`);
    } catch (updateError) {
      console.warn(`⚠️ [API_TRACKING_DELHIVERY] Failed to update order ${order.id}:`, updateError);
      // Continue with the response even if update fails
    }

    const response = NextResponse.json({
      success: true,
      data: result.data
    }, { headers: { 'Cache-Control': 'private, no-store' } });

    securityHeaders(response);
    return response;

  } catch {
    const response = NextResponse.json({ error: 'Unable to load shipment tracking.' }, { status: 500 });
    securityHeaders(response);
    return response;
  }
}
