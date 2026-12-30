import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  SupabaseAuthGuard,
  type AuthenticatedRequest,
} from '../src/auth/supabase-auth.guard.js';
import type { SupabaseService } from '../src/supabase/supabase.service.js';

function makeContext(authorization?: string): {
  context: ExecutionContext;
  request: AuthenticatedRequest;
} {
  const request = {
    headers: authorization ? { authorization } : {},
  } as AuthenticatedRequest;

  const context = {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as ExecutionContext;

  return { context, request };
}

describe('SupabaseAuthGuard', () => {
  it('rejects requests without a Bearer token', async () => {
    const supabase = {
      admin: { auth: { getUser: vi.fn() } },
    } as unknown as SupabaseService;

    const guard = new SupabaseAuthGuard(supabase);
    const { context } = makeContext();

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('rejects invalid or expired tokens', async () => {
    const getUser = vi.fn().mockResolvedValue({
      data: { user: null },
      error: new Error('JWT expired'),
    });
    const supabase = {
      admin: { auth: { getUser } },
    } as unknown as SupabaseService;

    const guard = new SupabaseAuthGuard(supabase);
    const { context } = makeContext('Bearer bad.token.here');

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(getUser).toHaveBeenCalledWith('bad.token.here');
  });

  it('attaches the verified user identity on success', async () => {
    const getUser = vi.fn().mockResolvedValue({
      data: {
        user: {
          id: '11111111-1111-4111-8111-111111111111',
          email: 'dev@example.com',
          user_metadata: { user_name: 'igdevansh09' },
        },
      },
      error: null,
    });
    const supabase = {
      admin: { auth: { getUser } },
    } as unknown as SupabaseService;

    const guard = new SupabaseAuthGuard(supabase);
    const { context, request } = makeContext('Bearer good.token');

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      email: 'dev@example.com',
      githubHandle: 'igdevansh09',
    });
  });
});
