/**
 * Persistent Rate Limiter
 * Uses database for rate limiting to prevent bypass on server restart
 */

import { verify } from 'jsonwebtoken';
import { prisma } from './prisma';
import { NextRequest } from 'next/server';

// Rate limiting configuration
const rateLimitConfig = {
  auth: { windowMs: 15 * 60 * 1000, maxRequests: 5 },
  api: { windowMs: 15 * 60 * 1000, maxRequests: 100 },
  upload: { windowMs: 15 * 60 * 1000, maxRequests: 10 },
  webhook: { windowMs: 60 * 1000, maxRequests: 20 }
};

interface RateLimitResult {
  allowed: boolean;
  message?: string;
  remaining?: number;
  resetTime?: number;
}

/**
 * Get client identifier for rate limiting
 */
function getClientIdentifier(request: NextRequest): string {
  const header = request.headers.get('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : request.cookies.get('auth-token')?.value;
  if (token && process.env.JWT_SECRET) {
    try {
      const claims = verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      if (typeof claims !== 'string' && typeof claims.userId === 'string' && claims.userId) {
        return `user:${claims.userId}`;
      }
    } catch {
      // Invalid credentials share the anonymous bucket.
    }
  }
  const ip = request.headers.get('x-real-ip') || request.headers.get('x-forwarded-for')?.split(',')[0].trim();
  return `ip:${ip || 'unknown'}`;
}

function rateLimitKey(request: NextRequest, type: keyof typeof rateLimitConfig) {
  const identifier = getClientIdentifier(request);
  // Keep regular authenticated API traffic on different endpoints independent.
  return type === 'api' && identifier.startsWith('user:')
    ? `${type}:${identifier}:${request.nextUrl.pathname}`
    : `${type}:${identifier}`;
}

/**
 * Clean up expired rate limit entries
 */
async function cleanupExpiredEntries(): Promise<void> {
  try {
    const now = new Date();
    await prisma.rate_limits.deleteMany({
      where: {
        expiresAt: {
          lt: now
        }
      }
    });
  } catch (error) {
    console.error('❌ Error cleaning up expired rate limit entries:', error);
  }
}

/**
 * Persistent rate limiting
 */
export async function rateLimit(
  request: NextRequest,
  type: keyof typeof rateLimitConfig = 'api'
): Promise<RateLimitResult> {
  const config = rateLimitConfig[type];
  const now = new Date();

  // Get client identifier
  const key = rateLimitKey(request, type);

  try {
    // Clean up expired entries periodically (10% chance)
    if (Math.random() < 0.1) {
      await cleanupExpiredEntries();
    }

    // An expired row must not carry its count into the next window. The upsert
    // increments atomically even when several requests arrive at the same time.
    await prisma.rate_limits.deleteMany({ where: { key, expiresAt: { lte: now } } });
    const entry = await prisma.rate_limits.upsert({
      where: { key },
      create: {
        id: crypto.randomUUID(), key, count: 1, windowStart: now,
        expiresAt: new Date(now.getTime() + config.windowMs), updatedAt: now
      },
      update: { count: { increment: 1 }, updatedAt: now }
    });
    const resetTime = entry.expiresAt.getTime();
    if (entry.count > config.maxRequests) {
      const seconds = Math.ceil((resetTime - now.getTime()) / 1000);
      return { allowed: false, message: `Too many requests. Please try again in ${seconds} seconds.`, remaining: 0, resetTime };
    }
    return { allowed: true, remaining: config.maxRequests - entry.count, resetTime };
  } catch (error) {
    console.error('❌ Rate limiting error:', error);
    // Fail open - allow request if rate limiting fails
    return { allowed: true };
  }
}

/**
 * Get rate limit status for a client
 */
export async function getRateLimitStatus(
  request: NextRequest,
  type: keyof typeof rateLimitConfig = 'api'
): Promise<{ count: number; limit: number; remaining: number; resetTime: number }> {
  const config = rateLimitConfig[type];
  const key = rateLimitKey(request, type);

  try {
    const existing = await prisma.rate_limits.findFirst({
      where: { key }
    });

    if (!existing) {
      return {
        count: 0,
        limit: config.maxRequests,
        remaining: config.maxRequests,
        resetTime: Date.now() + config.windowMs
      };
    }

    const now = new Date();

    if (existing.expiresAt <= now) {
      return {
        count: 0,
        limit: config.maxRequests,
        remaining: config.maxRequests,
        resetTime: now.getTime() + config.windowMs
      };
    }

    return {
      count: existing.count,
      limit: config.maxRequests,
      remaining: Math.max(0, config.maxRequests - existing.count),
      resetTime: existing.expiresAt.getTime()
    };
  } catch (error) {
    console.error('❌ Error getting rate limit status:', error);
    return {
      count: 0,
      limit: config.maxRequests,
      remaining: config.maxRequests,
      resetTime: Date.now() + config.windowMs
    };
  }
}

/**
 * Reset rate limit for a client (admin function)
 */
export async function resetRateLimit(
  clientId: string,
  type?: keyof typeof rateLimitConfig
): Promise<boolean> {
  try {
    const whereClause: any = {};

    if (type) {
      const key = `${type}:${clientId}`;
      whereClause.OR = [{ key }, { key: { startsWith: key + ':' } }];
    } else {
      whereClause.key = {
        contains: clientId
      };
    }

    await prisma.rate_limits.deleteMany({
      where: whereClause
    });

    return true;
  } catch (error) {
    console.error('❌ Error resetting rate limit:', error);
    return false;
  }
}
