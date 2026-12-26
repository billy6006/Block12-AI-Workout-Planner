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
  captureWorkspaceRevision,
  CloudRestoreBlockedError,
  clearPendingPreview,
  clearWorkspace,
  deleteArchivedPlan,
  fingerprintCloudSnapshot,
  getInFlightGeneration,
  getPendingPreview,
  getProfile,
  listOutbox,
  listPlans,
  requestPersistentStorage,
  restoreCloudWorkspace,
  revisionsEqual,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveDisplayUnits,
  saveIntakeDraft,
  saveLastSelectedSession,
  saveProgramStartDate,
  setPendingPreview,
  type PendingPreviewRecord,
  type ProfileRecord,
  type StoredPlanRecord,
  type WorkspaceRevisionSnapshot,
  type WorkspaceScope,
} from '../services/localWorkspace.ts';
import { replayInFlightIfPresent } from '../services/proGenerationService.ts';
import {
  bindOnlineAuthRefresh,
  getSupabaseClient,
  isSupabaseConfigured,
} from '../services/supabaseClient.ts';
import {
  CloudSnapshotError,
  enqueuePlanActivationSync,
  enqueuePlanDeleteSync,
  enqueueProfileSync,
  fetchCloudWorkspaceSnapshot,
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

export type RestoreFromCloudResult =
  | { status: 'restored' }
  | {
      status: 'needs_confirmation';
      reason: 'empty_cloud_snapshot' | 'pending_local_changes';
      message: string;
      confirmationToken: string;
    }
  | {
      status: 'blocked';
      reason:
        | 'concurrent_local_edit'
        | 'not_signed_in'
        | 'confirmation_invalid'
        | 'in_progress';
      message: string;
    }
  | { status: 'failed'; message: string };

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
  mergeState: { cloudWeekNumber: number; source: 'cloud' | 'local_account' } | null;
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
  cancelMerge: () => void;
  hydrateUserPreview: () => Promise<void>;
  syncNow: () => Promise<FlushOutcome | null>;
  restoreFromCloud: (options?: {
    confirmationToken?: string;
  }) => Promise<RestoreFromCloudResult>;
  cancelPendingRestore: () => void;
  handleSignOut: (options?: {
    force?: boolean;
    syncFirst?: boolean;
  }) => Promise<{ signedOut: boolean; pendingCount?: number }>;
  onSignedOutReset: (expectedUserId?: string) => Promise<void>;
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
  const [mergeState, setMergeState] = useState<{
    cloudWeekNumber: number;
    source: 'cloud' | 'local_account';
  } | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);

  const [profile, setProfile] = useState<ProfileRecord | null>(null);
  const [plans, setPlans] = useState<StoredPlanRecord[]>([]);
  const [pendingPreview, setPendingPreviewState] =
    useState<PendingPreviewRecord | null>(null);

  const userIdRef = useRef<string | null>(null);
  const tierStatusRef = useRef<TierStatus>('free');
  const pendingRestoreConfirmRef = useRef<{
    token: string;
    userId: string;
    localRevision: WorkspaceRevisionSnapshot;
    cloudFingerprint: string;
    reason: 'empty_cloud_snapshot' | 'pending_local_changes';
  } | null>(null);
  const restoreInFlightRef = useRef(false);
  const restoreEpochRef = useRef(0);
  const authEpochRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const activeScopeRef = useRef<WorkspaceScope>('guest');
  userIdRef.current = userId;
  tierStatusRef.current = tierStatus;
  activeScopeRef.current = activeScope;

  const navigate = useCallback((path: string) => {
    const normalized = normalizeRoutePath(path);
    if (typeof window !== 'undefined' && window.location.pathname !== normalized) {
      window.history.pushState({}, '', normalized);
    }
    setCurrentPath(normalized);
  }, []);

  const beginAccountTransition = useCallback(
    (nextUser: { id: string; email?: string | null } | null) => {
      authEpochRef.current += 1;
      restoreEpochRef.current += 1;
      pendingRestoreConfirmRef.current = null;
      const nextUid = nextUser?.id ?? null;
      const nextScope: WorkspaceScope = nextUid ? `users/${nextUid}` : 'guest';
      userIdRef.current = nextUid;
      activeScopeRef.current = nextScope;
      tierStatusRef.current = 'free';
      setUserId(nextUid);
      setUserEmail(nextUser?.email ?? null);
      setQuotaStatus(null);
      setMergeState(null);
      setTierStatus('free');
      setActiveScope(nextScope);
      setSyncBadgeState('local_only');
      setProfile(null);
      setPlans([]);
      setPendingPreviewState(null);
      return authEpochRef.current;
    },
    []
  );

  const hydrateWorkspace = useCallback(
    async (scope: WorkspaceScope, expectedEpoch?: number) => {
      const epoch = expectedEpoch ?? authEpochRef.current;
      const [loadedProfile, loadedPlans, loadedPreview, loadedInFlight] =
        await Promise.all([
          getProfile(scope),
          listPlans(scope),
          getPendingPreview(scope),
          getInFlightGeneration(scope),
        ]);

      if (authEpochRef.current !== epoch) {
        return {
          loadedProfile: null,
          loadedPlans: [],
          loadedPreview: null,
          loadedInFlight: null,
        };
      }

      setProfile(loadedProfile ?? null);
      setPlans(loadedPlans);
      setPendingPreviewState(loadedPreview ?? null);

      return {
        loadedProfile: loadedProfile ?? null,
        loadedPlans,
        loadedPreview: loadedPreview ?? null,
        loadedInFlight: loadedInFlight ?? null,
      };
    },
    []
  );

  const syncNow = useCallback(async (): Promise<FlushOutcome | null> => {
    const uid = userIdRef.current;
    const epoch = authEpochRef.current;
    if (!uid || tierStatusRef.current !== 'pro_active') return null;
    const isStale = () => authEpochRef.current !== epoch || userIdRef.current !== uid;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const pending = (await listOutbox(`users/${uid}`)).filter(
        (e) => e.status === 'pending'
      );
      if (isStale()) return null;
      setSyncBadgeState(pending.length > 0 ? 'pending_sync' : 'backed_up');
      return { state: pending.length > 0 ? 'pending_sync' : 'backed_up' };
    }

    const outcome = await flushOutbox(uid);
    if (isStale()) return null;
    if (outcome.state === 'restored_from_cloud') {
      await hydrateWorkspace(`users/${uid}`, epoch);
      if (!isStale()) setSyncBadgeState('backed_up');
    } else if (outcome.state === 'backed_up') {
      setSyncBadgeState('backed_up');
      await hydrateWorkspace(`users/${uid}`, epoch);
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
      const seq = ++refreshSeqRef.current;
      const { data } = await client.auth.getSession();
      if (refreshSeqRef.current !== seq) return null;
      const user = data.session?.user;
      if (!user) {
        if (userIdRef.current !== null) {
          beginAccountTransition(null);
        }
        const epoch = authEpochRef.current;
        await hydrateWorkspace('guest', epoch);
        return null;
      }

      if (userIdRef.current !== user.id) {
        beginAccountTransition(user);
      } else {
        setUserEmail(user.email ?? null);
      }

      const epoch = authEpochRef.current;
      const isStale = () =>
        authEpochRef.current !== epoch ||
        userIdRef.current !== user.id ||
        refreshSeqRef.current !== seq;

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const userScope: WorkspaceScope = `users/${user.id}`;
        const [uProfile, uPlans] = await Promise.all([
          getProfile(userScope),
          listPlans(userScope),
        ]);
        if (isStale()) return null;
        if (uProfile || uPlans.length > 0) {
          setTierStatus('pro_active');
          tierStatusRef.current = 'pro_active';
          setActiveScope(userScope);
          activeScopeRef.current = userScope;
          await hydrateWorkspace(userScope, epoch);
          if (isStale()) return null;
          const pending = (await listOutbox(userScope)).filter(
            (e) => e.status === 'pending'
          );
          if (isStale()) return null;
          setSyncBadgeState(pending.length > 0 ? 'pending_sync' : 'backed_up');
        }
        return null;
      }

      const resolution = await resolvePostSignInWorkspace(user.id, options);
      if (isStale()) return null;
      setQuotaStatus(resolution.quota);

      if (resolution.kind === 'needs_merge') {
        setTierStatus('pro_active');
        setMergeState({
          cloudWeekNumber: resolution.cloudWeekNumber,
          source: resolution.source,
        });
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
        tierStatusRef.current = 'pro_active';
        setActiveScope(userScope);
        activeScopeRef.current = userScope;
        await hydrateWorkspace(userScope, epoch);
        if (isStale()) return null;
        const pending = (await listOutbox(userScope)).filter(
          (e) => e.status === 'pending'
        );
        if (isStale()) return null;
        if (pending.length > 0) {
          setSyncBadgeState('pending_sync');
          void flushOutbox(user.id).then((res) => {
            if (authEpochRef.current !== epoch || userIdRef.current !== user.id) return;
            if (res.state === 'backed_up' || res.state === 'restored_from_cloud') {
              setSyncBadgeState('backed_up');
              void hydrateWorkspace(userScope, epoch);
            }
          });
        } else {
          setSyncBadgeState('backed_up');
        }
        if (landedOnAuth) {
          const updatedPlans = await listPlans(userScope);
          if (isStale()) return null;
          navigate(updatedPlans.some((p) => p.status === 'active') ? '/plan' : '/intake');
        }
      } else if (resolution.kind === 'expired_pro') {
        setTierStatus('pro_canceled');
        tierStatusRef.current = 'pro_canceled';
        setActiveScope('guest');
        activeScopeRef.current = 'guest';
        setSyncBadgeState('paused_pro_lapsed');
        await hydrateWorkspace('guest', epoch);
        if (isStale()) return null;
        if (landedOnAuth) {
          navigate('/plan');
        }
      } else {
        setTierStatus('pro_unpaid');
        tierStatusRef.current = 'pro_unpaid';
        setActiveScope('guest');
        activeScopeRef.current = 'guest';
        setSyncBadgeState('local_only');
        await hydrateWorkspace('guest', epoch);
        if (isStale()) return null;
        if (landedOnAuth) {
          const guestProfile = await getProfile('guest');
          if (isStale()) return null;
          navigate(guestProfile?.intake ? '/pro' : '/intake');
        }
      }

      return resolution;
    },
    [beginAccountTransition, hydrateWorkspace, navigate]
  );

  const resolveMerge = useCallback(
    async (choice: 'keep_cloud' | 'keep_local') => {
      const uid = userIdRef.current;
      const epoch = authEpochRef.current;
      if (!uid || !mergeState) return;
      await applyMergeChoice(uid, choice, undefined, mergeState.source);
      if (authEpochRef.current !== epoch || userIdRef.current !== uid) return;
      setMergeState(null);
      const userScope: WorkspaceScope = `users/${uid}`;
      setActiveScope(userScope);
      activeScopeRef.current = userScope;
      setTierStatus('pro_active');
      tierStatusRef.current = 'pro_active';
      const pending = (await listOutbox(userScope)).filter(
        (e) => e.status === 'pending'
      );
      if (authEpochRef.current !== epoch || userIdRef.current !== uid) return;
      setSyncBadgeState(pending.length > 0 ? 'pending_sync' : 'backed_up');
      await hydrateWorkspace(userScope, epoch);
      if (authEpochRef.current !== epoch || userIdRef.current !== uid) return;
      navigate('/plan');
    },
    [hydrateWorkspace, mergeState, navigate]
  );

  const cancelMerge = useCallback(() => {
    setMergeState(null);
    navigate('/');
  }, [navigate]);

  const hydrateUserPreview = useCallback(async () => {
    await hydrateWorkspace(activeScope);
  }, [activeScope, hydrateWorkspace]);

  const cancelPendingRestore = useCallback(() => {
    restoreEpochRef.current += 1;
    pendingRestoreConfirmRef.current = null;
  }, []);

  const restoreFromCloud = useCallback(
    async (options?: {
      confirmationToken?: string;
    }): Promise<RestoreFromCloudResult> => {
      const uid = userIdRef.current;
      if (!uid) {
        return {
          status: 'blocked',
          reason: 'not_signed_in',
          message: 'Please sign in before restoring from your cloud backup.',
        };
      }
      if (restoreInFlightRef.current) {
        return {
          status: 'blocked',
          reason: 'in_progress',
          message: 'A cloud restore is already in progress. Please wait.',
        };
      }

      restoreInFlightRef.current = true;
      const epoch = restoreEpochRef.current;
      const userScope: WorkspaceScope = `users/${uid}`;

      const isStale = () =>
        restoreEpochRef.current !== epoch || userIdRef.current !== uid;

      try {
        if (options?.confirmationToken !== undefined) {
          const pending = pendingRestoreConfirmRef.current;
          // Single-use: consume immediately before any async work.
          pendingRestoreConfirmRef.current = null;
          if (!pending || pending.token !== options.confirmationToken || pending.userId !== uid) {
            return {
              status: 'blocked',
              reason: 'confirmation_invalid',
              message:
                'That confirmation is no longer valid. Please check your cloud backup again.',
            };
          }

          const currentLocalRevision = await captureWorkspaceRevision(userScope);
          if (isStale()) {
            return {
              status: 'blocked',
              reason: 'confirmation_invalid',
              message: 'Restore was canceled because your account changed.',
            };
          }
          if (!revisionsEqual(currentLocalRevision, pending.localRevision)) {
            return {
              status: 'blocked',
              reason: 'concurrent_local_edit',
              message:
                'Your local data changed after the prompt opened. Review the latest state before restoring.',
            };
          }

          const freshSnapshot = await fetchCloudWorkspaceSnapshot(uid);
          if (isStale()) {
            return {
              status: 'blocked',
              reason: 'confirmation_invalid',
              message: 'Restore was canceled because your account changed.',
            };
          }
          const freshCloudFingerprint = fingerprintCloudSnapshot(
            freshSnapshot.profile,
            freshSnapshot.plans
          );
          if (freshCloudFingerprint !== pending.cloudFingerprint) {
            return {
              status: 'blocked',
              reason: 'confirmation_invalid',
              message:
                'Your cloud backup changed since you reviewed it. Please restore again to review the new backup.',
            };
          }

          await restoreCloudWorkspace(uid, freshSnapshot.profile, freshSnapshot.plans, {
            expectedRevision: pending.localRevision,
            confirmDestructiveOverwrite: true,
          });
          await hydrateWorkspace(userScope);
          setSyncBadgeState('backed_up');
          return { status: 'restored' };
        }

        pendingRestoreConfirmRef.current = null;
        const localRevision = await captureWorkspaceRevision(userScope);
        const snapshot = await fetchCloudWorkspaceSnapshot(uid);
        if (isStale()) {
          return {
            status: 'blocked',
            reason: 'confirmation_invalid',
            message: 'Restore was canceled because your account changed.',
          };
        }

        try {
          await restoreCloudWorkspace(uid, snapshot.profile, snapshot.plans, {
            expectedRevision: localRevision,
          });
          await hydrateWorkspace(userScope);
          setSyncBadgeState('backed_up');
          return { status: 'restored' };
        } catch (err) {
          if (err instanceof CloudRestoreBlockedError) {
            if (err.reason === 'concurrent_local_edit') {
              return {
                status: 'blocked',
                reason: err.reason,
                message: err.message,
              };
            }
            const token = crypto.randomUUID();
            pendingRestoreConfirmRef.current = {
              token,
              userId: uid,
              localRevision,
              cloudFingerprint: fingerprintCloudSnapshot(snapshot.profile, snapshot.plans),
              reason: err.reason,
            };
            return {
              status: 'needs_confirmation',
              reason: err.reason,
              message: err.message,
              confirmationToken: token,
            };
          }
          throw err;
        }
      } catch (err) {
        if (err instanceof CloudSnapshotError) {
          if (err.kind === 'auth') {
            setSyncBadgeState('paused_needs_reauth');
            return {
              status: 'failed',
              message: 'Please sign in again to check your cloud backup. Your local data was kept.',
            };
          }
          if (err.kind === 'permission') {
            setSyncBadgeState('paused_pro_lapsed');
            return {
              status: 'failed',
              message:
                'An active Pro subscription is required to access your cloud backup. Your local data was kept.',
            };
          }
          if (err.kind === 'offline' || err.kind === 'network') {
            return {
              status: 'failed',
              message:
                'Unable to reach your cloud backup right now. Your local data was kept.',
            };
          }
          return {
            status: 'failed',
            message: 'Your cloud backup could not be verified. Your local data was kept.',
          };
        }
        if (err instanceof CloudRestoreBlockedError) {
          return {
            status: 'blocked',
            reason:
              err.reason === 'concurrent_local_edit'
                ? 'concurrent_local_edit'
                : 'confirmation_invalid',
            message: err.message,
          };
        }
        return {
          status: 'failed',
          message: 'Unable to restore from your cloud backup. Your local data was kept.',
        };
      } finally {
        restoreInFlightRef.current = false;
      }
    },
    [hydrateWorkspace]
  );

  const onSignedOutReset = useCallback(
    async (expectedUserId?: string) => {
      if (expectedUserId) {
        if (userIdRef.current !== expectedUserId) {
          return;
        }
        const client = getSupabaseClient();
        if (client) {
          const { data } = await client.auth.getSession();
          const sessionUser = data.session?.user;
          if (sessionUser && sessionUser.id !== expectedUserId) {
            beginAccountTransition(sessionUser);
            void refreshProStatus().catch(() => undefined);
            return;
          }
        }
        if (userIdRef.current !== expectedUserId) {
          return;
        }
      }
      const epoch = beginAccountTransition(null);
      await hydrateWorkspace('guest', epoch);
      if (authEpochRef.current === epoch) {
        navigate('/');
      }
    },
    [beginAccountTransition, hydrateWorkspace, navigate, refreshProStatus]
  );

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
    const authSub =
      client && typeof client.auth.onAuthStateChange === 'function'
        ? client.auth.onAuthStateChange((event, session) => {
            if (!active) return;
            const nextUser = session?.user;
            if (
              (event === 'SIGNED_IN' ||
                event === 'TOKEN_REFRESHED' ||
                event === 'USER_UPDATED') &&
              nextUser?.id &&
              nextUser.id !== userIdRef.current
            ) {
              beginAccountTransition(nextUser);
              void refreshProStatus().catch(() => undefined);
            }
          })
        : null;

    const init = async () => {
      let bootScope: WorkspaceScope = 'guest';
      let signedInUserId: string | null = null;
      let signedInEmail: string | null = null;
      const bootEpoch = authEpochRef.current;

      if (client) {
        const { data } = await client.auth.getSession();
        if (!active || authEpochRef.current !== bootEpoch) return;
        if (data.session?.user) {
          signedInUserId = data.session.user.id;
          signedInEmail = data.session.user.email ?? null;
          const userScope: WorkspaceScope = `users/${signedInUserId}`;
          const [uProfile, uPlans] = await Promise.all([
            getProfile(userScope),
            listPlans(userScope),
          ]);
          if (!active || authEpochRef.current !== bootEpoch) return;
          if (uProfile || uPlans.length > 0) {
            bootScope = userScope;
            setTierStatus('pro_active');
            tierStatusRef.current = 'pro_active';
            const pending = (await listOutbox(userScope)).filter(
              (e) => e.status === 'pending'
            );
            if (!active || authEpochRef.current !== bootEpoch) return;
            setSyncBadgeState(pending.length > 0 ? 'pending_sync' : 'backed_up');
          }
          userIdRef.current = signedInUserId;
          activeScopeRef.current = bootScope;
          setUserId(signedInUserId);
          setUserEmail(signedInEmail);
          setActiveScope(bootScope);
        }
      }

      const { loadedProfile, loadedPlans, loadedPreview, loadedInFlight } =
        await hydrateWorkspace(bootScope, bootEpoch);
      if (!active || authEpochRef.current !== bootEpoch) return;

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
          if (
            res?.ok &&
            active &&
            authEpochRef.current === bootEpoch &&
            userIdRef.current === signedInUserId
          ) {
            void hydrateWorkspace(`users/${signedInUserId}`, bootEpoch).then(() => {
              if (
                active &&
                authEpochRef.current === bootEpoch &&
                userIdRef.current === signedInUserId
              ) {
                navigate('/preview');
              }
            });
          }
        });
        void refreshProStatus().catch(() => undefined);
      }
    };

    void init();

    const handleReconnect = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        void syncNow();
        const uid = userIdRef.current;
        const epoch = authEpochRef.current;
        if (uid) {
          void replayInFlightIfPresent(uid).then((res) => {
            if (res?.ok && active && authEpochRef.current === epoch && userIdRef.current === uid) {
              void hydrateWorkspace(`users/${uid}`, epoch).then(() => {
                if (active && authEpochRef.current === epoch && userIdRef.current === uid) {
                  navigate('/preview');
                }
              });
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
      authSub?.data.subscription.unsubscribe();
      unbindRefresh();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleReconnect);
        document.removeEventListener('visibilitychange', handleReconnect);
      }
    };
  }, [beginAccountTransition, hydrateWorkspace, navigate, refreshProStatus, syncNow]);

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
      const epoch = authEpochRef.current;
      const updated = await saveIntakeDraft(activeScope, draft);
      if (authEpochRef.current === epoch) setProfile(updated);
    },
    [activeScope]
  );

  const completeIntake = useCallback(
    async (intake: Intake) => {
      const epoch = authEpochRef.current;
      const updated = await saveConfirmedIntake(activeScope, intake);
      if (authEpochRef.current !== epoch) return;
      setProfile(updated);
      await maybeFlushProfile(updated);
      if (authEpochRef.current === epoch) {
        navigate(tierStatusRef.current === 'pro_active' ? '/pro' : '/generate');
      }
    },
    [activeScope, maybeFlushProfile, navigate]
  );

  const updateDisplayUnits = useCallback(
    async (displayUnits: DisplayUnits) => {
      const epoch = authEpochRef.current;
      await saveDisplayUnits(activeScope, displayUnits);
      const { loadedProfile } = await hydrateWorkspace(activeScope, epoch);
      if (authEpochRef.current === epoch && loadedProfile) {
        await maybeFlushProfile(loadedProfile);
      }
    },
    [activeScope, hydrateWorkspace, maybeFlushProfile]
  );

  const updateProgramStartDate = useCallback(
    async (dateStr: string) => {
      const epoch = authEpochRef.current;
      const updated = await saveProgramStartDate(activeScope, dateStr);
      if (authEpochRef.current !== epoch) return;
      setProfile(updated);
      await maybeFlushProfile(updated);
    },
    [activeScope, maybeFlushProfile]
  );

  const updateLastSelectedSession = useCallback(
    async (planId: string, weekNumber: number, dayNumber: number) => {
      const epoch = authEpochRef.current;
      const updated = await saveLastSelectedSession(
        activeScope,
        planId,
        weekNumber,
        dayNumber
      );
      if (authEpochRef.current === epoch) setProfile(updated);
    },
    [activeScope]
  );

  const stagePreviewBlueprint = useCallback(
    async (blueprint: Blueprint, intake: Intake, origin: PlanOrigin) => {
      const epoch = authEpochRef.current;
      const record: PendingPreviewRecord = {
        scope: activeScope,
        blueprint,
        intake,
        origin,
        createdAt: new Date().toISOString(),
      };
      await setPendingPreview(record);
      if (authEpochRef.current !== epoch) return;
      setPendingPreviewState(record);
      navigate('/preview');
    },
    [activeScope, navigate]
  );

  const discardPreview = useCallback(async () => {
    const epoch = authEpochRef.current;
    await clearPendingPreview(activeScope);
    if (authEpochRef.current !== epoch) return;
    setPendingPreviewState(null);
    navigate(tierStatusRef.current === 'pro_active' ? '/pro' : '/generate');
  }, [activeScope, navigate]);

  const activatePendingPreview = useCallback(async () => {
    if (!pendingPreview) return null;
    const epoch = authEpochRef.current;
    const stamped = stampBlueprintToPlanDocument(
      pendingPreview.blueprint,
      pendingPreview.intake,
      pendingPreview.origin
    );
    const { plan, prunedPlanIds } = await saveAndActivatePlan(activeScope, stamped);
    await clearPendingPreview(activeScope);
    void requestPersistentStorage();
    const { loadedProfile } = await hydrateWorkspace(activeScope, epoch);
    if (authEpochRef.current !== epoch) return plan;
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
      if (authEpochRef.current !== epoch) return plan;
      setSyncBadgeState('pending_sync');
      void syncNow();
    }
    navigate('/plan');
    return plan;
  }, [activeScope, hydrateWorkspace, navigate, pendingPreview, syncNow]);

  const removeArchivedPlan = useCallback(
    async (planId: string) => {
      const epoch = authEpochRef.current;
      const removed = await deleteArchivedPlan(activeScope, planId);
      await hydrateWorkspace(activeScope, epoch);
      if (authEpochRef.current !== epoch) return;
      if (
        removed &&
        tierStatusRef.current === 'pro_active' &&
        userIdRef.current
      ) {
        await enqueuePlanDeleteSync(userIdRef.current, planId);
        if (authEpochRef.current !== epoch) return;
        setSyncBadgeState('pending_sync');
        void syncNow();
      }
    },
    [activeScope, hydrateWorkspace, syncNow]
  );

  const resetLocalWorkspace = useCallback(async () => {
    const epoch = authEpochRef.current;
    await clearWorkspace(activeScope);
    if (authEpochRef.current !== epoch) return;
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
        cancelMerge,
        hydrateUserPreview,
        syncNow,
        restoreFromCloud,
        cancelPendingRestore,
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
