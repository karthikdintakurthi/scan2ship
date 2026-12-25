import { authorizeUser, UserRole } from '@/lib/auth-middleware';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

export async function POST(request: NextRequest) {
  const access = await authorizeUser(request, { requiredRole: UserRole.MASTER_ADMIN });
  if (!access.user) return access.response;
  try {
    const { orderId, newStatus } = await request.json();
    
    if (!orderId || !newStatus) {
      return NextResponse.json({ 
        success: false, 
        error: 'Missing required parameters: orderId, newStatus' 
      }, { status: 400 });
    }

    console.log(`🔄 [UPDATE_ORDER_STATUS] Updating order ${orderId} to status: ${newStatus}`);

    if (['booking', 'unconfirmed'].includes(newStatus)) {
      return NextResponse.json({ error: 'This status is reserved for the booking service.' }, { status: 400 });
    }
    const updatedOrder = await prisma.orders.update({
      where: { id: orderId, OR: [
        { delhivery_api_status: null },
        { delhivery_api_status: { notIn: ['booking', 'unconfirmed'] } }
      ] },
      data: {
        delhivery_api_status: newStatus,
        updated_at: new Date()
      }
    });

    console.log(`✅ [UPDATE_ORDER_STATUS] Updated order ${orderId} successfully`);

    return NextResponse.json({
      success: true,
      message: 'Order status updated successfully',
      data: {
        orderId: updatedOrder.id,
        newStatus: updatedOrder.delhivery_api_status
      }
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
      return NextResponse.json({ error: 'Order unavailable or awaiting booking verification.' }, { status: 409 });
    }
    console.error('❌ [UPDATE_ORDER_STATUS] Error updating order status:', error);
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    }, { status: 500 });
  }
}
