import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { prisma } from '@/lib/prisma';

const API_VERSION = process.env.SHOPIFY_API_VERSION || '2023-10';

// Utility function to update Shopify order
async function updateShopifyTracking(orderId: string, trackingNumber: string, shop: { shopDomain: string; accessToken: string }) {
  const shopifyDomain = `https://${shop.shopDomain}`;
  const trackingUrl = `https://www.delhivery.com/track/package/${encodeURIComponent(trackingNumber)}`;
  const headers = {
    'X-Shopify-Access-Token': shop.accessToken,
    'Content-Type': 'application/json',
  };

  try {
    console.log(`🛍️ [DELHIVERY_WEBHOOK] Updating Shopify order ${orderId} with tracking ${trackingNumber}`);

    // 1. Get the fulfillment order ID
    const getFulfillmentOrdersUrl = `${shopifyDomain}/admin/api/${API_VERSION}/orders/${orderId}/fulfillment_orders.json`;
    const getResponse = await fetch(getFulfillmentOrdersUrl, { headers, redirect: 'error' });

    if (!getResponse.ok) {
      const errorText = await getResponse.text();
      throw new Error(`Failed to get fulfillment orders: ${getResponse.status} - ${errorText}`);
    }

    const fulfillmentOrdersData = await getResponse.json();
    const fulfillmentOrders = fulfillmentOrdersData.fulfillment_orders;

    if (!fulfillmentOrders || fulfillmentOrders.length === 0) {
      console.log(`⚠️ [DELHIVERY_WEBHOOK] No fulfillment orders found for Shopify Order ID: ${orderId}`);
      return { success: false, error: 'No fulfillment orders found' };
    }

    const fulfillmentOrderId = fulfillmentOrders[0].id;
    console.log(`✅ [DELHIVERY_WEBHOOK] Found fulfillment order ID: ${fulfillmentOrderId}`);

    // 2. Create the fulfillment with tracking details
    const createFulfillmentUrl = `${shopifyDomain}/admin/api/${API_VERSION}/fulfillments.json`;
    const payload = {
      fulfillment: {
        line_items_by_fulfillment_order: [
          { fulfillment_order_id: fulfillmentOrderId },
        ],
        tracking_info: {
          number: trackingNumber,
          company: 'Delhivery',
          url: trackingUrl,
        },
        notify_customer: true,
      },
    };

    const postResponse = await fetch(createFulfillmentUrl, {
      method: 'POST', redirect: 'error',
      headers,
      body: JSON.stringify(payload)
    });

    if (!postResponse.ok) {
      const errorText = await postResponse.text();
      throw new Error(`Failed to create fulfillment: ${postResponse.status} - ${errorText}`);
    }

    const result = await postResponse.json();
    console.log(`✅ [DELHIVERY_WEBHOOK] Successfully updated Shopify order ${orderId} with tracking`);
    return { success: true, data: result };

  } catch (error) {
    console.error(`❌ [DELHIVERY_WEBHOOK] Error updating Shopify order ${orderId}:`, error);
    throw new Error(`Failed to update Shopify tracking: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export async function POST(request: NextRequest) {
  const secret = process.env.DELHIVERY_WEBHOOK_SECRET;
  if (!secret || secret === 'your_delhivery_webhook_secret_here') {
    return NextResponse.json({ error: 'Webhook authentication is not configured.' }, { status: 503 });
  }
  const expected = Buffer.from('Bearer ' + secret);
  const supplied = Buffer.from(request.headers.get('authorization') || '');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return NextResponse.json({ error: 'Unauthorized webhook' }, { status: 401 });
  }
  try {
    const body = await request.json().catch(() => null);
    const { order_id, awb, status } = body?.tracking_data ?? {};
    const number = String(awb ?? '').trim();
    const shopifyId = String(order_id ?? '').trim();
    if (!/^\d+$/.test(shopifyId) || !/^\d+$/.test(number) || typeof status !== 'string') {
      return NextResponse.json({ error: 'Invalid tracking data' }, { status: 400 });
    }
    if (!['shipped', 'dispatched', 'in_transit'].includes(status.toLowerCase())) {
      return NextResponse.json({ success: true, ignored: true });
    }
    // Only notify a shop when both the shipment and its stored Shopify link agree.
    const orders = await prisma.orders.findMany({
      where: { tracking_id: number, courier_service: { equals: 'delhivery', mode: 'insensitive' } },
      select: { id: true, clientId: true, delhivery_api_status: true, delhivery_waybill_number: true }, take: 2
    });
    const order = orders[0];
    if (orders.length !== 1 || (order.delhivery_waybill_number && order.delhivery_waybill_number !== number)) {
      return NextResponse.json({ error: 'No unique shipment match' }, { status: 404 });
    }
    const linked = await prisma.shopify_orders.findFirst({
      where: { clientId: order.clientId, scan2shipOrderId: order.id, shopifyOrderId: shopifyId },
      select: { id: true }
    });
    if (!linked) return NextResponse.json({ error: 'Shopify order link not found' }, { status: 404 });
    if (order.delhivery_api_status === 'shipped') return NextResponse.json({ success: true, ignored: true });
    const shops = await prisma.shopify_integrations.findMany({
      where: { clientId: order.clientId, isActive: true },
      select: { shopDomain: true, accessToken: true }, take: 2
    });
    if (shops.length !== 1 || !shops[0].accessToken) {
      return NextResponse.json({ error: 'Check the linked Shopify store.' }, { status: 409 });
    }
    const result = await updateShopifyTracking(shopifyId, number, shops[0]);
    if (!result.success) return NextResponse.json({ error: 'No Shopify fulfillment available.' }, { status: 409 });
    await prisma.orders.update({
      where: { id: order.id, clientId: order.clientId, tracking_id: number },
      data: { delhivery_api_status: 'shipped', updated_at: new Date() }
    });
    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: 'Could not complete shipment notification.' }, { status: 502 });
  }
}
