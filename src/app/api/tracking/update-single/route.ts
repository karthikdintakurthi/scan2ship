import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';
import { orderAccessWhere } from '@/lib/order-access';
import { getDelhiveryApiKey } from '@/lib/pickup-location-config';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { delhiveryTrackingService } from '@/lib/delhivery-tracking';

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER, requiredPermissions: [PermissionLevel.WRITE]
    });
    if (!auth.user) return auth.response;
    const { orderId, trackingId } = await request.json();
    if (!Number.isSafeInteger(orderId) || typeof trackingId !== 'string' || !trackingId) {
      return NextResponse.json({ error: 'Order and tracking number required.' }, { status: 400 });
    }
    const where = { ...await orderAccessWhere(orderId, auth.user), tracking_id: trackingId };
    const order = await prisma.orders.findUnique({ where });
    if (!order || order.courier_service.toLowerCase() !== 'delhivery') {
      return NextResponse.json({ error: 'Shipment not found.' }, { status: 404 });
    }
    const apiKey = await getDelhiveryApiKey(order.pickup_location, auth.user.clientId);
    if (!apiKey) return NextResponse.json({ error: 'Check pickup configuration.' }, { status: 400 });
    // Fetch tracking details from Delhivery
    const trackingResult = await delhiveryTrackingService.getTrackingDetails(trackingId, apiKey);
    
    if (trackingResult.success && trackingResult.data && String(trackingResult.data.tracking_id) === trackingId) {
      const newStatus = delhiveryTrackingService.mapStatusToInternal(
        trackingResult.data.current_status || trackingResult.data.status
      );

      // Update the order in the database
      await prisma.orders.update({
        where,
        data: {
          tracking_status: newStatus,
          delhivery_api_error: null,
          updated_at: new Date()
        }
      });

      console.log(`✅ [UPDATE_SINGLE] Updated order ${orderId}: ${newStatus}`);

      return NextResponse.json({
        success: true,
        message: 'Order status updated successfully',
        data: {
          orderId,
          newStatus,
          trackingData: trackingResult.data
        }
      });
    } else {
      // Update with error status
      await prisma.orders.update({
        where,
        data: {
          delhivery_api_error: trackingResult.error || 'Failed to fetch tracking data',
          updated_at: new Date()
        }
      });

      return NextResponse.json({
        success: false,
        error: trackingResult.error || 'Failed to fetch tracking data'
      }, { status: 400 });
    }
  } catch (error) {
    console.error('❌ [UPDATE_SINGLE] Error updating single order:', error);
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    }, { status: 500 });
  }
}
