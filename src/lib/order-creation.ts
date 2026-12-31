import type { Prisma } from '@prisma/client'
import type { OrderAnalyticsData } from './analytics-service'
import { submitOrder } from '@/lib/shipment-booking'
import { generateReferenceNumberWithPrefix, formatReferenceNumberWithPrefix } from '@/lib/reference-number'
import AnalyticsService from '@/lib/analytics-service'
import { CreditService } from '@/lib/credit-service'
import { WebhookService } from '@/lib/webhook-service'
import { normalizeProductDetails } from '@/lib/product-details'
import { customerName, customerNameError } from '@/lib/customer-name'
import type { AuthenticatedUser } from './auth-middleware'
import { prisma } from './prisma'

function result<T>(data: T, { status = 200 } = {}) {
  return { data, status }
}

type OrderSubmission = Record<string, unknown> & {
  courier_service: string
  mobile: string
  reseller_mobile?: string | null
  reference_number?: string
  package_value: string | number
  weight: string | number
  total_items: string | number
  cod_amount?: string | number | null
  dtdcProduction?: boolean
  creationPattern?: OrderAnalyticsData['creationPattern']
}

// Callers must resolve the actor and verify write access before submission.
export async function createClientOrder(
  user: AuthenticatedUser,
  orderData: OrderSubmission,
  submission: string | null,
) {
  const { client } = user
  if (
    typeof orderData?.courier_service !== 'string' ||
    !orderData.courier_service.trim() ||
    (orderData.skip_tracking != null && typeof orderData.skip_tracking !== 'boolean')
  ) {
    return result({ error: 'Invalid courier or tracking option.' }, { status: 400 })
  }
  orderData.courier_service = orderData.courier_service.trim()
  const isDtdcApi = orderData.courier_service.toLowerCase() === 'dtdc_api'
  if (isDtdcApi) {
    orderData.courier_service = 'dtdc_api'
    orderData.is_cod ??= false
    if (orderData.skip_tracking || orderData.waybill || orderData.tracking_id) {
      return result({ error: 'DTDC API always books and assigns its own AWB.' }, { status: 400 })
    }
  }
  try {
    orderData.product_details = normalizeProductDetails(orderData.product_details) ?? null
  } catch (error) {
    return result({ error: (error as Error).message }, { status: 400 })
  }

  const name = customerName(orderData.name)
  if (!name) return result({ error: customerNameError }, { status: 400 })
  orderData.name = name

  console.log('📦 [API_ORDERS_POST] Creating order for client ID:', client.id)

  const orderCreditCost = CreditService.getCreditCost('ORDER')

  // Verify the running client and database before any billable carrier call.
  // A dev server can retain an old Prisma instance after client regeneration.
  try {
    if (!prisma.orders.fields?.product_details || !prisma.shipment_bookings) {
      throw new Error('Prisma Client is stale: regenerate it and restart the server')
    }
    await prisma.orders.findFirst({
      where: { clientId: client.id },
      select: { product_details: true },
    })
  } catch (storageError) {
    console.error('Order storage readiness check failed:', storageError)
    return result(
      {
        error: 'Order creation is temporarily unavailable. Please try again shortly.',
      },
      { status: 503 },
    )
  }

  // Validate required fields
  const requiredFields = [
    'mobile',
    'address',
    'city',
    'state',
    'country',
    'pincode',
    'courier_service',
    'pickup_location',
    'package_value',
    'weight',
    'total_items',
  ]
  for (const field of requiredFields) {
    if (!orderData[field]) {
      return result({ error: `Missing required field: ${field}` }, { status: 400 })
    }
  }

  // Validate mobile number format
  const validateMobileNumber = (mobile: string): boolean => {
    // Remove any non-digit characters
    const cleanMobile = mobile.replace(/\D/g, '')

    // Handle different cases:
    // 1. 10 digits starting with 6-9 (direct mobile number)
    // 2. 12 digits starting with 91 (country code + mobile)
    // 3. 13 digits starting with 91 (country code + mobile with leading 0)

    if (cleanMobile.length === 10) {
      return /^[6-9]\d{9}$/.test(cleanMobile)
    } else if (cleanMobile.length === 12 && cleanMobile.startsWith('91')) {
      const mobilePart = cleanMobile.substring(2)
      return /^[6-9]\d{9}$/.test(mobilePart)
    } else if (cleanMobile.length === 13 && cleanMobile.startsWith('91')) {
      const mobilePart = cleanMobile.substring(3) // Remove 91 and leading 0
      return /^[6-9]\d{9}$/.test(mobilePart)
    }

    return false
  }

  if (!validateMobileNumber(orderData.mobile)) {
    return result(
      { error: 'Mobile number must be exactly 10 digits and start with 6, 7, 8, or 9' },
      { status: 400 },
    )
  }

  // Validate reseller mobile number if provided
  if (orderData.reseller_mobile && !validateMobileNumber(orderData.reseller_mobile)) {
    return result(
      { error: 'Reseller mobile number must be exactly 10 digits and start with 6, 7, 8, or 9' },
      { status: 400 },
    )
  }

  // Get client order configuration for reference number prefix
  const clientOrderConfig = await prisma.client_order_configs.findUnique({
    where: { clientId: client.id },
  })

  // Get user's sub-group name for the order
  let subGroupName = null
  if (user.role === 'child_user') {
    try {
      const userSubGroup = await prisma.user_sub_groups.findFirst({
        where: { userId: user.id },
        select: {
          subGroups: {
            select: { name: true },
          },
        },
      })
      subGroupName = userSubGroup?.subGroups?.name || null
    } catch (error) {
      console.error('Error fetching user sub-group for order creation:', error)
      subGroupName = null
    }
  }

  // Generate or format reference number with prefix configuration
  let referenceNumber: string
  if (orderData.reference_number && orderData.reference_number.trim()) {
    // Use custom reference value with mobile number and prefix configuration
    referenceNumber = formatReferenceNumberWithPrefix(
      orderData.reference_number.trim(),
      orderData.mobile,
      clientOrderConfig?.enableReferencePrefix ?? true,
    )
  } else {
    // Auto-generate reference number with prefix configuration
    referenceNumber = generateReferenceNumberWithPrefix(
      orderData.mobile,
      clientOrderConfig?.enableReferencePrefix ?? true,
    )
  }

  // Allow only order fields. Booking state, IDs, relations and wallet data are server-owned.
  const fields = [
    'name',
    'mobile',
    'phone',
    'address',
    'city',
    'state',
    'country',
    'pincode',
    'courier_service',
    'pickup_location',
    'reseller_name',
    'reseller_mobile',
    'is_cod',
    'product_description',
    'product_details',
    'shipment_length',
    'shipment_breadth',
    'shipment_height',
    'return_address',
    'return_pincode',
    'fragile_shipment',
    'seller_name',
    'seller_address',
    'seller_gst',
    'invoice_number',
    'commodity_value',
    'tax_value',
    'category_of_goods',
    'vendor_pickup_location',
    'hsn_code',
    'seller_cst_no',
    'seller_tin',
    'invoice_date',
    'return_reason',
    'ewbn',
    'products',
  ]
  const processedOrderData = {
    ...Object.fromEntries(fields.filter((k) => k in orderData).map((k) => [k, orderData[k]])),
    package_value: parseFloat(String(orderData.package_value)) || 0,
    weight: parseFloat(String(orderData.weight)) || 0,
    total_items: parseInt(String(orderData.total_items)) || 1,
    cod_amount: orderData.cod_amount ? parseFloat(String(orderData.cod_amount)) : null,
    tracking_id: String(orderData.waybill || orderData.tracking_id || '').trim() || null,
    reference_number: referenceNumber,
    clientId: client.id,
    created_at: new Date(),
    updated_at: new Date(),
  } as Prisma.ordersUncheckedCreateInput

  // Handle products field - convert to JSON if present
  if (orderData.products && Array.isArray(orderData.products)) {
    processedOrderData.products = JSON.stringify(orderData.products)
  }

  // Apply user's custom from address for this courier (overrides profile/address when order uses selected courier)
  const customFrom = await prisma.user_custom_from_address.findUnique({
    where: { userId: user.id },
  })
  if (
    customFrom?.overwriteFromAddress &&
    customFrom.courierServiceCode &&
    customFrom.customAddress &&
    orderData.courier_service &&
    String(orderData.courier_service).toLowerCase() === customFrom.courierServiceCode.toLowerCase()
  ) {
    processedOrderData.seller_address = customFrom.customAddress
    console.log('📋 [API_ORDERS_POST] Using custom from address for courier:', orderData.courier_service)
  }

  const { order, replay } = await submitOrder(
    user,
    {
      ...processedOrderData,
      created_by: user.id,
      sub_group: subGroupName,
      tracking_status: processedOrderData.tracking_id ? null : 'pending',
    },
    submission,
    orderCreditCost,
    {
      skipTracking: orderData.skip_tracking === true,
      customReference: orderData.reference_number?.trim() || undefined,
      production: orderData.dtdcProduction,
      finishOnly: orderData.finishOnly === true || orderData.recoveryWaybill !== undefined,
      recoveryWaybill: typeof orderData.recoveryWaybill === 'string' ? orderData.recoveryWaybill.trim() : undefined,
    },
  )
  if (replay) {
    return result({
      success: true,
      replay: true,
      order: {
        id: order.id,
        orderNumber: 'ORDER-' + order.id,
        referenceNumber: order.reference_number,
        trackingId: order.tracking_id,
        delhiveryStatus: order.delhivery_api_status,
      },
    })
  }

  // Track order creation analytics
  try {
    // Determine creation pattern from request body
    const creationPattern = orderData.creationPattern || 'manual'

    // Track order creation analytics
    await AnalyticsService.trackOrderCreation({
      orderId: order.id,
      clientId: user.clientId,
      userId: user.id,
      creationPattern,
    })

    // Track create_order event
    await AnalyticsService.trackEvent({
      eventType: 'create_order',
      clientId: user.clientId,
      userId: user.id,
      eventData: {
        orderId: order.id,
        creationPattern,
        courierService: orderData.courier_service,
      },
    })

    console.log('📊 [API_ORDERS_POST] Order analytics tracked:', {
      orderId: order.id,
      pattern: creationPattern,
    })
  } catch (analyticsError) {
    console.warn('⚠️ [API_ORDERS_POST] Failed to track order analytics:', analyticsError)
  }

  // Trigger webhooks for order creation
  try {
    console.log('🔗 [API_ORDERS_POST] Triggering webhooks for order creation')

    const webhookData = {
      order: {
        id: order.id,
        orderNumber: `ORDER-${order.id}`,
        referenceNumber: order.reference_number,
        trackingId: order.tracking_id,
        name: order.name,
        mobile: order.mobile,
        address: order.address,
        city: order.city,
        state: order.state,
        country: order.country,
        pincode: order.pincode,
        courierService: order.courier_service,
        pickupLocation: order.pickup_location,
        packageValue: order.package_value,
        productDetails: order.product_details,
        weight: order.weight,
        totalItems: order.total_items,
        isCod: order.is_cod,
        codAmount: order.cod_amount,
        resellerName: order.reseller_name,
        resellerMobile: order.reseller_mobile,
        createdAt: order.created_at,
        updatedAt: order.updated_at,
        delhiveryWaybillNumber: order.delhivery_waybill_number,
        delhiveryOrderId: order.delhivery_order_id,
        delhiveryApiStatus: order.delhivery_api_status,
      },
      client: {
        id: client.id,
        companyName: client.id, // Using client ID as company name fallback
        name: client.id, // Using client ID as name fallback
        email: user.email, // Using user email as fallback
      },
    }

    // Trigger webhook asynchronously to not block the response
    WebhookService.triggerWebhooks('order.created', webhookData, client.id, order.id)
      .then(() => {
        console.log('✅ [API_ORDERS_POST] Webhooks triggered successfully')
      })
      .catch((webhookError) => {
        console.error('❌ [API_ORDERS_POST] Webhook trigger failed:', webhookError)
      })
  } catch (webhookError) {
    console.error('❌ [API_ORDERS_POST] Webhook setup failed:', webhookError)
  }

  return result({
    success: true,
    order: {
      id: order.id,
      orderNumber: `ORDER-${order.id}`,
      referenceNumber: order.reference_number,
      trackingId: order.tracking_id,
      delhiveryStatus: order.delhivery_api_status,
    },
  })
}
