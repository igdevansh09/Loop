import { Inject, Injectable } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { APP_ENV, type AppEnv } from '../config/env.js';

/**
 * Wraps the server-side Supabase client (service role).
 * Keep this strictly inside server/ — never expose service_role to the mobile app.
 */
@Injectable()
export class SupabaseService {
  readonly admin: SupabaseClient;

  constructor(@Inject(APP_ENV) env: AppEnv) {
    this.admin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }
}
