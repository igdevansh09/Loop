import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JobsService } from '../src/jobs/jobs.service.js';
import type { JobRecord } from '../src/jobs/jobs.types.js';
import type { SupabaseService } from '../src/supabase/supabase.service.js';

const mockAdd = vi.fn();
const mockClose = vi.fn();

vi.mock('bullmq', () => ({
  Queue: class MockQueue {
    add = mockAdd;
    close = mockClose;
  },
}));

const sampleRow: JobRecord = {
  id: '22222222-2222-4222-8222-222222222222',
  user_id: '11111111-1111-4111-8111-111111111111',
  type: 'ping',
  status: 'queued',
  bull_job_id: null,
  payload: { message: 'hello' },
  result: null,
  attempts: 0,
  error: null,
  created_at: '2026-12-30T00:00:00.000Z',
  updated_at: '2026-12-30T00:00:00.000Z',
};

describe('JobsService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('inserts a durable DB row and enqueues with the same UUID as jobId', async () => {
    const updateEq = vi.fn().mockResolvedValue({ error: null });
    const update = vi.fn().mockReturnValue({ eq: updateEq });
    const insertSingle = vi
      .fn()
      .mockResolvedValue({ data: sampleRow, error: null });
    const insertSelect = vi.fn().mockReturnValue({ single: insertSingle });
    const insert = vi.fn().mockReturnValue({ select: insertSelect });

    const supabase = {
      admin: { from: vi.fn().mockReturnValue({ insert, update }) },
    } as unknown as SupabaseService;

    mockAdd.mockResolvedValue({ id: sampleRow.id });

    const service = new JobsService(supabase, {} as Redis);
    const result = await service.enqueuePing(sampleRow.user_id, 'hello');

    expect(result.id).toBe(sampleRow.id);
    expect(result.bull_job_id).toBe(sampleRow.id);
    expect(mockAdd).toHaveBeenCalledWith(
      'ping',
      {
        jobRecordId: sampleRow.id,
        userId: sampleRow.user_id,
        message: 'hello',
      },
      { jobId: sampleRow.id },
    );
    expect(update).toHaveBeenCalledWith({ bull_job_id: sampleRow.id });
  });

  it('marks the DB row failed when Redis enqueue throws', async () => {
    const updateEq = vi.fn().mockResolvedValue({ error: null });
    const update = vi.fn().mockReturnValue({ eq: updateEq });
    const insertSingle = vi
      .fn()
      .mockResolvedValue({ data: sampleRow, error: null });
    const insertSelect = vi.fn().mockReturnValue({ single: insertSingle });
    const insert = vi.fn().mockReturnValue({ select: insertSelect });

    const supabase = {
      admin: { from: vi.fn().mockReturnValue({ insert, update }) },
    } as unknown as SupabaseService;

    mockAdd.mockRejectedValue(new Error('Redis connection refused'));

    const service = new JobsService(supabase, {} as Redis);
    await expect(
      service.enqueuePing(sampleRow.user_id, 'hello'),
    ).rejects.toThrow(ServiceUnavailableException);

    expect(update).toHaveBeenCalledWith({
      status: 'failed',
      error: 'Enqueue failed: Redis connection refused',
    });
  });

  it('throws NotFoundException when a job is missing or owned by another user', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const eqUser = vi.fn().mockReturnValue({ maybeSingle });
    const eqId = vi.fn().mockReturnValue({ eq: eqUser });
    const select = vi.fn().mockReturnValue({ eq: eqId });

    const supabase = {
      admin: { from: vi.fn().mockReturnValue({ select }) },
    } as unknown as SupabaseService;

    const service = new JobsService(supabase, {} as Redis);
    await expect(
      service.getJobForUser(sampleRow.id, 'other-user-id'),
    ).rejects.toThrow(NotFoundException);
    expect(eqUser).toHaveBeenCalledWith('user_id', 'other-user-id');
  });
});
