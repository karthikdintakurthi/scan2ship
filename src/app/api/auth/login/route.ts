import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { applySecurityMiddleware, InputValidator } from '@/lib/security-middleware';
import { checkLoginAccount, finishLogin, loginAddress, loginSlots } from '@/lib/login-rate-limiter';
import { securityConfig } from '@/lib/security-config';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// Use the registration cost for missing credentials to avoid an early return
// that would reveal which addresses have accounts.
const dummyHash = '$2b$12$20qoZEBvpFsO438EWUS22eGahtu.3dvBoovhn3Y1DNmybnCYJIhlO';

export async function POST(request: NextRequest) {
  try {
    // Apply security middleware (rate limiting for auth endpoints)
    const securityResponse = await applySecurityMiddleware(
      request,
      new NextResponse(),
      { rateLimit: 'login', cors: true, securityHeaders: true }
    );
    
    if (securityResponse) {
      return securityResponse;
    }

    // Parse and validate request body
    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON in request body' },
        { status: 400 }
      );
    }
    
    // Input validation
    const emailValidation = InputValidator.validateEmail(body?.email);
    if (!emailValidation.valid) {
      return NextResponse.json(
        { error: emailValidation.error },
        { status: 400 }
      );
    }
    
    const passwordValidation = InputValidator.validateString(body?.password, {
      required: true,
      minLength: securityConfig.password.minLength,
      maxLength: securityConfig.password.maxLength
    });
    
    if (!passwordValidation.valid) {
      return NextResponse.json(
        { error: passwordValidation.error },
        { status: 400 }
      );
    }

    const { email, password } = {
      email: emailValidation.value!,
      password: passwordValidation.value!
    };

    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('Missing JWT configuration');
    const slots = loginSlots(email, secret);
    const blocked = await checkLoginAccount(slots);
    if (blocked) return blocked;

    // Find user with client information
    const user = await prisma.users.findFirst({
      where: { 
        email: email,
        isActive: true
      },
      include: {
        clients: true
      }
    });

    const matches = await bcrypt.compare(password, user?.password || dummyHash);
    if (!user?.isActive || !user.clients?.isActive || !user.password || !matches) {
      return await finishLogin(slots, null);
    }

    return await finishLogin(slots, async (tx) => {
      const loginToken = jwt.sign(
        {
          userId: user.id,
          clientId: user.clientId,
          email: user.email,
          role: user.role
        },
        secret,
        {
          jwtid: crypto.randomUUID(), // Unique even for two sign-ins within one second.
          expiresIn: '8h',
          issuer: process.env.JWT_ISSUER || 'scan2ship-saas',
          audience: process.env.JWT_AUDIENCE || 'scan2ship-users',
          algorithm: 'HS256'
        }
      );

      // Revoke and replace atomically so a failed insert leaves prior sessions intact.
      await tx.sessions.updateMany({
        where: { userId: user.id, isActive: true },
        data: { isActive: false, revokedAt: new Date() }
      });

      // Create new session
      const sessionExpiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000); // 8 hours
      const now = new Date();
      const session = await tx.sessions.create({
        data: {
          id: crypto.randomUUID(),
          userId: user.id,
          clientId: user.clientId,
          sessionToken: loginToken,
          refreshToken: crypto.randomUUID(),
          ipAddress: loginAddress(request),
          userAgent: request.headers.get('user-agent') || 'unknown',
          role: user.role,
          permissions: JSON.stringify(['read', 'write']),
          expiresAt: sessionExpiresAt,
          lastActivity: now,
          isActive: true,
          createdAt: now
        }
      });

      // Return user data and session
      const response = NextResponse.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          isActive: user.isActive,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
          clientId: user.clientId,
          clients: user.clients
        },
        client: user.clients,
        session: {
          token: loginToken,
          expiresAt: session.expiresAt
        }
      });

      // Apply security headers
      response.headers.set('X-Content-Type-Options', 'nosniff');
      response.headers.set('X-Frame-Options', 'DENY');
      response.headers.set('X-XSS-Protection', '1; mode=block');

      response.headers.set('Cache-Control', 'no-store');
      return response;
    });
  } catch {
    // Neither a limiter outage nor a session write failure may bypass the gate.
    console.error('[LOGIN] Authentication service unavailable');
    return NextResponse.json(
      { error: 'Sign-in is temporarily unavailable. Please try again shortly.' },
      { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '10' } }
    );
  }
}
