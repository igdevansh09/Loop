import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { SupabaseService } from '../supabase/supabase.service.js';

export interface AuthenticatedUser {
  id: string;
  email?: string;
  githubHandle?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

/**
 * Verifies the caller's Supabase JWT on every protected route.
 * Identity ALWAYS comes from the verified token (req.user.id), never from
 * a user_id field inside the request body or query string.
 */
@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  constructor(
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = request.headers.authorization ?? '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      throw new UnauthorizedException('Missing Bearer token');
    }

    const token = match[1].trim();
    if (!token) {
      throw new UnauthorizedException('Empty Bearer token');
    }

    const { data, error } = await this.supabase.admin.auth.getUser(token);
    if (error || !data.user) {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const githubHandle =
      typeof data.user.user_metadata?.user_name === 'string'
        ? data.user.user_metadata.user_name
        : undefined;

    request.user = {
      id: data.user.id,
      email: data.user.email,
      githubHandle,
    };

    return true;
  }
}
