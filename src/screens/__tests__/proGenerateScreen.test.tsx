import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Blueprint, Intake } from '@block12/plan-schema';
import {
  clearInFlightGeneration,
  getInFlightGeneration,
  setInFlightGeneration,
} from '../../services/localWorkspace.ts';
import { replayInFlightIfPresent } from '../../services/proGenerationService.ts';
import { ProGenerateScreen } from '../ProGenerateScreen.tsx';

const sampleIntake: Intake = {
  biologicalSex: 'male',
  heightCm: 178,
  weightKg: 80,
  displayUnits: 'imperial',
  primaryGoal: 'muscle_gain',
  experienceLevel: 'intermediate',
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30,
  equipment: ['full_gym'],
};

const blueprint: Blueprint = {
  programName: 'Pro AI Plan',
  phases: [
    {
      startWeek: 1,
      endWeek: 2,
      phaseName: 'Base',
      sessions: [1, 2, 3].map((d) => ({
        dayNumber: d,
        focusLabel: `Day ${d}`,
        exercises: [
          {
            name: 'Back Squat',
            sets: 3,
            repRange: '8-10',
            restSeconds: 120,
            progressionNote: 'Add 5 lbs cleanly.',
          },
          {
            name: 'Bench Press',
            sets: 3,
            repRange: '8-10',
            restSeconds: 120,
            progressionNote: 'Add 5 lbs cleanly.',
          },
        ],
      })),
    },
    {
      startWeek: 3,
      endWeek: 4,
      phaseName: 'Peak',
      sessions: [1, 2, 3].map((d) => ({
        dayNumber: d,
        focusLabel: `Day ${d}`,
        exercises: [
          {
            name: 'Back Squat',
            sets: 4,
            repRange: '5-7',
            restSeconds: 150,
            progressionNote: 'Add 5 lbs cleanly.',
          },
          {
            name: 'Bench Press',
            sets: 4,
            repRange: '5-7',
            restSeconds: 150,
            progressionNote: 'Add 5 lbs cleanly.',
          },
        ],
      })),
    },
  ],
};

const mockStore = {
  userId: 'u-screen-hc01',
  tierStatus: 'pro_active' as const,
  quotaStatus: {
    remaining_plans: 3,
    period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
  },
  profile: {
    intake: sampleIntake,
  },
  activePlan: null,
  refreshProStatus: vi.fn(async () => undefined),
  hydrateUserPreview: vi.fn(async () => undefined),
  setLastRequestId: vi.fn(),
  navigate: vi.fn(),
};

vi.mock('../../state/appStore.tsx', () => ({
  useAppStore: () => mockStore,
}));

const baseDeps = {
  supabaseUrl: 'https://proj.supabase.co',
  anonKey: 'anon-key',
  getAccessToken: async () => 'jwt',
  isOnline: () => true,
  sleep: async () => undefined,
};

describe('ProGenerateScreen HC-01: observe without initiating generation', () => {
  let globalFetchSpy: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    mockStore.profile = { intake: sampleIntake };
    mockStore.refreshProStatus.mockClear();
    mockStore.hydrateUserPreview.mockClear();
    mockStore.setLastRequestId.mockClear();
    mockStore.navigate.mockClear();
    globalFetchSpy = vi.fn<typeof fetch>(async () => {
      throw new Error('Unexpected global fetch (unintended generation initiated on mount)');
    });
    vi.stubGlobal('fetch', globalFetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not initiate generation on mount when recovery runs with no saved request', async () => {
    const uid = 'u-hc01-none';
    mockStore.userId = uid;
    await clearInFlightGeneration(`users/${uid}`);

    const fetchSpy = vi.fn();
    const recovery = replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl: fetchSpy });

    render(<ProGenerateScreen mode="pro" />);
    expect(await recovery).toBeNull();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Generate Plan with AI (1-Tap)' })).toBeEnabled();
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(globalFetchSpy).not.toHaveBeenCalled();
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockStore.setLastRequestId).not.toHaveBeenCalled();
    expect(mockStore.navigate).not.toHaveBeenCalled();
  });

  it('does not initiate generation on mount when recovery finds an expired request', async () => {
    const uid = 'u-hc01-expired';
    mockStore.userId = uid;
    await setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey: 'idem-screen-expired',
      requestId: 'req-screen-expired',
      intake: sampleIntake,
      createdAt: new Date(Date.now() - 1200_000).toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const fetchSpy = vi.fn();
    const recovery = replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl: fetchSpy });

    render(<ProGenerateScreen mode="pro" />);
    expect(await recovery).toBeNull();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Generate Plan with AI (1-Tap)' })).toBeEnabled();
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(globalFetchSpy).not.toHaveBeenCalled();
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockStore.setLastRequestId).not.toHaveBeenCalled();
    expect(mockStore.navigate).not.toHaveBeenCalled();
  });

  it('observes recovery without initiating a second request when profile intake differs', async () => {
    const uid = 'u-hc01-diff';
    mockStore.userId = uid;
    mockStore.profile = { intake: { ...sampleIntake, weightKg: 95 } };
    await setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey: 'idem-screen-diff',
      requestId: 'req-screen-diff',
      intake: { ...sampleIntake, weightKg: 80 },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const sent: Array<{ key: string | null; weightKg: number }> = [];
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          intake: { weightKg: number };
        };
        sent.push({
          key: headers['Idempotency-Key'] ?? null,
          weightKg: body.intake.weightKg,
        });
        await gate;
        return new Response(
          JSON.stringify({ blueprint, request_id: 'req-screen-diff', schema_version: 1 }),
          { status: 200 }
        );
      }
    );

    const recovery = replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl: fetchSpy });
    render(<ProGenerateScreen mode="pro" />);

    expect(
      await screen.findByRole('button', { name: 'Generating your 4-week plan...' })
    ).toBeDisabled();

    releaseFetch();
    expect(await recovery).toEqual({ ok: true, blueprint, requestId: 'req-screen-diff' });

    await waitFor(() => {
      expect(mockStore.navigate).toHaveBeenCalledWith('/preview');
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ key: 'idem-screen-diff', weightKg: 80 }]);
    expect(globalFetchSpy).not.toHaveBeenCalled();
    expect(mockStore.setLastRequestId).toHaveBeenCalledWith('req-screen-diff');
    expect(mockStore.hydrateUserPreview).toHaveBeenCalledTimes(1);
    expect(mockStore.refreshProStatus).toHaveBeenCalledTimes(1);
  });

  it('observes recovery without initiating a second request when profile intake is identical', async () => {
    const uid = 'u-hc01-same';
    mockStore.userId = uid;
    mockStore.profile = { intake: sampleIntake };
    await setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey: 'idem-screen-same',
      requestId: 'req-screen-same',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const sent: Array<{ key: string | null; weightKg: number }> = [];
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          intake: { weightKg: number };
        };
        sent.push({
          key: headers['Idempotency-Key'] ?? null,
          weightKg: body.intake.weightKg,
        });
        await gate;
        return new Response(
          JSON.stringify({ blueprint, request_id: 'req-screen-same', schema_version: 1 }),
          { status: 200 }
        );
      }
    );

    const recovery = replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl: fetchSpy });
    render(<ProGenerateScreen mode="pro" />);

    expect(
      await screen.findByRole('button', { name: 'Generating your 4-week plan...' })
    ).toBeDisabled();

    releaseFetch();
    expect(await recovery).toEqual({ ok: true, blueprint, requestId: 'req-screen-same' });

    await waitFor(() => {
      expect(mockStore.navigate).toHaveBeenCalledWith('/preview');
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ key: 'idem-screen-same', weightKg: 80 }]);
    expect(globalFetchSpy).not.toHaveBeenCalled();
    expect(mockStore.setLastRequestId).toHaveBeenCalledWith('req-screen-same');
    expect(mockStore.hydrateUserPreview).toHaveBeenCalledTimes(1);
    expect(mockStore.refreshProStatus).toHaveBeenCalledTimes(1);
  });

  it('initiates fresh generation only after explicit user button click', async () => {
    const uid = 'u-hc01-click';
    mockStore.userId = uid;
    await clearInFlightGeneration(`users/${uid}`);

    const user = userEvent.setup();
    render(<ProGenerateScreen mode="pro" />);

    const btn = await screen.findByRole('button', { name: 'Generate Plan with AI (1-Tap)' });
    expect(btn).toBeEnabled();
    expect(mockStore.setLastRequestId).not.toHaveBeenCalled();
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    expect(globalFetchSpy).not.toHaveBeenCalled();

    await user.click(btn);

    await waitFor(() => {
      expect(mockStore.setLastRequestId).toHaveBeenCalledTimes(1);
    });
    expect(await getInFlightGeneration(`users/${uid}`)).toBeTruthy();
  });

  it('HC-01 follow-up: restores enabled button when recovery finishes between render and observer effect', async () => {
    const uid = 'u-hc01-race-finish';
    mockStore.userId = uid;
    await clearInFlightGeneration(`users/${uid}`);

    const user = userEvent.setup();
    const fetchSpy = vi.fn();
    // Start recovery synchronously before mount; it completes immediately with no saved record
    const recovery = replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl: fetchSpy });
    const { rerender } = render(<ProGenerateScreen mode="pro" />);
    expect(await recovery).toBeNull();
    rerender(<ProGenerateScreen mode="pro" />);

    const btn = await screen.findByRole('button', { name: 'Generate Plan with AI (1-Tap)' });
    expect(btn).toBeEnabled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(globalFetchSpy).not.toHaveBeenCalled();

    // Only an explicit click initiates generation (0 requests before click, 1 request record after)
    await user.click(btn);
    await waitFor(() => {
      expect(mockStore.setLastRequestId).toHaveBeenCalledTimes(1);
    });
    expect(await getInFlightGeneration(`users/${uid}`)).toBeTruthy();
  });

  it('HC-01 follow-up: restores enabled button on offline recovery and preserves record; re-attaches read-only after unmount', async () => {
    const uidOff = 'u-hc01-offline';
    mockStore.userId = uidOff;
    await setInFlightGeneration({
      scope: `users/${uidOff}`,
      idempotencyKey: 'idem-hc01-off',
      requestId: 'req-hc01-off',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const offFetch = vi.fn();
    const offRecovery = replayInFlightIfPresent(uidOff, {
      ...baseDeps,
      isOnline: () => false,
      fetchImpl: offFetch,
    });
    const firstRender = render(<ProGenerateScreen mode="pro" />);
    expect(await offRecovery).toBeNull();
    expect(
      await screen.findByRole('button', { name: 'Generate Plan with AI (1-Tap)' })
    ).toBeEnabled();
    expect(offFetch).not.toHaveBeenCalled();
    expect((await getInFlightGeneration(`users/${uidOff}`))?.idempotencyKey).toBe('idem-hc01-off');
    firstRender.unmount();

    // Unmount mid-request and remount: re-attaches read-only with original key, zero duplicate requests
    const uidMid = 'u-hc01-unmount';
    mockStore.userId = uidMid;
    await setInFlightGeneration({
      scope: `users/${uidMid}`,
      idempotencyKey: 'idem-hc01-mid',
      requestId: 'req-hc01-mid',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    let releaseMid!: () => void;
    const midGate = new Promise<void>((r) => {
      releaseMid = r;
    });
    const midSentKeys: Array<string | null> = [];
    const midFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      midSentKeys.push(headers['Idempotency-Key'] ?? null);
      await midGate;
      return new Response(
        JSON.stringify({ blueprint, request_id: 'req-hc01-mid', schema_version: 1 }),
        { status: 200 }
      );
    });

    const midRecovery = replayInFlightIfPresent(uidMid, { ...baseDeps, fetchImpl: midFetch });
    const mounted1 = render(<ProGenerateScreen mode="pro" />);
    expect(
      await screen.findByRole('button', { name: 'Generating your 4-week plan...' })
    ).toBeDisabled();
    mounted1.unmount();

    // Remount while request is still in flight
    render(<ProGenerateScreen mode="pro" />);
    expect(
      await screen.findByRole('button', { name: 'Generating your 4-week plan...' })
    ).toBeDisabled();

    releaseMid();
    expect(await midRecovery).toEqual({ ok: true, blueprint, requestId: 'req-hc01-mid' });
    await waitFor(() => {
      expect(mockStore.navigate).toHaveBeenCalledWith('/preview');
    });
    expect(midFetch).toHaveBeenCalledTimes(1);
    expect(midSentKeys).toEqual(['idem-hc01-mid']);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});
