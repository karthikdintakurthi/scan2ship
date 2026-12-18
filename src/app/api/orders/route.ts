import { BookingError, createDtdcOrder } from '@/lib/dtdc/booking';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { DelhiveryService } from '@/lib/delhivery';
import { generateReferenceNumber, formatReferenceNumber, generateReferenceNumberWithPrefix, formatReferenceNumberWithPrefix } from '@/lib/reference-number';
import AnalyticsService from '@/lib/analytics-service';
import { CreditService } from '@/lib/credit-service';
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';
import { WebhookService } from '@/lib/webhook-service';
import { deleteOrders } from './delete-orders';
import { normalizeProductDetails } from '@/lib/product-details';

const delhiveryService = new DelhiveryService();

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

    const auth = { user: authResult.user!, client: authResult.user!.client };

    const { client, user } = auth;
    const orderData = await request.json();
    const isDtdcApi = typeof orderData.courier_service === 'string' && orderData.courier_service.trim().toLowerCase() === 'dtdc_api';
    if (isDtdcApi) {
      orderData.courier_service = 'dtdc_api';
      orderData.is_cod ??= false;
      if (orderData.skip_tracking || orderData.waybill || orderData.tracking_id) {
        return NextResponse.json({ error: 'DTDC API always books and assigns its own AWB.' }, { status: 400 });
      }
    }
    try {
      orderData.product_details = normalizeProductDetails(orderData.product_details) ?? null;
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 400 });
    }

    console.log('📦 [API_ORDERS_POST] Creating order for client ID:', client.id);

    // DTDC checks and reserves credits atomically after looking up replayed submissions.
    const orderCreditCost = CreditService.getCreditCost('ORDER');
    if (!isDtdcApi && !await CreditService.hasSufficientCredits(client.id, orderCreditCost)) {
      return NextResponse.json({ 
        error: 'Insufficient credits',
        details: `Order creation requires ${orderCreditCost} credits. Please contact your administrator to add more credits.`
      }, { status: 402 });
    }

    // Verify the running client and database before any billable carrier call.
    // A dev server can retain an old Prisma instance after client regeneration.
    try {
      if (!prisma.orders.fields?.product_details) {
        throw new Error('Prisma Client is stale: regenerate it and restart the server');
      }
      await prisma.orders.findFirst({
        where: { clientId: client.id },
        select: { product_details: true }
      });
    } catch (storageError) {
      console.error('Order storage readiness check failed:', storageError);
      return NextResponse.json({
        error: 'Order creation is temporarily unavailable. Please try again shortly.'
      }, { status: 503 });
    }

    // Validate required fields
    const requiredFields = ['name', 'mobile', 'address', 'city', 'state', 'country', 'pincode', 'courier_service', 'pickup_location', 'package_value', 'weight', 'total_items'];
    for (const field of requiredFields) {
      if (!orderData[field]) {
        return NextResponse.json({ error: `Missing required field: ${field}` }, { status: 400 });
      }
    }

    // Validate mobile number format
    const validateMobileNumber = (mobile: string): boolean => {
      // Remove any non-digit characters
      const cleanMobile = mobile.replace(/\D/g, '');
      
      // Handle different cases:
      // 1. 10 digits starting with 6-9 (direct mobile number)
      // 2. 12 digits starting with 91 (country code + mobile)
      // 3. 13 digits starting with 91 (country code + mobile with leading 0)
      
      if (cleanMobile.length === 10) {
        return /^[6-9]\d{9}$/.test(cleanMobile);
      } else if (cleanMobile.length === 12 && cleanMobile.startsWith('91')) {
        const mobilePart = cleanMobile.substring(2);
        return /^[6-9]\d{9}$/.test(mobilePart);
      } else if (cleanMobile.length === 13 && cleanMobile.startsWith('91')) {
        const mobilePart = cleanMobile.substring(3); // Remove 91 and leading 0
        return /^[6-9]\d{9}$/.test(mobilePart);
      }
      
      return false;
    };

    if (!validateMobileNumber(orderData.mobile)) {
      return NextResponse.json({ error: 'Mobile number must be exactly 10 digits and start with 6, 7, 8, or 9' }, { status: 400 });
    }


    // Validate reseller mobile number if provided
    if (orderData.reseller_mobile && !validateMobileNumber(orderData.reseller_mobile)) {
      return NextResponse.json({ error: 'Reseller mobile number must be exactly 10 digits and start with 6, 7, 8, or 9' }, { status: 400 });
    }

    // Get client order configuration for reference number prefix
    const clientOrderConfig = await prisma.client_order_configs.findUnique({
      where: { clientId: client.id }
    });

    // Get user's sub-group name for the order
    let subGroupName = null;
    if (user.role === 'child_user') {
      try {
        const userSubGroup = await prisma.user_sub_groups.findFirst({
          where: { userId: user.id },
          select: {
            subGroups: {
              select: { name: true }
            }
          }
        });
        subGroupName = userSubGroup?.subGroups?.name || null;
      } catch (error) {
        console.error('Error fetching user sub-group for order creation:', error);
        subGroupName = null;
      }
    }

    // Generate or format reference number with prefix configuration
    let referenceNumber: string;
    if (orderData.reference_number && orderData.reference_number.trim()) {
      // Use custom reference value with mobile number and prefix configuration
      referenceNumber = formatReferenceNumberWithPrefix(
        orderData.reference_number.trim(), 
        orderData.mobile,
        clientOrderConfig?.enableReferencePrefix ?? true,
        clientOrderConfig?.referencePrefix ?? 'REF'
      );
    } else {
      // Auto-generate reference number with prefix configuration
      referenceNumber = generateReferenceNumberWithPrefix(
        orderData.mobile,
        clientOrderConfig?.enableReferencePrefix ?? true,
        clientOrderConfig?.referencePrefix ?? 'REF'
      );
    }

    // Convert string values to appropriate data types and map fields
    const processedOrderData = {
      ...orderData,
      package_value: parseFloat(orderData.package_value) || 0,
      weight: parseFloat(orderData.weight) || 0,
      total_items: parseInt(orderData.total_items) || 1,
      cod_amount: orderData.cod_amount ? parseFloat(orderData.cod_amount) : null,
      tracking_id: orderData.waybill || orderData.tracking_id || null, // Map waybill to tracking_id
      reference_number: referenceNumber,
      clientId: client.id,
      created_at: new Date(),
      updated_at: new Date()
    };

    // Remove fields that are not in the database schema
    delete processedOrderData.waybill;
    delete processedOrderData.creationPattern;
    delete processedOrderData.skip_tracking;
    
    // Handle products field - convert to JSON if present
    if (orderData.products && Array.isArray(orderData.products)) {
      console.log('🔍 [API_ORDERS_POST] Products data received:', orderData.products);
      processedOrderData.products = JSON.stringify(orderData.products);
      console.log('🔍 [API_ORDERS_POST] Products data saved as JSON:', processedOrderData.products);
    }
    
    // Apply user's custom from address for this courier (overrides profile/address when order uses selected courier)
    const customFrom = await prisma.user_custom_from_address.findUnique({
      where: { userId: user.id }
    });
    if (
      customFrom?.overwriteFromAddress &&
      customFrom.courierServiceCode &&
      customFrom.customAddress &&
      orderData.courier_service &&
      String(orderData.courier_service).toLowerCase() === customFrom.courierServiceCode.toLowerCase()
    ) {
      processedOrderData.seller_address = customFrom.customAddress;
      console.log('📋 [API_ORDERS_POST] Using custom from address for courier:', orderData.courier_service);
    }

    // Log the processed data for debugging
    console.log('🔍 [API_ORDERS_POST] Processed order data:', processedOrderData);

    // Handle Delhivery API call first if courier service is Delhivery (case-insensitive) and skip_tracking is not enabled
    let delhiveryResponse = null;
    if (orderData.courier_service && typeof orderData.courier_service === 'string' && orderData.courier_service.toLowerCase() === 'delhivery' && !orderData.skip_tracking) {
      try {
        console.log('🚚 [API_ORDERS_POST] Calling Delhivery API before creating order');
        console.log('🚚 [API_ORDERS_POST] Order data being sent to Delhivery:', JSON.stringify(processedOrderData, null, 2));
        console.log('🚚 [API_ORDERS_POST] Pickup location:', processedOrderData.pickup_location);
        
        // Create a temporary order object for Delhivery API call
        const tempOrder = {
          ...processedOrderData,
          id: 0 // Temporary ID for API call
        };
        
        delhiveryResponse = await delhiveryService.createOrder(tempOrder);
        
        console.log('🚚 [API_ORDERS_POST] Delhivery API response received:', JSON.stringify(delhiveryResponse, null, 2));
        
        if (!delhiveryResponse.success) {
          console.log('❌ [API_ORDERS_POST] Delhivery API failed, not creating order');
          return NextResponse.json({
            success: false,
            error: 'Delhivery API failed',
            details: delhiveryResponse.error || 'Failed to create order with Delhivery',
            delhiveryError: delhiveryResponse.error
          }, { status: 400 });
        }
        
        console.log('✅ [API_ORDERS_POST] Delhivery API succeeded, proceeding with order creation');
      } catch (error) {
        console.error('❌ [API_ORDERS_POST] Delhivery API error:', error);
        console.error('❌ [API_ORDERS_POST] Error details:', {
          message: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined
        });
        
        return NextResponse.json({
          success: false,
          error: 'Delhivery API failed',
          details: error instanceof Error ? error.message : 'Unknown error occurred while creating order with Delhivery'
        }, { status: 400 });
      }
    } else {
      if (orderData.courier_service && typeof orderData.courier_service === 'string' && orderData.courier_service.toLowerCase() === 'delhivery' && orderData.skip_tracking) {
        console.log('📝 [API_ORDERS_POST] Skipping Delhivery API - skip_tracking enabled for Delhivery order');
      } else {
        console.log('📝 [API_ORDERS_POST] Skipping Delhivery API for courier service:', orderData.courier_service);
      }
    }

    // Create order with client ID (only if Delhivery succeeded or not required)
    // Set tracking_status to 'pending' if no tracking ID is assigned
    const orderDataToCreate = {
      ...processedOrderData,
      created_by: user.id, // Track who created this order
      sub_group: subGroupName, // Track which sub-group the user belongs to
      tracking_status: processedOrderData.tracking_id ? null : 'pending'
    };
    
    const dtdc = isDtdcApi
      ? await createDtdcOrder(user, orderDataToCreate, request.headers.get('Idempotency-Key'), orderCreditCost, orderData.dtdcProduction)
      : null;
    const order = dtdc?.order ?? await prisma.orders.create({ data: orderDataToCreate });
    if (dtdc?.replay) {
      return NextResponse.json({ success: true, replay: true, order: {
        id: order.id, orderNumber: 'ORDER-' + order.id, referenceNumber: order.reference_number, trackingId: order.tracking_id
      } });
    }

    console.log('✅ [API_ORDERS_POST] Order created successfully:', order.id);

    // Update order with Delhivery data if available
    if (delhiveryResponse && delhiveryResponse.success) {
      await prisma.orders.update({
        where: { id: order.id },
        data: {
          delhivery_waybill_number: delhiveryResponse.waybill_number,
          delhivery_order_id: delhiveryResponse.order_id,
          delhivery_api_status: 'success',
          tracking_status: 'manifested',
          tracking_id: delhiveryResponse.waybill_number,
          last_delhivery_attempt: new Date()
        }
      });
      
      console.log('✅ [API_ORDERS_POST] Delhivery data updated in order');
    }

    // DTDC saves the order and debit atomically.
    if (!dtdc) {
      try {
        await CreditService.deductOrderCredits(client.id, user.id, order.id);
      } catch (creditError) {
        console.error('❌ [API_ORDERS_POST] Failed to deduct credits:', creditError);
      }
    }

    // Track order creation analytics
    try {
      // Determine creation pattern from request body
      const creationPattern = (orderData as any).creationPattern || 'manual';
      
      // Track order creation analytics
      await AnalyticsService.trackOrderCreation({
        orderId: order.id,
        clientId: auth.user.clientId,
        userId: auth.user.id,
        creationPattern
      });

      // Track create_order event
      await AnalyticsService.trackEvent({
        eventType: 'create_order',
        clientId: auth.user.clientId,
        userId: auth.user.id,
        eventData: {
          orderId: order.id,
          creationPattern,
          courierService: orderData.courier_service
        }
      });
      
      console.log('📊 [API_ORDERS_POST] Order analytics tracked:', {
        orderId: order.id,
        pattern: creationPattern
      });
    } catch (analyticsError) {
      console.warn('⚠️ [API_ORDERS_POST] Failed to track order analytics:', analyticsError);
    }

    // Fetch updated order data to get latest tracking number
    const updatedOrder = await prisma.orders.findUnique({
      where: { id: order.id }
    });

    if (!updatedOrder) {
      console.error('❌ [API_ORDERS_POST] Failed to fetch updated order data');
      return NextResponse.json({ error: 'Failed to fetch updated order data' }, { status: 500 });
    }


    // Trigger webhooks for order creation
    try {
      console.log('🔗 [API_ORDERS_POST] Triggering webhooks for order creation');
      
      const webhookData = {
        order: {
          id: updatedOrder.id,
          orderNumber: `ORDER-${updatedOrder.id}`,
          referenceNumber: updatedOrder.reference_number,
          trackingId: updatedOrder.tracking_id,
          name: updatedOrder.name,
          mobile: updatedOrder.mobile,
          address: updatedOrder.address,
          city: updatedOrder.city,
          state: updatedOrder.state,
          country: updatedOrder.country,
          pincode: updatedOrder.pincode,
          courierService: updatedOrder.courier_service,
          pickupLocation: updatedOrder.pickup_location,
          packageValue: updatedOrder.package_value,
          productDetails: updatedOrder.product_details,
          weight: updatedOrder.weight,
          totalItems: updatedOrder.total_items,
          isCod: updatedOrder.is_cod,
          codAmount: updatedOrder.cod_amount,
          resellerName: updatedOrder.reseller_name,
          resellerMobile: updatedOrder.reseller_mobile,
          createdAt: updatedOrder.created_at,
          updatedAt: updatedOrder.updated_at,
          delhiveryWaybillNumber: updatedOrder.delhivery_waybill_number,
          delhiveryOrderId: updatedOrder.delhivery_order_id,
          delhiveryApiStatus: updatedOrder.delhivery_api_status
        },
        client: {
          id: client.id,
          companyName: client.id, // Using client ID as company name fallback
          name: client.id, // Using client ID as name fallback
          email: user.email // Using user email as fallback
        }
      };

      // Trigger webhook asynchronously to not block the response
      WebhookService.triggerWebhooks('order.created', webhookData, client.id, updatedOrder.id)
        .then(() => {
          console.log('✅ [API_ORDERS_POST] Webhooks triggered successfully');
        })
        .catch((webhookError) => {
          console.error('❌ [API_ORDERS_POST] Webhook trigger failed:', webhookError);
        });
    } catch (webhookError) {
      console.error('❌ [API_ORDERS_POST] Webhook setup failed:', webhookError);
    }

    return NextResponse.json({
      success: true,
      order: {
        id: order.id,
        orderNumber: `ORDER-${order.id}`,
        referenceNumber: order.reference_number,
        trackingId: order.tracking_id,
        delhiveryStatus: order.delhivery_api_status
      }
    });

  } catch (error) {
    if (error instanceof BookingError) {
      return NextResponse.json({ success: false, error: error.message }, { status: error.status });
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
    
    // Get orders with pagination
    const [orders, totalCount] = await Promise.all([
      prisma.orders.findMany({
        where: whereClause,
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
      }),
      prisma.orders.count({ where: whereClause })
    ]);
    
    const totalPages = Math.ceil(totalCount / limit);
    
    console.log(`✅ [API_ORDERS_GET] Found ${orders.length} orders out of ${totalCount} total for client ID: ${client.id}`);
    
    // Parse products JSON string for each order
    const processedOrders = orders.map(order => {
      const parsedProducts = order.products ? JSON.parse(order.products) : null;
      if (parsedProducts && parsedProducts.length > 0) {
        console.log('🔍 [API_ORDERS_GET] Parsed products for order:', order.id, parsedProducts);
      }
      return {
        ...order,
        products: parsedProducts
      };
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
