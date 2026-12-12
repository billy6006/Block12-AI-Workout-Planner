import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { Blueprint, DisplayUnits, Intake } from '@block12/plan-schema';
import {
  stampBlueprintToPlanDocument,
  type PlanOrigin,
} from '../plans/planDocument.ts';
import {
  applyMergeChoice,
  resolvePostSignInWorkspace,
  signOutWithGuard,
  type PostSignInResolution,
  type ProQuotaStatus,
} from '../services/authService.ts';
import {
  clearPendingPreview,
  clearWorkspace,
  deleteArchivedPlan,
  getInFlightGeneration,
  getPendingPreview,
  getProfile,
  listOutbox,
  listPlans,
  requestPersistentStorage,
  restoreCloudWorkspace,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveDisplayUnits,
  saveIntakeDraft,
  saveLastSelectedSession,
  saveProgramStartDate,
  setPendingPreview,
  type CloudPlanRow,
  type CloudProfileRow,
  type PendingPreviewRecord,
  type ProfileRecord,
  type StoredPlanRecord,
  type WorkspaceScope,
} from '../services/localWorkspace.ts';
import { replayInFlightIfPresent } from '../services/proGenerationService.ts';
import {
  bindOnlineAuthRefresh,
  getSupabaseClient,
  isSupabaseConfigured,
} from '../services/supabaseClient.ts';
import {
  enqueuePlanActivationSync,
  enqueuePlanDeleteSync,
  enqueueProfileSync,
  flushOutbox,
  type FlushOutcome,
} from '../services/syncOutbox.ts';

export type TierStatus = 'free' | 'pro_unpaid' | 'pro_active' | 'pro_canceled';
export type SyncBadgeState =
  | 'local_only'
  | 'backed_up'
  | 'pending_sync'
  | 'paused_pro_lapsed'
  | 'paused_needs_reauth';

export interface AppStoreContextValue {
  ready: boolean;
  currentPath: string;
  navigate: (path: string) => void;
  activeScope: WorkspaceScope;
  tierStatus: TierStatus;
  syncBadgeState: SyncBadgeState;
  userId: string | null;
  userEmail: string | null;
  quotaStatus: ProQuotaStatus | null;
  mergeState: { cloudWeekNumber: number } | null;
  lastRequestId: string | null;
  setLastRequestId: (id: string | null) => void;
  profile: ProfileRecord | null;
  plans: StoredPlanRecord[];
  activePlan: StoredPlanRecord | null;
  archivedPlans: StoredPlanRecord[];
  pendingPreview: PendingPreviewRecord | null;
  saveDraftStep: (draft: Partial<Intake>) => Promise<void>;
  completeIntake: (intake: Intake) => Promise<void>;
  updateDisplayUnits: (displayUnits: DisplayUnits) => Promise<void>;
  updateProgramStartDate: (dateStr: string) => Promise<void>;
  updateLastSelectedSession: (
    planId: string,
    weekNumber: number,
    dayNumber: number
  ) => Promise<void>;
  stagePreviewBlueprint: (
    blueprint: Blueprint,
    intake: Intake,
    origin: PlanOrigin
  ) => Promise<void>;
  discardPreview: () => Promise<void>;
  activatePendingPreview: () => Promise<StoredPlanRecord | null>;
  removeArchivedPlan: (planId: string) => Promise<void>;
  resetLocalWorkspace: () => Promise<void>;
  refreshProStatus: (options?: {
    reconcile?: boolean;
  }) => Promise<PostSignInResolution | null>;
  resolveMerge: (choice: 'keep_cloud' | 'keep_local') => Promise<void>;
  hydrateUserPreview: () => Promise<void>;
  syncNow: () => Promise<FlushOutcome | null>;
  restoreFromCloud: () => Promise<void>;
  handleSignOut: (options?: {
    force?: boolean;
    syncFirst?: boolean;
  }) => Promise<{ signedOut: boolean; pendingCount?: number }>;
  onSignedOutReset: () => Promise<void>;
}

const AppStoreContext = createContext<AppStoreContextValue | null>(null);

function normalizeRoutePath(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  const cleaned = pathname.replace(/\/+$/, '');
  return cleaned || '/';
}

export const AppStoreProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [ready, setReady] = useState(false);
  const [currentPath, setCurrentPath] = useState<string>(() =>
    typeof window !== 'undefined' ? normalizeRoutePath(window.location.pathname) : '/'
  );
  const [activeScope, setActiveScope] = useState<WorkspaceScope>('guest');
  const [tierStatus, setTierStatus] = useState<TierStatus>('free');
  const [syncBadgeState, setSyncBadgeState] = useState<SyncBadgeState>('local_only');
  const [userId, setUserId] = useState<string | null>(null);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [quotaStatus, setQuotaStatus] = useState<ProQuotaStatus | null>(null);
  const [mergeState, setMergeState] = useState<{ cloudWeekNumber: number } | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);

  const [profile, setProfile] = useState<ProfileRecord | null>(null);
  const [plans, setPlans] = useState<StoredPlanRecord[]>([]);
  const [pendingPreview, setPendingPreviewState] =
    useState<PendingPreviewRecord | null>(null);

  const userIdRef = useRef<string | null>(null);
  const tierStatusRef = useRef<TierStatus>('free');
  userIdRef.current = userId;
  tierStatusRef.current = tierStatus;

  const navigate = useCallback((path: string) => {
    const normalized = normalizeRoutePath(path);
    if (typeof window !== 'undefined' && window.location.pathname !== normalized) {
      window.history.pushState({}, '', normalized);
    }
    setCurrentPath(normalized);
  }, []);

  const hydrateWorkspace = useCallback(async (scope: WorkspaceScope) => {
    const [loadedProfile, loadedPlans, loadedPreview, loadedInFlight] =
      await Promise.all([
        getProfile(scope),
        listPlans(scope),
        getPendingPreview(scope),
        getInFlightGeneration(scope),
      ]);

    setProfile(loadedProfile ?? null);
    setPlans(loadedPlans);
    setPendingPreviewState(loadedPreview ?? null);

    return {
      loadedProfile: loadedProfile ?? null,
      loadedPlans,
      loadedPreview: loadedPreview ?? null,
      loadedInFlight: loadedInFlight ?? null,
    };
  }, []);

  const syncNow = useCallback(async (): Promise<FlushOutcome | null> => {
    const uid = userIdRef.current;
    if (!uid || tierStatusRef.current !== 'pro_active') return null;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const pending = (await listOutbox(`users/${uid}`)).filter(
        (e) => e.status === 'pending'
      );
      setSyncBadgeState(pending.length > 0 ? 'pending_sync' : 'backed_up');
      return { state: pending.length > 0 ? 'pending_sync' : 'backed_up' };
    }

    const outcome = await flushOutbox(uid);
    if (outcome.state === 'restored_from_cloud') {
      await hydrateWorkspace(`users/${uid}`);
      setSyncBadgeState('backed_up');
    } else if (outcome.state === 'backed_up') {
      setSyncBadgeState('backed_up');
      await hydrateWorkspace(`users/${uid}`);
    } else if (outcome.state === 'pending_sync') {
      setSyncBadgeState('pending_sync');
    } else if (outcome.state === 'paused_needs_reauth') {
      setSyncBadgeState('paused_needs_reauth');
    } else if (outcome.state === 'paused_pro_lapsed') {
      setSyncBadgeState('paused_pro_lapsed');
      setTierStatus('pro_canceled');
    }
    return outcome;
  }, [hydrateWorkspace]);

  const refreshProStatus = useCallback(
    async (options?: {
      reconcile?: boolean;
    }): Promise<PostSignInResolution | null> => {
      const client = getSupabaseClient();
      if (!client) return null;
      const { data } = await client.auth.getSession();
      const user = data.session?.user;
      if (!user) {
        setUserId(null);
        setUserEmail(null);
        setTierStatus('free');
        setActiveScope('guest');
        setSyncBadgeState('local_only');
        await hydrateWorkspace('guest');
        return null;
      }

      setUserId(user.id);
      setUserEmail(user.email ?? null);

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        return null;
      }

      const resolution = await resolvePostSignInWorkspace(user.id, options);
      setQuotaStatus(resolution.quota);

      if (resolution.kind === 'needs_merge') {
        setTierStatus('pro_active');
        setMergeState({ cloudWeekNumber: resolution.cloudWeekNumber });
        navigate('/auth');
        return resolution;
      }

      setMergeState(null);
      const landedOnAuth =
        typeof window !== 'undefined' &&
        (normalizeRoutePath(window.location.pathname) === '/auth' ||
          normalizeRoutePath(window.location.pathname) === '/');

      if (resolution.kind === 'ready') {
        const userScope: WorkspaceScope = `users/${user.id}`;
        setTierStatus('pro_active');
        setActiveScope(userScope);
        await hydrateWorkspace(userScope);
        const pending = (await listOutbox(userScope)).filter(
          (e) => e.status === 'pending'
        );
        if (pending.length > 0) {
          setSyncBadgeState('pending_sync');
          void flushOutbox(user.id).then((res) => {
            if (res.state === 'backed_up' || res.state === 'restored_from_cloud') {
              setSyncBadgeState('backed_up');
              void hydrateWorkspace(userScope);
            }
          });
        } else {
          setSyncBadgeState('backed_up');
        }
        if (landedOnAuth) {
          const updatedPlans = await listPlans(userScope);
          navigate(updatedPlans.some((p) => p.status === 'active') ? '/plan' : '/intake');
        }
      } else if (resolution.kind === 'expired_pro') {
        setTierStatus('pro_canceled');
        setActiveScope('guest');
        setSyncBadgeState('paused_pro_lapsed');
        await hydrateWorkspace('guest');
        if (landedOnAuth) {
          navigate('/plan');
        }
      } else {
        setTierStatus('pro_unpaid');
        setActiveScope('guest');
        setSyncBadgeState('local_only');
        await hydrateWorkspace('guest');
        if (landedOnAuth) {
          const guestProfile = await getProfile('guest');
          navigate(guestProfile?.intake ? '/pro' : '/intake');
        }
      }

      return resolution;
    },
    [hydrateWorkspace, navigate]
  );

  const resolveMerge = useCallback(
    async (choice: 'keep_cloud' | 'keep_local') => {
      const uid = userIdRef.current;
      if (!uid) return;
      await applyMergeChoice(uid, choice);
      setMergeState(null);
      const userScope: WorkspaceScope = `users/${uid}`;
      setActiveScope(userScope);
      setTierStatus('pro_active');
      setSyncBadgeState('backed_up');
      await hydrateWorkspace(userScope);
      navigate('/plan');
    },
    [hydrateWorkspace, navigate]
  );

  const hydrateUserPreview = useCallback(async () => {
    await hydrateWorkspace(activeScope);
  }, [activeScope, hydrateWorkspace]);

  const restoreFromCloud = useCallback(async () => {
    const uid = userIdRef.current;
    const client = getSupabaseClient();
    if (!uid || !client) return;
    const [{ data: profileData }, { data: plansData }] = await Promise.all([
      client
        .from('user_profiles')
        .select('user_id, active_plan_id, sync_version, profile_data, updated_at')
        .eq('user_id', uid)
        .maybeSingle(),
      client
        .from('plans')
        .select('id, origin, status, sync_version, schema_version, plan_data, created_at, updated_at')
        .eq('user_id', uid),
    ]);
    await restoreCloudWorkspace(
      uid,
      (profileData as CloudProfileRow | null) ?? null,
      (plansData as CloudPlanRow[] | null) ?? []
    );
    await hydrateWorkspace(`users/${uid}`);
    setSyncBadgeState('backed_up');
  }, [hydrateWorkspace]);

  const onSignedOutReset = useCallback(async () => {
    setUserId(null);
    setUserEmail(null);
    setQuotaStatus(null);
    setMergeState(null);
    setTierStatus('free');
    setActiveScope('guest');
    setSyncBadgeState('local_only');
    await hydrateWorkspace('guest');
    navigate('/');
  }, [hydrateWorkspace, navigate]);

  const handleSignOut = useCallback(
    async (options?: { force?: boolean; syncFirst?: boolean }) => {
      const res = await signOutWithGuard(userIdRef.current, options);
      if (res.signedOut) {
        await onSignedOutReset();
      }
      return res;
    },
    [onSignedOutReset]
  );

  useEffect(() => {
    let active = true;
    const client = isSupabaseConfigured() ? getSupabaseClient() : null;
    const unbindRefresh = bindOnlineAuthRefresh(client);

    const init = async () => {
      let bootScope: WorkspaceScope = 'guest';
      let signedInUserId: string | null = null;
      let signedInEmail: string | null = null;

      if (client) {
        const { data } = await client.auth.getSession();
        if (data.session?.user) {
          signedInUserId = data.session.user.id;
          signedInEmail = data.session.user.email ?? null;
          const userScope: WorkspaceScope = `users/${signedInUserId}`;
          const [uProfile, uPlans] = await Promise.all([
            getProfile(userScope),
            listPlans(userScope),
          ]);
          if (uProfile || uPlans.length > 0) {
            bootScope = userScope;
            setTierStatus('pro_active');
            const pending = (await listOutbox(userScope)).filter(
              (e) => e.status === 'pending'
            );
            setSyncBadgeState(pending.length > 0 ? 'pending_sync' : 'backed_up');
          }
          setUserId(signedInUserId);
          setUserEmail(signedInEmail);
          setActiveScope(bootScope);
        }
      }

      const { loadedProfile, loadedPlans, loadedPreview, loadedInFlight } =
        await hydrateWorkspace(bootScope);
      if (!active) return;

      const requestedPath =
        typeof window !== 'undefined' ? normalizeRoutePath(window.location.pathname) : '/';

      if (requestedPath === '/') {
        if (loadedInFlight) {
          navigate(bootScope === 'guest' ? '/generate' : '/pro');
        } else if (loadedPreview) {
          navigate('/preview');
        } else if (loadedPlans.some((p) => p.status === 'active')) {
          navigate('/plan');
        } else if (loadedProfile?.intakeDraft) {
          navigate('/intake');
        }
      }
      setReady(true);

      if (signedInUserId && requestedPath !== '/pro/success') {
        void replayInFlightIfPresent(signedInUserId).then((res) => {
          if (res?.ok && active) {
            void hydrateWorkspace(`users/${signedInUserId}`).then(() => navigate('/preview'));
          }
        });
        void refreshProStatus();
      }
    };

    void init();

    const handleReconnect = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        void syncNow();
        if (userIdRef.current) {
          void replayInFlightIfPresent(userIdRef.current).then((res) => {
            if (res?.ok && active) {
              void hydrateWorkspace(`users/${userIdRef.current}`).then(() =>
                navigate('/preview')
              );
            }
          });
        }
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleReconnect);
      document.addEventListener('visibilitychange', handleReconnect);
    }

    return () => {
      active = false;
      unbindRefresh();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleReconnect);
        document.removeEventListener('visibilitychange', handleReconnect);
      }
    };
  }, [hydrateWorkspace, navigate, refreshProStatus, syncNow]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      setCurrentPath(normalizeRoutePath(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const maybeFlushProfile = useCallback(
    async (updated: ProfileRecord) => {
      if (tierStatusRef.current === 'pro_active' && userIdRef.current) {
        await enqueueProfileSync(userIdRef.current, updated);
        setSyncBadgeState('pending_sync');
        void syncNow();
      }
    },
    [syncNow]
  );

  const saveDraftStep = useCallback(
    async (draft: Partial<Intake>) => {
      const updated = await saveIntakeDraft(activeScope, draft);
      setProfile(updated);
    },
    [activeScope]
  );

  const completeIntake = useCallback(
    async (intake: Intake) => {
      const updated = await saveConfirmedIntake(activeScope, intake);
      setProfile(updated);
      await maybeFlushProfile(updated);
      navigate(tierStatusRef.current === 'pro_active' ? '/pro' : '/generate');
    },
    [activeScope, maybeFlushProfile, navigate]
  );

  const updateDisplayUnits = useCallback(
    async (displayUnits: DisplayUnits) => {
      await saveDisplayUnits(activeScope, displayUnits);
      const { loadedProfile } = await hydrateWorkspace(activeScope);
      if (loadedProfile) {
        await maybeFlushProfile(loadedProfile);
      }
    },
    [activeScope, hydrateWorkspace, maybeFlushProfile]
  );

  const updateProgramStartDate = useCallback(
    async (dateStr: string) => {
      const updated = await saveProgramStartDate(activeScope, dateStr);
      setProfile(updated);
      await maybeFlushProfile(updated);
    },
    [activeScope, maybeFlushProfile]
  );

  const updateLastSelectedSession = useCallback(
    async (planId: string, weekNumber: number, dayNumber: number) => {
      const updated = await saveLastSelectedSession(
        activeScope,
        planId,
        weekNumber,
        dayNumber
      );
      setProfile(updated);
    },
    [activeScope]
  );

  const stagePreviewBlueprint = useCallback(
    async (blueprint: Blueprint, intake: Intake, origin: PlanOrigin) => {
      const record: PendingPreviewRecord = {
        scope: activeScope,
        blueprint,
        intake,
        origin,
        createdAt: new Date().toISOString(),
      };
      await setPendingPreview(record);
      setPendingPreviewState(record);
      navigate('/preview');
    },
    [activeScope, navigate]
  );

  const discardPreview = useCallback(async () => {
    await clearPendingPreview(activeScope);
    setPendingPreviewState(null);
    navigate(tierStatusRef.current === 'pro_active' ? '/pro' : '/generate');
  }, [activeScope, navigate]);

  const activatePendingPreview = useCallback(async () => {
    if (!pendingPreview) return null;
    const stamped = stampBlueprintToPlanDocument(
      pendingPreview.blueprint,
      pendingPreview.intake,
      pendingPreview.origin
    );
    const { plan, prunedPlanIds } = await saveAndActivatePlan(activeScope, stamped);
    await clearPendingPreview(activeScope);
    void requestPersistentStorage();
    const { loadedProfile } = await hydrateWorkspace(activeScope);
    if (
      tierStatusRef.current === 'pro_active' &&
      userIdRef.current &&
      loadedProfile
    ) {
      await enqueuePlanActivationSync(
        userIdRef.current,
        loadedProfile,
        plan,
        prunedPlanIds
      );
      setSyncBadgeState('pending_sync');
      void syncNow();
    }
    navigate('/plan');
    return plan;
  }, [activeScope, hydrateWorkspace, navigate, pendingPreview, syncNow]);

  const removeArchivedPlan = useCallback(
    async (planId: string) => {
      const removed = await deleteArchivedPlan(activeScope, planId);
      await hydrateWorkspace(activeScope);
      if (
        removed &&
        tierStatusRef.current === 'pro_active' &&
        userIdRef.current
      ) {
        await enqueuePlanDeleteSync(userIdRef.current, planId);
        setSyncBadgeState('pending_sync');
        void syncNow();
      }
    },
    [activeScope, hydrateWorkspace, syncNow]
  );

  const resetLocalWorkspace = useCallback(async () => {
    await clearWorkspace(activeScope);
    setProfile(null);
    setPlans([]);
    setPendingPreviewState(null);
    navigate('/');
  }, [activeScope, navigate]);

  const activePlan = plans.find((p) => p.status === 'active') ?? null;
  const archivedPlans = plans.filter((p) => p.status === 'archived');

  return (
    <AppStoreContext.Provider
      value={{
        ready,
        currentPath,
        navigate,
        activeScope,
        tierStatus,
        syncBadgeState,
        userId,
        userEmail,
        quotaStatus,
        mergeState,
        lastRequestId,
        setLastRequestId,
        profile,
        plans,
        activePlan,
        archivedPlans,
        pendingPreview,
        saveDraftStep,
        completeIntake,
        updateDisplayUnits,
        updateProgramStartDate,
        updateLastSelectedSession,
        stagePreviewBlueprint,
        discardPreview,
        activatePendingPreview,
        removeArchivedPlan,
        resetLocalWorkspace,
        refreshProStatus,
        resolveMerge,
        hydrateUserPreview,
        syncNow,
        restoreFromCloud,
        handleSignOut,
        onSignedOutReset,
      }}
    >
      {children}
    </AppStoreContext.Provider>
  );
};

export function useAppStore(): AppStoreContextValue {
  const ctx = useContext(AppStoreContext);
  if (!ctx) {
    throw new Error('useAppStore must be used inside AppStoreProvider');
  }
  return ctx;
}
