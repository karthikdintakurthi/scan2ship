import { NextRequest, NextResponse } from 'next/server';
import { getDelhiveryApiKey } from '@/lib/pickup-location-config';
import { prisma } from '@/lib/prisma';
import { orderAccessScope } from '@/lib/order-access'
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';

interface DelhiveryTrackingResponse {
  ShipmentData?: Array<{
    Shipment: {
      AWB: string;
      Status: {
        Status: string;
        StatusLocation: string;
        StatusDateTime: string;
        StatusCode: string;
        Instructions: string;
      };
      Origin: string;
      Destination: string;
      PickUpDate: string;
      DeliveryDate?: string;
      ExpectedDeliveryDate?: string;
      Scans: Array<{
        ScanDetail: {
          ScanDateTime: string;
          Scan: string;
          ScannedLocation: string;
          StatusCode: string;
          Instructions: string;
        };
      }>;
      Consignee: {
        Name: string;
        City: string;
        State: string;
        PinCode: number;
      };
      SenderName: string;
      ReferenceNo: string;
    };
  }>;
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

    if (!waybillNumber) {
      return NextResponse.json({ error: 'Waybill number is required' }, { status: 400 });
    }

    const scope = await orderAccessScope(user);
    const orders = await prisma.orders.findMany({
      where: {
        AND: [scope, {
          courier_service: { equals: 'delhivery', mode: 'insensitive' },
          OR: [{ delhivery_waybill_number: waybillNumber }, { tracking_id: waybillNumber }]
        }]
      },
      select: { id: true, pickup_location: true },
      take: 2
    });
    if (orders.length !== 1) {
      return NextResponse.json({ error: 'No unique shipment match.' }, { status: 404 });
    }
    const [order] = orders;
    const key = await getDelhiveryApiKey(order.pickup_location, user.clientId);
    if (!key) {
      return NextResponse.json({ error: 'Check Delhivery configuration for this pickup.' }, { status: 400 });
    }

    const params = new URLSearchParams({ waybill: waybillNumber });
    const delhiveryResponse = await fetch(`https://track.delhivery.com/api/v1/packages/json/?${params}`, {
      headers: { Authorization: `Token ${key}`, Accept: 'application/json' },
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000)
    });
    if (!delhiveryResponse.ok) {
      return NextResponse.json({ error: `Delhivery API error: ${delhiveryResponse.status}` }, { status: 502 });
    }

    const delhiveryResult: DelhiveryTrackingResponse = await delhiveryResponse.json();


    if (!delhiveryResult.ShipmentData || delhiveryResult.ShipmentData.length === 0) {
      return NextResponse.json({ 
        error: 'No tracking data found for this waybill number' 
      }, { status: 404 });
    }

    const shipment = delhiveryResult.ShipmentData.find(item => String(item.Shipment?.AWB) === waybillNumber)?.Shipment;
    if (!shipment) return NextResponse.json({ error: 'Tracking number not returned by carrier' }, { status: 404 });
    
    // Transform Delhivery response to our expected format
    const trackingData = {
      waybill: shipment.AWB,
      status: shipment.Status.Status,
      status_description: shipment.Status.Instructions,
      origin: shipment.Origin,
      destination: shipment.Destination,
      current_location: shipment.Status.StatusLocation,
      current_status: shipment.Status.Status,
      current_status_description: shipment.Status.Instructions,
      pickup_date: shipment.PickUpDate,
      delivered_date: shipment.DeliveryDate || null,
      expected_delivery_date: shipment.ExpectedDeliveryDate || null,
      tracking_events: (shipment.Scans || []).map(scan => ({
        status: scan.ScanDetail.Scan,
        status_description: scan.ScanDetail.Instructions,
        location: scan.ScanDetail.ScannedLocation,
        timestamp: scan.ScanDetail.ScanDateTime,
        remarks: scan.ScanDetail.StatusCode
      }))
    };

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
      data: trackingData
    });

    securityHeaders(response);
    return response;

  } catch {
    const response = NextResponse.json({ error: 'Unable to load shipment tracking.' }, { status: 500 });
    securityHeaders(response);
    return response;
  }
}
