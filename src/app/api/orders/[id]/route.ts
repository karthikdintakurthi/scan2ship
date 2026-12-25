import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';
import { normalizeProductDetails } from '@/lib/product-details';
import { orderAccessWhere } from '@/lib/order-access';
import { deleteOrders } from '../delete-orders';

const EDITABLE_FIELDS = new Set([
  'name', 'mobile', 'address', 'city', 'state', 'country', 'pincode',
  'courier_service', 'pickup_location', 'package_value', 'weight', 'total_items',
  'is_cod', 'cod_amount', 'tracking_id', 'reference_number', 'reseller_name',
  'reseller_mobile', 'product_description', 'product_details'
]);

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Apply security middleware
    const securityResponse = await applySecurityMiddleware(
      request,
      new NextResponse(),
      { rateLimit: 'api', cors: true, securityHeaders: true }
    );
    
    if (securityResponse) {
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
      securityHeaders(authResult.response);
      return authResult.response;
    }

    const { id } = await params
    const orderId = parseInt(id)
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: 'Invalid order ID' }, { status: 400 });
    }
    const order = await prisma.orders.findUnique({
      where: await orderAccessWhere(orderId, authResult.user!)
    })

    if (!order) {
      return NextResponse.json(
        { error: 'Order not found' },
        { status: 404 }
      )
    }

    return NextResponse.json(order)
  } catch (error) {
    console.error('Error fetching order:', error)
    return NextResponse.json(
      { error: 'Failed to fetch order' },
      { status: 500 }
    )
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Apply security middleware
    const securityResponse = await applySecurityMiddleware(
      request,
      new NextResponse(),
      { rateLimit: 'api', cors: true, securityHeaders: true }
    );
    
    if (securityResponse) {
      securityHeaders(securityResponse);
      return securityResponse;
    }

    // Authorize user
    const authResult = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER,
      requiredPermissions: [PermissionLevel.WRITE],
      requireActiveUser: true,
      requireActiveClient: true
    });

    if (authResult.response) {
      securityHeaders(authResult.response);
      return authResult.response;
    }

    const { id } = await params
    const orderId = parseInt(id)
    
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: 'Invalid order ID' }, { status: 400 });
    }
    const body = await request.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid order update' }, { status: 400 });
    }
    if (Object.keys(body).some(field => !EDITABLE_FIELDS.has(field))) {
      return NextResponse.json({ error: 'Order update contains non-editable fields' }, { status: 400 });
    }
    try {
      const details = normalizeProductDetails(body.product_details);
      if (details !== undefined) body.product_details = details;
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 400 });
    }
    const where = await orderAccessWhere(orderId, authResult.user!);
    const existing = await prisma.orders.findUnique({ where, select: { id: true, courier_service: true, tracking_id: true, pickup_location: true, delhivery_api_status: true, updated_at: true } });
    if (!existing) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    
    if ((existing.courier_service === 'dtdc_api' || String(body.courier_service).trim().toLowerCase() === 'dtdc_api') &&
        (['courier_service', 'tracking_id', 'pickup_location'] as const).some(k => k in body && existing[k] !== body[k])) {
      return NextResponse.json({ error: 'The DTDC carrier, pickup and AWB are set at booking.' }, { status: 409 });
    }
    if (existing.delhivery_api_status === 'booking' || existing.delhivery_api_status === 'unconfirmed') {
      return NextResponse.json({ error: 'Verify the pending Delhivery booking before editing this order.' }, { status: 409 });
    }
    const order = await prisma.orders.update({
      where: { ...where, updated_at: existing.updated_at, delhivery_api_status: existing.delhivery_api_status },
      data: { ...body, updated_at: new Date() }
    })

    return NextResponse.json(order)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
      return NextResponse.json({ error: 'The order changed. Refresh before editing.' }, { status: 409 });
    }
    console.error('❌ [API_ORDERS_PUT] Error updating order:', error)
    console.error('❌ [API_ORDERS_PUT] Error details:', {
      message: error instanceof Error ? error.message : 'Unknown error',
      stack: error instanceof Error ? error.stack : undefined,
      orderId: (await params).id
    });
    return NextResponse.json(
      { error: 'Failed to update order' },
      { status: 500 }
    )
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return deleteOrders(request, (await params).id)
}
