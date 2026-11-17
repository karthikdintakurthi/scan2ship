import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';
import { authorizeUser, UserRole, PermissionLevel, type AuthenticatedUser } from '@/lib/auth-middleware';
import { normalizeProductDetails } from '@/lib/product-details';
import type { Prisma } from '@prisma/client';
import { delhiveryService } from '@/lib/delhivery';
import { getCatalogApiKey } from '@/lib/cross-app-auth';

async function orderAccessWhere(id: number, user: AuthenticatedUser): Promise<Prisma.ordersWhereUniqueInput> {
  const where: Prisma.ordersWhereUniqueInput = { id, clientId: user.clientId };
  if (user.role === UserRole.CHILD_USER) {
    // Match the ownership rules of the order list, including subgroup orders.
    try {
      const membership = await prisma.user_sub_groups.findFirst({
        where: { userId: user.id }, select: { subGroups: { select: { name: true } } }
      });
      if (membership?.subGroups?.name) {
        where.OR = [{ sub_group: membership.subGroups.name }, { created_by: user.id }];
      } else {
        where.created_by = user.id;
      }
    } catch {
      where.created_by = user.id;
    }
  }
  return where;
}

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
    const existing = await prisma.orders.findUnique({ where, select: { id: true } });
    if (!existing) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    
    const order = await prisma.orders.update({
      where,
      data: { ...body, updated_at: new Date() }
    })

    return NextResponse.json(order)
  } catch (error) {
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

export async function DELETE(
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
      requiredPermissions: [PermissionLevel.DELETE],
      requireActiveUser: true,
      requireActiveClient: true
    });

    if (authResult.response) {
      securityHeaders(authResult.response);
      return authResult.response;
    }

    const { id } = await params
    const orderId = parseInt(id)
    const user = authResult.user!;
    const client = authResult.user!.client;
    
    // Build where clause with client isolation and role-based filtering
    const whereClause: any = {
      id: orderId,
      clientId: client.id // Ensure client isolation
    };

    // Role-based filtering for child users
    if (user.role === 'child_user') {
      // Get user's sub-group name
      try {
        const userSubGroup = await prisma.user_sub_groups.findFirst({
          where: { userId: user.id },
          select: {
            subGroups: {
              select: { name: true }
            }
          }
        });
        const userSubGroupName = userSubGroup?.subGroups?.name;
        
        if (userSubGroupName) {
          // Child users can delete orders from their sub-group OR their own orders
          whereClause.OR = [
            { sub_group: userSubGroupName },
            { created_by: user.id }
          ];
        } else {
          // If no sub-group assigned, only delete their own orders
          whereClause.created_by = user.id;
        }
      } catch (error) {
        console.error('Error fetching user sub-group for order deletion:', error);
        // Fallback to user's own orders if sub-group query fails
        whereClause.created_by = user.id;
      }
    }
    // Other roles (user, client_admin, super_admin, master_admin) can delete all client orders
    
    // First, fetch the order to check if it's a Delhivery order and get necessary details
    const order = await prisma.orders.findFirst({
      where: whereClause,
      select: {
        id: true,
        courier_service: true,
        tracking_id: true,
        pickup_location: true,
        clientId: true,
        products: true // Include products for inventory restoration
      }
    });

    if (!order) {
      const errorMessage = user.role === 'child_user' 
        ? 'Order not found or you do not have permission to delete it'
        : 'Order not found';
      return NextResponse.json(
        { error: errorMessage },
        { status: 404 }
      );
    }

    // If it's a Delhivery order and has a tracking_id (waybill), cancel it in Delhivery first
    let delhiveryCancelResult = null;
    if (order.courier_service?.toLowerCase() === 'delhivery' && order.tracking_id) {
      try {
        console.log('🚫 [API_ORDERS_DELETE] Cancelling Delhivery order before deletion:', order.tracking_id);
        delhiveryCancelResult = await delhiveryService.cancelOrder(
          order.tracking_id,
          order.pickup_location || '',
          order.clientId ? parseInt(order.clientId) : undefined
        );
        
        if (delhiveryCancelResult.success) {
          console.log('✅ [API_ORDERS_DELETE] Delhivery order cancelled successfully');
        } else {
          console.warn('⚠️ [API_ORDERS_DELETE] Failed to cancel Delhivery order:', delhiveryCancelResult.error);
        }
      } catch (delhiveryError) {
        console.error('❌ [API_ORDERS_DELETE] Error cancelling Delhivery order:', delhiveryError);
        // Continue with deletion even if Delhivery cancellation fails
      }
    }

    // Restore inventory if order has products from catalog app
    let inventoryRestoreResult = null;
    if (order.products) {
      try {
        const products = JSON.parse(order.products);
        if (Array.isArray(products) && products.length > 0) {
          console.log(`🔄 [API_ORDERS_DELETE] Restoring inventory for order ${order.id} with ${products.length} products`);
          
          // Fetch complete client data for inventory operations
          let fullClient = client;
          try {
            fullClient = await prisma.clients.findUnique({
              where: { id: client.id },
              select: {
                id: true,
                name: true,
                slug: true,
                companyName: true,
                isActive: true,
                subscriptionStatus: true,
                subscriptionExpiresAt: true
              }
            });
            console.log('🔍 [API_ORDERS_DELETE] Full client data:', fullClient);
          } catch (error) {
            console.error('Error fetching full client data:', error);
            // Fallback to original client data
            fullClient = client;
          }
          
          // Get catalog auth for this client
          const catalogAuth = await getCatalogApiKey(fullClient.id);
          if (catalogAuth) {
            // Prepare inventory restoration data
            const inventoryItems = products.map((item: any) => ({
              sku: item.product?.sku || item.sku,
              quantity: item.quantity || 1
            })).filter(item => item.sku); // Only include items with valid SKUs

            if (inventoryItems.length > 0) {
              // Call catalog app to restore inventory
              const catalogUrl = process.env.CATALOG_APP_URL || 'http://localhost:3000';
              let clientSlug = fullClient.slug;
              if (!clientSlug) {
                // Generate slug from company name or name
                const baseName = fullClient.companyName || fullClient.name || 'default-client';
                clientSlug = baseName.toLowerCase()
                  .replace(/\s+/g, '-')
                  .replace(/[^a-z0-9-]/g, '')
                  .replace(/-+/g, '-')
                  .replace(/^-|-$/g, '');
              }
              
              console.log('🔍 [API_ORDERS_DELETE] Generated client slug:', clientSlug);
              
              if (clientSlug) {
                const restoreResponse = await fetch(`${catalogUrl}/api/public/inventory/restore?client=${clientSlug}`, {
                  method: 'POST',
                  headers: {
                    'X-API-Key': catalogAuth.catalogApiKey,
                    'X-Client-ID': catalogAuth.catalogClientId,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    orderId: `scan2ship_order_${order.id}`,
                    items: inventoryItems,
                    reason: 'order_deletion',
                    webhookId: null
                  }),
                });

                if (restoreResponse.ok) {
                  const restoreData = await restoreResponse.json();
                  console.log(`✅ [API_ORDERS_DELETE] Successfully restored inventory for order ${order.id}:`, restoreData.data.summary);
                  inventoryRestoreResult = {
                    success: true,
                    restoredItems: restoreData.data.summary.totalRestored
                  };
                } else {
                  const errorData = await restoreResponse.json();
                  console.error(`❌ [API_ORDERS_DELETE] Failed to restore inventory for order ${order.id}:`, errorData);
                  inventoryRestoreResult = {
                    success: false,
                    error: errorData.error
                  };
                }
              } else {
                console.warn(`⚠️ [API_ORDERS_DELETE] No client slug available for inventory restoration for order ${order.id}`);
              }
            } else {
              console.log(`ℹ️ [API_ORDERS_DELETE] No valid SKUs found for inventory restoration in order ${order.id}`);
            }
          } else {
            console.log(`ℹ️ [API_ORDERS_DELETE] No catalog auth found for client ${client.id}, skipping inventory restoration for order ${order.id}`);
          }
        }
      } catch (parseError) {
        console.error(`❌ [API_ORDERS_DELETE] Error parsing products for order ${order.id}:`, parseError);
      }
    }

    // Delete the order from database
    await prisma.orders.delete({
      where: { id: orderId }
    });

    console.log(`✅ [API_ORDERS_DELETE] Order ${orderId} deleted successfully`);

    return NextResponse.json({ 
      message: 'Order deleted successfully',
      delhiveryCancellation: delhiveryCancelResult ? {
        success: delhiveryCancelResult.success,
        message: delhiveryCancelResult.message || delhiveryCancelResult.error
      } : null,
      inventoryRestoration: inventoryRestoreResult
    })
  } catch (error) {
    console.error('Error deleting order:', error)
    return NextResponse.json(
      { error: 'Failed to delete order' },
      { status: 500 }
    )
  }
}
