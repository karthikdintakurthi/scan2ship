import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';

async function authorizeCourierRequest(request: NextRequest, requiredRole: UserRole, permission: PermissionLevel) {
  const blocked = await applySecurityMiddleware(
    request,
    new NextResponse(),
    { rateLimit: 'api', cors: true, securityHeaders: true }
  );
  if (blocked) {
    securityHeaders(blocked);
    return { user: null, response: blocked };
  }

  const auth = await authorizeUser(request, {
    requiredRole,
    requiredPermissions: [permission],
    requireActiveUser: true,
    requireActiveClient: true
  });
  if (auth.response) securityHeaders(auth.response);
  return auth;
}

export async function GET(request: NextRequest) {
  try {
    const auth = await authorizeCourierRequest(request, UserRole.CHILD_USER, PermissionLevel.READ);
    if (!auth.user) return auth.response;
    const { clientId } = auth.user;

    // Get courier services for the current client
    const courierServices = await prisma.courier_services.findMany({
      where: { clientId },
      orderBy: { name: 'asc' }
    });

    const dtdcPickups = courierServices.some(s => s.code === 'dtdc_api' && s.isActive)
      ? await prisma.dtdc_accounts.findMany({
          where: { clientId, enabled: true }, select: { pickup: true, production: true }
        })
      : [];
    // Transform courier services to match the expected format
    const formattedServices = courierServices.map(service => ({
      id: service.id,
      value: service.code,
      ...(service.code === 'dtdc_api' ? { dtdcPickups } : {}),
      label: service.name,
      isActive: service.isActive,
      isDefault: service.isDefault,
      // Rate calculation fields
      baseRate: service.baseRate,
      ratePerKg: service.ratePerKg,
      minWeight: service.minWeight,
      maxWeight: service.maxWeight,
      codCharges: service.codCharges,
      freeShippingThreshold: service.freeShippingThreshold,
      estimatedDays: service.estimatedDays
    }));

    // Get client name for response
    const client = await prisma.clients.findUnique({
      where: { id: clientId },
      select: { companyName: true }
    });

    const response = NextResponse.json({
      courierServices: formattedServices,
      clientId,
      clientName: client?.companyName || clientId
    });

    // Apply security headers
    securityHeaders(response);
    return response;

  } catch (error) {
    console.error('❌ [API_COURIER_SERVICES_GET] Error fetching courier services:', error);
    const response = NextResponse.json(
      { error: 'Failed to fetch courier services' },
      { status: 500 }
    );
    securityHeaders(response);
    return response;
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizeCourierRequest(request, UserRole.CHILD_USER, PermissionLevel.WRITE);
    if (!auth.user) return auth.response;
    const { clientId } = auth.user;

    const body = await request.json();
    const { 
      name, 
      code, 
      isActive,
      baseRate,
      ratePerKg,
      minWeight,
      maxWeight,
      codCharges,
      freeShippingThreshold,
      estimatedDays
    } = body;

    if (!name || !code) {
      return NextResponse.json({ error: 'Name and code are required' }, { status: 400 });
    }

    // Create new courier service with rate configuration
    const newService = await prisma.courier_services.create({
      data: {
        id: `courier-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        name: name,
        code: code,
        isActive: isActive !== false,
        isDefault: false,
        clientId,
        // Rate calculation fields
        baseRate: baseRate ? parseFloat(baseRate) : null,
        ratePerKg: ratePerKg ? parseFloat(ratePerKg) : null,
        minWeight: minWeight ? parseFloat(minWeight) : null,
        maxWeight: maxWeight ? parseFloat(maxWeight) : null,
        codCharges: codCharges ? parseFloat(codCharges) : null,
        freeShippingThreshold: freeShippingThreshold ? parseFloat(freeShippingThreshold) : null,
        estimatedDays: estimatedDays ? parseInt(estimatedDays) : null
      }
    });

    const response = NextResponse.json({
      success: true,
      service: {
        id: newService.id,
        value: newService.code,
        label: newService.name,
        isActive: newService.isActive,
        isDefault: newService.isDefault,
        baseRate: newService.baseRate,
        ratePerKg: newService.ratePerKg,
        minWeight: newService.minWeight,
        maxWeight: newService.maxWeight,
        codCharges: newService.codCharges,
        freeShippingThreshold: newService.freeShippingThreshold,
        estimatedDays: newService.estimatedDays
      }
    });

    securityHeaders(response);
    return response;

  } catch (error) {
    console.error('❌ [API_COURIER_SERVICES_POST] Error creating courier service:', error);
    const response = NextResponse.json(
      { error: 'Failed to create courier service' },
      { status: 500 }
    );
    securityHeaders(response);
    return response;
  }
}

export async function PUT(request: NextRequest) {
  try {
    const auth = await authorizeCourierRequest(request, UserRole.USER, PermissionLevel.WRITE);
    if (!auth.user) return auth.response;
    const { clientId } = auth.user;

    const body = await request.json();
    const { services } = body;

    if (!Array.isArray(services)) {
      return NextResponse.json({ error: 'Services array is required' }, { status: 400 });
    }

    // Update courier services with rate configuration
    const updates = services.filter(service => service.id).map(service =>
      prisma.courier_services.update({
        where: { id: service.id, clientId },
        data: {
          name: service.label,
          code: service.value,
          isActive: service.isActive !== false,
          isDefault: service.isDefault || false,
          // Rate calculation fields
          baseRate: service.baseRate ? parseFloat(service.baseRate) : null,
          ratePerKg: service.ratePerKg ? parseFloat(service.ratePerKg) : null,
          minWeight: service.minWeight ? parseFloat(service.minWeight) : null,
          maxWeight: service.maxWeight ? parseFloat(service.maxWeight) : null,
          codCharges: service.codCharges ? parseFloat(service.codCharges) : null,
          freeShippingThreshold: service.freeShippingThreshold ? parseFloat(service.freeShippingThreshold) : null,
          estimatedDays: service.estimatedDays ? parseInt(service.estimatedDays) : null
        }
      })
    );

    await prisma.$transaction(updates);

    const response = NextResponse.json({
      success: true,
      message: 'Courier services updated successfully'
    });

    securityHeaders(response);
    return response;

  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
      return NextResponse.json({ error: 'Courier service not found' }, { status: 404 });
    }
    console.error('❌ [API_COURIER_SERVICES_PUT] Error updating courier services:', error);
    const response = NextResponse.json(
      { error: 'Failed to update courier services' },
      { status: 500 }
    );
    securityHeaders(response);
    return response;
  }
}
