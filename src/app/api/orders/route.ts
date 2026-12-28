import { createClientOrder } from '@/lib/order-creation'
import { BookingError } from '@/lib/booking-error';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';
import { latestPrint } from '@/lib/waybill-print-query';
import { deleteOrders } from './delete-orders';

// Authentication handled by centralized middleware

export async function POST(request: NextRequest) {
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

    // Authorize user - allow all roles to create orders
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

    const {data,status} = await createClientOrder(authResult.user!, await request.json(), request.headers.get('Idempotency-Key'))
    return NextResponse.json(data, {status})
  } catch (error) {
    if (error instanceof BookingError) {
      return NextResponse.json({
        success: false, error: error.message,
        completedSubmission: error.completedSubmission, recovery: error.recovery
      }, { status: error.status });
    }
    console.error('❌ [API_ORDERS_POST] Error creating order:', error);
    return NextResponse.json(
      { error: 'Failed to create order' },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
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

    // Authorize user - allow all roles to read orders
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

    const auth = { user: authResult.user!, client: authResult.user!.client };

    const { client, user } = auth;
    const { searchParams } = new URL(request.url);
    
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '10');
    const search = searchParams.get('search') || '';
    const fromDate = searchParams.get('fromDate') || '';
    const toDate = searchParams.get('toDate') || '';
    const pickupLocation = searchParams.get('pickupLocation') || '';
    const courierService = searchParams.get('courierService') || '';
    const trackingStatus = searchParams.get('trackingStatus') || '';
    const subGroup = searchParams.get('subGroup') || '';
    
    console.log('🔍 [API_ORDERS_GET] Request parameters:', { page, limit, search, fromDate, toDate, pickupLocation, courierService, trackingStatus, subGroup, clientId: client.id });
    
    const skip = (page - 1) * limit;
    
    // Build where clause with client isolation
    const whereClause: any = {
      clientId: client.id // Ensure client isolation
    };

    // Role-based filtering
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
          // Child users can see orders from their sub-group OR their own orders
          whereClause.OR = [
            { sub_group: userSubGroupName },
            { created_by: user.id }
          ];
        } else {
          // If no sub-group assigned, only see their own orders
          whereClause.created_by = user.id;
        }
      } catch (error) {
        console.error('Error fetching user sub-group:', error);
        // Fallback to user's own orders if sub-group query fails
        whereClause.created_by = user.id;
      }
    }
    // Other roles (user, client_admin, super_admin, master_admin) can see all client orders
    
    if (search) {
      // If there's already an OR clause from role filtering, combine them
      if (whereClause.OR) {
        whereClause.AND = [
          { OR: whereClause.OR },
          { OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { mobile: { contains: search, mode: 'insensitive' } },
            { tracking_id: { contains: search, mode: 'insensitive' } },
            { reference_number: { contains: search, mode: 'insensitive' } }
          ]}
        ];
        delete whereClause.OR;
      } else {
        whereClause.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { mobile: { contains: search, mode: 'insensitive' } },
          { tracking_id: { contains: search, mode: 'insensitive' } },
          { reference_number: { contains: search, mode: 'insensitive' } }
        ];
      }
    }
    
    if (fromDate && toDate) {
      whereClause.created_at = {
        gte: new Date(fromDate),
        lte: new Date(toDate + 'T23:59:59.999Z')
      };
    } else if (fromDate) {
      whereClause.created_at = {
        gte: new Date(fromDate)
      };
    } else if (toDate) {
      whereClause.created_at = {
        lte: new Date(toDate + 'T23:59:59.999Z')
      };
    }
    
    if (pickupLocation) {
      whereClause.pickup_location = pickupLocation;
    }
    
    if (courierService) {
      whereClause.courier_service = courierService;
    }
    
    if (subGroup) {
      whereClause.sub_group = subGroup;
    }
    
    if (trackingStatus) {
      if (trackingStatus === 'null') {
        // Handle "Not Dispatched" case - orders that have been processed by Delhivery 
        // but are in early stages (manifested, not picked, pending) AND have a tracking number assigned
        const notDispatchedConditions = [
          { 
            AND: [
              { tracking_status: null },
              { tracking_id: { not: null } },
              { tracking_id: { not: '' } }
            ]
          },
          { 
            AND: [
              { tracking_status: 'manifested' },
              { tracking_id: { not: null } },
              { tracking_id: { not: '' } }
            ]
          },
          { 
            AND: [
              { tracking_status: 'not picked' },
              { tracking_id: { not: null } },
              { tracking_id: { not: '' } }
            ]
          },
          { 
            AND: [
              { tracking_status: 'pending' },
              { tracking_id: { not: null } },
              { tracking_id: { not: '' } }
            ]
          }
        ];
        
        if (whereClause.OR) {
          // If there's already an OR condition (from search), we need to combine them
          whereClause.AND = [
            { OR: whereClause.OR },
            { OR: notDispatchedConditions }
          ];
          delete whereClause.OR;
        } else {
          whereClause.OR = notDispatchedConditions;
        }
      } else if (trackingStatus === 'pending') {
        // Handle "Pending" case - match pending delhivery status OR "Not assigned" tracking status OR no tracking number
        const pendingConditions = [
          { tracking_status: 'pending' },
          { tracking_status: 'Not assigned' },
          { tracking_id: null },
          { tracking_id: '' }
        ];
        
        if (whereClause.OR) {
          // If there's already an OR condition (from search), we need to combine them
          whereClause.AND = [
            { OR: whereClause.OR },
            { OR: pendingConditions }
          ];
          delete whereClause.OR;
        } else {
          whereClause.OR = pendingConditions;
        }
      } else {
        whereClause.tracking_status = trackingStatus;
      }
    }
    
    const printStatus = searchParams.get('printStatus');
    if (printStatus === 'printed') whereClause.waybillPrintCount = { gt: 0 };
    if (printStatus === 'unprinted' || printStatus === 'updated') whereClause.waybillPrintCount = 0;
    if (printStatus === 'updated') whereClause.waybillPrints = { some: {} };

    // Get orders with pagination
    const showWhatsApp = process.env.WA_ENABLED === 'true'
    if (showWhatsApp && searchParams.get('source') === 'whatsapp') {
      const matches = await prisma.whatsapp_order_requests.findMany({
        where:{clientId:client.id,orderId:{not:null}}, select:{orderId:true}
      })
      whereClause.id = {in:matches.map(r=>r.orderId)}
    }
    const [orders, totalCount] = await Promise.all([
      prisma.orders.findMany({
        where: whereClause,
        orderBy: { created_at: 'desc' },
        include: { waybillPrints: latestPrint },
        skip,
        take: limit,
      }),
      prisma.orders.count({ where: whereClause })
    ]);
    
    const totalPages = Math.ceil(totalCount / limit);
    
    console.log(`✅ [API_ORDERS_GET] Found ${orders.length} orders out of ${totalCount} total for client ID: ${client.id}`);
    
    // Older orders may contain either a JSON array or a serialized array.
    const imported = new Set(showWhatsApp ? (await prisma.whatsapp_order_requests.findMany({
      where:{clientId:client.id, orderId:{in:orders.map(o=>o.id)}},select:{orderId:true}
    })).map(r=>r.orderId) : [])
    const processedOrders = orders.map(order => {
      let items: unknown = order.products;
      if (typeof items === 'string') {
        try {
          items = JSON.parse(items);
        } catch {
          items = null;
        }
      }
      return { ...order, ...(imported.has(order.id)?{source:'whatsapp'}:{}), products: Array.isArray(items) ? items : null };
    });

    return NextResponse.json({
      orders: processedOrders,
      pagination: {
        currentPage: page,
        totalPages,
        totalCount,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    });
    
  } catch (error) {
    console.error('❌ [API_ORDERS_GET] Error fetching orders:', error);
    return NextResponse.json(
      { error: 'Failed to fetch orders' },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  return deleteOrders(request)
}
