import { authorizeUser, UserRole } from '@/lib/auth-middleware';
import type { NextRequest } from 'next/server';

export async function GET(request: NextRequest) {
  const access = await authorizeUser(request, { requiredRole: UserRole.MASTER_ADMIN });
  if (!access.user) return access.response;
  try {
    const envVars = {
      CATALOG_APP_URL: process.env.CATALOG_APP_URL,
      NODE_ENV: process.env.NODE_ENV,
      VERCEL: process.env.VERCEL,
      // Add other relevant env vars
    };
    
    return Response.json({
      message: 'Environment variables debug',
      envVars,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}
