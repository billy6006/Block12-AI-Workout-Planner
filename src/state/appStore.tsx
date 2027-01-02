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
  isEligibleAccountSession,
  resolvePostSignInWorkspace,
  signOutWithGuard,
  type PostSignInResolution,
  type ProQuotaStatus,
} from '../services/authService.ts';
import {
  activatePendingPreviewAtomically,
  captureAccountWorkspaceState,
  captureWorkspaceRevision,
  CloudRestoreBlockedError,
  CloudRestoreValidationError,
  clearPendingActivationRecovery,
  clearPendingPreviewIfMatches,
  clearWorkspace,
  deleteArchivedPlan,
  fingerprintCloudSnapshot,
  getInFlightGeneration,
  getOutboxEnqueueSeq,
  getPendingActivationRecovery,
  getPendingPreview,
  getProfile,
  getUnconfirmedDraftDirty,
  getWorkspaceContentSeq,
  getWorkspaceDataSeq,
  hasMeaningfulLocalData,
  listOutbox,
  listPlans,
  requestPersistentStorage,
  restoreCloudWorkspace,
  revisionsEqual,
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
import {
  clearPersistedOfflineEntitlement,
  loadPersistedOfflineEntitlement,
  type PersistedOfflineEntitlement,
} from '../services/entitlementCache.ts';
import { subscriptionConfig } from '../services/subscriptionAccess.ts';
import { callSubscriptionBilling } from '../services/stripeClient.ts';
import { replayInFlightIfPresent } from '../services/proGenerationService.ts';
import {
  evaluateCandidateAccess,
  type CandidateAccessDecision,
  type CandidateEntitlementSnapshot,
  type CandidateOfferPolicy,
} from '../services/entitlementCandidate.ts';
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

type TierStatus = 'free' | 'pro_unpaid' | 'pro_active' | 'pro_canceled';
export type SyncBadgeState =
  | 'local_only'
  | 'backed_up'
  | 'pending_sync'
  | 'sync_failed'
  | 'conflict_local_cloud'
  | 'paused_pro_lapsed'
  | 'paused_needs_reauth';

export type RestoreFromCloudResult =
  | { status: 'restored' }
  | { status: 'committed_account_changed'; message: string }
  | { status: 'committed_reload_failed'; message: string }
  | {
      status: 'needs_confirmation';
      reason: 'empty_cloud_snapshot' | 'pending_local_changes' | 'local_cloud_conflict';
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

const POST_COMMIT_ACCOUNT_CHANGED_MESSAGE =
  'Your cloud backup was restored before the account changed.';
const POST_COMMIT_RELOAD_ERROR_MESSAGE =
  'Your cloud backup was restored, but we could not refresh your workspace. Tap Retry to reload your restored plans.';
const LOCAL_ACTIVATION_RELOAD_ERROR_MESSAGE =
  'Your workout plan was saved on this device, but we could not refresh the screen. Tap Try Again to reload your saved plan.';

export type WorkspaceLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface CandidateEntitlementConfig {
  checkoutKind?: 'trial' | 'reactivate' | null;
  enabled: true;
  offer: CandidateOfferPolicy;
  snapshot: CandidateEntitlementSnapshot;
  nowMs: () => number;
  isOffline?: () => boolean;
  onStartCheckout: (params: {
    consentChecked: true;
    userId: string;
    offerId: string;
    termsVersion: string;
    currency: string;
    unitAmountCents: number;
    billingInterval: 'month' | 'year';
    requestKey: string;
  }) => Promise<{ ok: boolean; checkoutUrl?: string; error?: string }>;
  onRedirectToCheckout?: (checkoutUrl: string) => void;
  onReconcileCheckoutSession?: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  onVerifyCheckoutAccess?: () => Promise<boolean>;
  onOpenPortal?: () => Promise<void>;
  onReconcile?: () => Promise<void>;
}

export interface AppStoreContextValue {
  ready: boolean;
  currentPath: string;
  checkoutReturnSessionId?: string;
  navigate: (path: string) => void;
  activeScope: WorkspaceScope | null;
  workspaceEpoch: number;
  workspaceStatus: WorkspaceLoadStatus;
  workspaceError: string | null;
  retryWorkspaceLoad: () => Promise<void>;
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
  discardPreview: (expectedPreview?: PendingPreviewRecord) => Promise<boolean>;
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
  }) => Promise<{ signedOut: boolean; pendingCount?: number; error?: string }>;
  onSignedOutReset: (expectedUserId?: string) => Promise<void>;
  isAiGenerationAllowed: () => boolean;
  isWorkspaceMutationAllowed: (expectedScope?: WorkspaceScope) => boolean;
  createProGenerationGuard: (expectedUserId: string) => {
    canDispatch: () => boolean;
    isStale: () => boolean;
  };
  candidateEntitlement: {
    remainingPlans: number;
    config: CandidateEntitlementConfig;
    decision: CandidateAccessDecision;
  } | null;
}

const AppStoreContext = createContext<AppStoreContextValue | null>(null);

const WORKSPACE_LOAD_ERROR_MESSAGE =
  'We could not load your workspace right now. Check your connection and try again. Your saved data is safe.';

function normalizeRoutePath(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  const cleaned = pathname.replace(/\/+$/, '');
  return cleaned || '/';
}

function readCheckoutReturnSessionId(): string {
  if (typeof window === 'undefined' || normalizeRoutePath(window.location.pathname) !== '/pro/success') return '';
  return new URLSearchParams(window.location.search).get('session_id')?.trim() ?? '';
}

export const AppStoreProvider: React.FC<{
  children: React.ReactNode;
  candidateEntitlement?: CandidateEntitlementConfig;
  subscriptionMode?: boolean;
}> = ({
  children,
  candidateEntitlement: providedConfig,
  subscriptionMode = false,
}) => {
  const [ready, setReady] = useState(false);
  const [checkoutReturnSessionId, setCheckoutReturnSessionId] = useState(readCheckoutReturnSessionId);
  const [currentPath, setCurrentPath] = useState<string>(() =>
    typeof window !== 'undefined' ? normalizeRoutePath(window.location.pathname) : '/'
  );
  const [activeScope, setActiveScope] = useState<WorkspaceScope | null>(null);
  const [workspaceEpoch, setWorkspaceEpoch] = useState<number>(0);
  const [workspaceStatus, setWorkspaceStatus] = useState<WorkspaceLoadStatus>('idle');
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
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
  const authEpochRef = useRef(0);
  const refreshBillingRef = useRef<(reconcile: boolean) => Promise<boolean>>(async () => false);
  const [access, setAccess] = useState<{ epoch: number; config: CandidateEntitlementConfig } | null>(null);
  const billingConfig = useCallback((
    uid: string,
    epoch: number,
    data?: Record<string, unknown>,
    quota?: ProQuotaStatus,
    persisted?: PersistedOfflineEntitlement | null
  ) => {
    const current = () => userIdRef.current === uid && authEpochRef.current === epoch;
    return subscriptionConfig(uid, current, async (reconcile) => {
      return current() && await refreshBillingRef.current(reconcile) && current();
    }, data, quota, persisted);
  }, []);
  const candidateConfig = subscriptionMode
    ? access?.epoch === workspaceEpoch && access.config.snapshot.userId === userId
      ? access.config : billingConfig(userId ?? '', workspaceEpoch)
    : providedConfig;
  const candidateConfigRef = useRef<CandidateEntitlementConfig | undefined>(candidateConfig);
  candidateConfigRef.current = candidateConfig;
  const [, setCandidateTick] = useState(0);
  const evaluateLiveCandidateDecision = useCallback(
    (expectedUid?: string | null): CandidateAccessDecision | null => {
      const cfg = candidateConfigRef.current;
      if (cfg?.enabled !== true) {
        return null;
      }
      const isOffline =
        cfg.isOffline?.() ??
        (typeof navigator !== 'undefined' ? !navigator.onLine : false);
      const effectiveUid =
        expectedUid !== undefined ? expectedUid : userIdRef.current;
      return evaluateCandidateAccess(cfg.snapshot, cfg.offer, cfg.nowMs(), {
        enforcementEnabled: true,
        isOffline,
        expectedUserId: effectiveUid ?? undefined,
      });
    },
    []
  );
  const pendingRestoreConfirmRef = useRef<{
    token: string;
    userId: string;
    authEpoch: number;
    restoreEpoch: number;
    entitlementEpoch: number;
    localRevision: WorkspaceRevisionSnapshot;
    cloudFingerprint: string;
    reason: 'empty_cloud_snapshot' | 'pending_local_changes' | 'local_cloud_conflict';
  } | null>(null);
  const restoreOpSeqRef = useRef(0);
  const activeRestoreOpIdRef = useRef<number | null>(null);
  const restoreEpochRef = useRef(0);
  const entitlementEpochRef = useRef(0);
  const pendingPostCommitReloadRef = useRef(false);
  const pendingPostCommitReloadSeqRef = useRef<number | null>(null);
  const activationRecoveryRef = useRef<{
    userId: string;
    scope: WorkspaceScope;
    authEpoch: number;
    plan: StoredPlanRecord;
    profile: ProfileRecord;
    prunedPlanIds: string[];
    enqueueStatus: 'pending' | 'enqueued';
    needsReload: boolean;
  } | null>(null);
  const localActivationRetryOpSeqRef = useRef(0);
  const activeLocalActivationRetryRef = useRef<{
    opId: number;
    userId: string;
    scope: WorkspaceScope;
    authEpoch: number;
    planId: string;
    promise: Promise<void>;
  } | null>(null);
  const activeActivationEnqueueRef = useRef<{
    planId: string;
    authEpoch: number;
    scope: WorkspaceScope;
    promise: Promise<'enqueued' | 'failed' | 'stale' | 'superseded'>;
  } | null>(null);
  const syncWriteGuardRef = useRef<'unverified' | 'allowed' | 'conflict_blocked'>('unverified');
  const entitlementInvalidRef = useRef(false);
  const entitlementSettledDeniedRef = useRef(false);
  const previewActivationOpSeqRef = useRef(0);
  const activePreviewActivationRef = useRef<{
    opId: number;
    authEpoch: number;
    scope: WorkspaceScope;
  } | null>(null);
  const needsOnlineReverifyRef = useRef(false);
  const inconclusiveEntitlementRef = useRef(false);
  const offlineInterruptSeqRef = useRef(0);
  const reconnectRefreshInFlightRef = useRef(false);
  const reconnectRefreshTokenRef = useRef(0);
  const verifiedRefreshSeqRef = useRef<number | null>(null);
  const entitledRefreshSeqRef = useRef<number | null>(null);
  const hasCompletedRefreshInEpochRef = useRef(false);
  const latestSettledRefreshSeqRef = useRef(0);
  const uiStateSeqRef = useRef(0);
  const cloudBackupVerifiedRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const activeScopeRef = useRef<WorkspaceScope | null>(null);
  const draftSeqRef = useRef(0);
  const unconfirmedDraftDirtyRef = useRef(false);
  const workspaceStatusRef = useRef<WorkspaceLoadStatus>('idle');
  const syncBadgeStateRef = useRef<SyncBadgeState>('local_only');
  userIdRef.current = userId;
  tierStatusRef.current = tierStatus;
  activeScopeRef.current = activeScope;
  workspaceStatusRef.current = workspaceStatus;
  syncBadgeStateRef.current = syncBadgeState;

  const navigate = useCallback((path: string) => {
    const normalized = normalizeRoutePath(path);
    if (typeof window !== 'undefined' && window.location.pathname !== normalized) {
      window.history.pushState({}, '', normalized);
    }
    setCheckoutReturnSessionId(readCheckoutReturnSessionId());
    setCurrentPath(normalized);
  }, []);

  const beginAccountTransition = useCallback(
    (nextUser: { id: string; email?: string | null } | null) => {
      authEpochRef.current += 1;
      setAccess(null);
      setCheckoutReturnSessionId('');
      restoreEpochRef.current += 1;
      activeRestoreOpIdRef.current = null;
      pendingRestoreConfirmRef.current = null;
      pendingPostCommitReloadRef.current = false;
      pendingPostCommitReloadSeqRef.current = null;
      activationRecoveryRef.current = null;
      activeLocalActivationRetryRef.current = null;
      activeActivationEnqueueRef.current = null;
      syncWriteGuardRef.current = 'unverified';
      entitlementInvalidRef.current = false;
      entitlementSettledDeniedRef.current = false;
      activePreviewActivationRef.current = null;
      needsOnlineReverifyRef.current = false;
      inconclusiveEntitlementRef.current = false;
      offlineInterruptSeqRef.current = 0;
      reconnectRefreshInFlightRef.current = false;
      reconnectRefreshTokenRef.current += 1;
      verifiedRefreshSeqRef.current = null;
      entitledRefreshSeqRef.current = null;
      hasCompletedRefreshInEpochRef.current = false;
      latestSettledRefreshSeqRef.current = 0;
      uiStateSeqRef.current += 1;
      cloudBackupVerifiedRef.current = false;
      unconfirmedDraftDirtyRef.current = false;
      const nextUid = nextUser?.id ?? null;
      const nextScope: WorkspaceScope | null = nextUid ? `users/${nextUid}` : null;
      const nextStatus: WorkspaceLoadStatus = nextUser ? 'loading' : 'idle';
      userIdRef.current = nextUid;
      activeScopeRef.current = nextScope;
      workspaceStatusRef.current = nextStatus;
      tierStatusRef.current = 'free';
      setWorkspaceEpoch(authEpochRef.current);
      setWorkspaceStatus(nextStatus);
      setWorkspaceError(null);
      setUserId(nextUid);
      setUserEmail(nextUser?.email ?? null);
      setQuotaStatus(null);
      setMergeState(null);
      setTierStatus('free');
      setActiveScope(nextScope);
      syncBadgeStateRef.current = 'local_only';
      setSyncBadgeState('local_only');
      setProfile(null);
      setPlans([]);
      setPendingPreviewState(null);
      return authEpochRef.current;
    },
    []
  );

  const isCurrentWorkspace = useCallback(
    (
      expectedUserId: string | null,
      expectedScope: WorkspaceScope | null,
      expectedEpoch: number
    ) =>
      Boolean(
        expectedUserId &&
          expectedScope &&
          userIdRef.current === expectedUserId &&
          activeScopeRef.current === expectedScope &&
          authEpochRef.current === expectedEpoch &&
          workspaceStatusRef.current === 'ready'
      ),
    []
  );

  const hydrateWorkspace = useCallback(
    async (
      scope: WorkspaceScope,
      expectedEpoch?: number,
      options?: { isStale?: () => boolean }
    ) => {
      const epoch = expectedEpoch ?? authEpochRef.current;
      const isHydrateStale = () =>
        authEpochRef.current !== epoch ||
        (activeScopeRef.current !== null && activeScopeRef.current !== scope) ||
        Boolean(options?.isStale?.());

      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (isHydrateStale()) {
          return {
            loadedProfile: null,
            loadedPlans: [],
            loadedPreview: null,
            loadedInFlight: null,
          };
        }
        const startDataSeq = getWorkspaceDataSeq(scope);
        const startUiSeq = uiStateSeqRef.current;
        const [loadedProfile, loadedPlans, loadedPreview, loadedInFlight] =
          await Promise.all([
            getProfile(scope),
            listPlans(scope),
            getPendingPreview(scope),
            getInFlightGeneration(scope),
          ]);

        if (isHydrateStale()) {
          return {
            loadedProfile: null,
            loadedPlans: [],
            loadedPreview: null,
            loadedInFlight: null,
          };
        }

        if (
          getWorkspaceDataSeq(scope) === startDataSeq &&
          uiStateSeqRef.current === startUiSeq
        ) {
          const validPreview =
            loadedPreview && loadedPreview.scope === scope ? loadedPreview : null;

          uiStateSeqRef.current += 1;
          setProfile(loadedProfile ?? null);
          setPlans(loadedPlans);
          setPendingPreviewState(validPreview);
          workspaceStatusRef.current = 'ready';
          setWorkspaceStatus('ready');
          setWorkspaceError(null);

          const recovery = activationRecoveryRef.current;
          if (
            recovery?.needsReload &&
            recovery.scope === scope &&
            recovery.authEpoch === epoch &&
            recovery.userId === userIdRef.current &&
            !activeLocalActivationRetryRef.current
          ) {
            recovery.needsReload = false;
            if (recovery.enqueueStatus === 'enqueued') {
              activationRecoveryRef.current = null;
            }
            if (
              !validPreview &&
              loadedProfile?.activePlanId === recovery.plan.id &&
              loadedPlans.some((p) => p.id === recovery.plan.id && p.status === 'active') &&
              typeof window !== 'undefined' &&
              normalizeRoutePath(window.location.pathname) === '/preview'
            ) {
              navigate('/plan');
            }
          }

          return {
            loadedProfile: loadedProfile ?? null,
            loadedPlans,
            loadedPreview: validPreview,
            loadedInFlight: loadedInFlight ?? null,
          };
        }
      }

      return {
        loadedProfile: null,
        loadedPlans: [],
        loadedPreview: null,
        loadedInFlight: null,
      };
    },
    [navigate]
  );

  const isAiGenerationAllowed = useCallback(() => {
    const cand = evaluateLiveCandidateDecision();
    if (cand && !cand.canGenerateAi) {
      return false;
    }
    return (
      tierStatusRef.current === 'pro_active' &&
      Boolean(userIdRef.current) &&
      !entitlementInvalidRef.current &&
      entitledRefreshSeqRef.current !== null &&
      entitledRefreshSeqRef.current === refreshSeqRef.current
    );
  }, [evaluateLiveCandidateDecision]);

  const isSyncWriteAllowed = useCallback(() => {
    const cand = evaluateLiveCandidateDecision();
    if (cand && (!cand.allowed || !cand.canSyncCloud)) {
      return false;
    }
    return (
      tierStatusRef.current === 'pro_active' &&
      Boolean(userIdRef.current) &&
      syncWriteGuardRef.current === 'allowed' &&
      verifiedRefreshSeqRef.current === refreshSeqRef.current
    );
  }, [evaluateLiveCandidateDecision]);

  const getCurrentPendingActivationEnqueue = useCallback(
    (uid: string, scope: WorkspaceScope, epoch: number) => {
      const recovery = activationRecoveryRef.current;
      if (
        !recovery ||
        recovery.userId !== uid ||
        recovery.scope !== scope ||
        recovery.authEpoch !== epoch ||
        recovery.enqueueStatus !== 'pending'
      ) {
        return null;
      }
      return recovery;
    },
    []
  );

  const ensurePendingActivationEnqueued = useCallback(
    (
      expectedUid: string,
      expectedScope: WorkspaceScope,
      expectedEpoch: number
    ): Promise<'enqueued' | 'failed' | 'stale' | 'superseded'> => {
      const recovery = activationRecoveryRef.current;
      if (
        !recovery ||
        recovery.userId !== expectedUid ||
        recovery.scope !== expectedScope ||
        recovery.authEpoch !== expectedEpoch
      ) {
        return Promise.resolve('superseded');
      }
      if (recovery.enqueueStatus === 'enqueued') {
        return Promise.resolve('enqueued');
      }
      const existingActive = activeActivationEnqueueRef.current;
      if (
        existingActive &&
        existingActive.planId === recovery.plan.id &&
        existingActive.authEpoch === expectedEpoch &&
        existingActive.scope === expectedScope
      ) {
        return existingActive.promise;
      }
      const isCurrent = () =>
        authEpochRef.current === expectedEpoch &&
        userIdRef.current === expectedUid &&
        activeScopeRef.current === expectedScope;
      const promise = (async (): Promise<'enqueued' | 'failed' | 'stale' | 'superseded'> => {
        if (!isCurrent() || !isSyncWriteAllowed()) {
          return 'stale';
        }
        try {
          const liveProfile = await getProfile(expectedScope);
          if (!isCurrent() || !isSyncWriteAllowed()) {
            return 'stale';
          }
          if (!liveProfile || liveProfile.activePlanId !== recovery.plan.id) {
            await clearPendingActivationRecovery(expectedScope, recovery.plan.id).catch(
              () => undefined
            );
            if (activationRecoveryRef.current === recovery) {
              recovery.enqueueStatus = 'enqueued';
              if (!recovery.needsReload) {
                activationRecoveryRef.current = null;
              }
            }
            return 'superseded';
          }
          await enqueuePlanActivationSync(
            expectedUid,
            liveProfile,
            recovery.plan,
            recovery.prunedPlanIds
          );
          await clearPendingActivationRecovery(expectedScope, recovery.plan.id).catch(
            () => undefined
          );
          if (activationRecoveryRef.current === recovery) {
            recovery.enqueueStatus = 'enqueued';
            if (!recovery.needsReload) {
              activationRecoveryRef.current = null;
            }
          }
          return 'enqueued';
        } catch {
          if (isCurrent()) {
            cloudBackupVerifiedRef.current = false;
            if (syncWriteGuardRef.current !== 'conflict_blocked') {
              syncBadgeStateRef.current = 'sync_failed';
              setSyncBadgeState('sync_failed');
            }
          }
          return 'failed';
        }
      })();
      const entry = {
        planId: recovery.plan.id,
        authEpoch: expectedEpoch,
        scope: expectedScope,
        promise,
      };
      activeActivationEnqueueRef.current = entry;
      void promise.finally(() => {
        if (activeActivationEnqueueRef.current === entry) {
          activeActivationEnqueueRef.current = null;
        }
      });
      return promise;
    },
    [isSyncWriteAllowed]
  );

  const syncNow = useCallback(async (): Promise<FlushOutcome | null> => {
    const uid = userIdRef.current;
    const epoch = authEpochRef.current;
    if (!uid || tierStatusRef.current !== 'pro_active') return null;
    if (syncWriteGuardRef.current === 'conflict_blocked') {
      syncBadgeStateRef.current = 'conflict_local_cloud';
      setSyncBadgeState('conflict_local_cloud');
      return { state: 'conflict_local_cloud' };
    }
    const isStale = () => authEpochRef.current !== epoch || userIdRef.current !== uid;
    const isConflictBlocked = () => syncWriteGuardRef.current === 'conflict_blocked';
    const scope: WorkspaceScope = `users/${uid}`;
    const hasPendingActivation = () =>
      Boolean(getCurrentPendingActivationEnqueue(uid, scope, epoch));
    if (!isSyncWriteAllowed()) {
      const rows = await listOutbox(scope);
      if (isStale()) return null;
      const next: SyncBadgeState = isConflictBlocked()
        ? 'conflict_local_cloud'
        : hasPendingActivation()
          ? 'sync_failed'
          : rows.some((e) => e.status === 'pending')
            ? 'pending_sync'
            : rows.some((e) => e.status === 'dead_letter')
              ? 'sync_failed'
              : 'local_only';
      syncBadgeStateRef.current = next;
      setSyncBadgeState(next);
      return { state: next };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const rows = await listOutbox(scope);
      if (isStale() || isConflictBlocked()) return null;
      const next: SyncBadgeState = hasPendingActivation()
        ? 'sync_failed'
        : rows.some((e) => e.status === 'pending')
          ? 'pending_sync'
          : rows.some((e) => e.status === 'dead_letter')
            ? 'sync_failed'
            : cloudBackupVerifiedRef.current
              ? 'backed_up'
              : 'local_only';
      syncBadgeStateRef.current = next;
      setSyncBadgeState(next);
      return { state: next };
    }

    const isAccountStale = () =>
      authEpochRef.current !== epoch ||
      userIdRef.current !== uid ||
      activeScopeRef.current !== scope;
    const draftSeqBeforeFlush = draftSeqRef.current;
    const contentSeqBeforeFlush = getWorkspaceContentSeq(scope);
    if (!hasPendingActivation()) {
      const durableMarker = await getPendingActivationRecovery(scope);
      if (isAccountStale()) return null;
      if (durableMarker) {
        const [liveProfile, livePlans, liveOutbox] = await Promise.all([
          getProfile(scope),
          listPlans(scope),
          listOutbox(scope),
        ]);
        if (isAccountStale()) return null;
        const matchedPlan = livePlans.find(
          (p) => p.id === durableMarker.planId && p.status === 'active'
        );
        const alreadyQueued = liveOutbox.some(
          (e) =>
            e.opType === 'activate_plan' &&
            e.payload.planId === durableMarker.planId
        );
        if (
          !matchedPlan ||
          !liveProfile ||
          liveProfile.activePlanId !== durableMarker.planId ||
          matchedPlan.syncVersion > 0 ||
          alreadyQueued
        ) {
          await clearPendingActivationRecovery(scope, durableMarker.planId).catch(
            () => undefined
          );
          if (isAccountStale()) return null;
        } else {
          activationRecoveryRef.current = {
            userId: uid,
            scope,
            authEpoch: epoch,
            plan: matchedPlan,
            profile: liveProfile,
            prunedPlanIds: durableMarker.prunedPlanIds,
            enqueueStatus: 'pending',
            needsReload: false,
          };
        }
      }
    }
    if (hasPendingActivation()) {
      const enqueueResult = await ensurePendingActivationEnqueued(uid, scope, epoch);
      if (isAccountStale()) return null;
      if (enqueueResult === 'failed') {
        return { state: 'sync_failed' };
      }
      if (enqueueResult === 'stale') {
        return null;
      }
    }
    const outcome = await flushOutbox(uid, {
      isStale: isAccountStale,
      canDispatch: () =>
        isSyncWriteAllowed() && (typeof navigator === 'undefined' || navigator.onLine),
    });
    if (outcome.state === 'canceled' || isAccountStale() || !isSyncWriteAllowed()) return null;
    if (outcome.state === 'restored_from_cloud' || outcome.state === 'backed_up') {
      const contentSeqBefore = getWorkspaceContentSeq(scope);
      await hydrateWorkspace(scope, epoch, {
        isStale: () => isAccountStale() || !isSyncWriteAllowed(),
      });
      if (
        !isAccountStale() &&
        isSyncWriteAllowed() &&
        (outcome.state === 'backed_up' || !isConflictBlocked()) &&
        getWorkspaceContentSeq(scope) === contentSeqBefore &&
        getWorkspaceContentSeq(scope) === contentSeqBeforeFlush &&
        draftSeqRef.current === draftSeqBeforeFlush
      ) {
        const [latestOutbox, latestPlans, persistedDraftDirty] = await Promise.all([
          listOutbox(scope),
          listPlans(scope),
          getUnconfirmedDraftDirty(scope),
        ]);
        if (isAccountStale() || !isSyncWriteAllowed()) {
          return null;
        }
        if (
          getWorkspaceContentSeq(scope) !== contentSeqBefore ||
          getWorkspaceContentSeq(scope) !== contentSeqBeforeFlush ||
          draftSeqRef.current !== draftSeqBeforeFlush
        ) {
          cloudBackupVerifiedRef.current = false;
          if (syncBadgeStateRef.current === 'backed_up') {
            syncBadgeStateRef.current = 'local_only';
            setSyncBadgeState('local_only');
          }
          return outcome;
        }
        if (
          (outcome.state === 'backed_up' || !isConflictBlocked())
        ) {
          if (hasPendingActivation() || latestOutbox.some((e) => e.status === 'dead_letter')) {
            cloudBackupVerifiedRef.current = false;
            syncBadgeStateRef.current = 'sync_failed';
            setSyncBadgeState('sync_failed');
          } else if (latestOutbox.some((e) => e.status === 'pending')) {
            cloudBackupVerifiedRef.current = false;
            syncBadgeStateRef.current = 'pending_sync';
            setSyncBadgeState('pending_sync');
          } else if (
            unconfirmedDraftDirtyRef.current ||
            persistedDraftDirty ||
            (!cloudBackupVerifiedRef.current && latestPlans.some((p) => p.syncVersion === 0))
          ) {
            cloudBackupVerifiedRef.current = false;
            syncBadgeStateRef.current = 'local_only';
            setSyncBadgeState('local_only');
          } else {
            cloudBackupVerifiedRef.current = true;
            syncBadgeStateRef.current = 'backed_up';
            setSyncBadgeState('backed_up');
          }
        }
      }
    } else if (outcome.state === 'nothing_to_sync') {
      const [latestOutbox, persistedDraftDirty] = await Promise.all([
        listOutbox(scope),
        getUnconfirmedDraftDirty(scope),
      ]);
      if (isAccountStale() || !isSyncWriteAllowed()) return null;
      const dirtyNow =
        unconfirmedDraftDirtyRef.current ||
        persistedDraftDirty ||
        draftSeqRef.current !== draftSeqBeforeFlush ||
        getWorkspaceContentSeq(scope) !== contentSeqBeforeFlush;
      const next: SyncBadgeState =
        hasPendingActivation() || latestOutbox.some((e) => e.status === 'dead_letter')
          ? 'sync_failed'
          : latestOutbox.some((e) => e.status === 'pending')
            ? 'pending_sync'
            : cloudBackupVerifiedRef.current && !dirtyNow
              ? 'backed_up'
              : 'local_only';
      cloudBackupVerifiedRef.current = next === 'backed_up';
      syncBadgeStateRef.current = next;
      setSyncBadgeState(next);
      return { state: next };
    } else if (outcome.state === 'sync_failed') {
      cloudBackupVerifiedRef.current = false;
      syncBadgeStateRef.current = 'sync_failed';
      setSyncBadgeState('sync_failed');
    } else if (outcome.state === 'pending_sync') {
      syncBadgeStateRef.current = 'pending_sync';
      setSyncBadgeState('pending_sync');
    } else if (outcome.state === 'paused_needs_reauth') {
      syncBadgeStateRef.current = 'paused_needs_reauth';
      setSyncBadgeState('paused_needs_reauth');
    } else if (outcome.state === 'paused_pro_lapsed') {
      syncBadgeStateRef.current = 'paused_pro_lapsed';
      setSyncBadgeState('paused_pro_lapsed');
      setTierStatus('pro_canceled');
    }
    return outcome;
  }, [
    ensurePendingActivationEnqueued,
    getCurrentPendingActivationEnqueue,
    hydrateWorkspace,
    isSyncWriteAllowed,
  ]);

  const refreshProStatus = useCallback(
    async (options?: {
      reconcile?: boolean;
    }): Promise<PostSignInResolution | null> => {
      const client = getSupabaseClient();
      if (!client) return null;
      const seq = ++refreshSeqRef.current;
      const initialUid = userIdRef.current;
      const initialOutboxEnqueueSeq = initialUid
        ? getOutboxEnqueueSeq(`users/${initialUid}`)
        : null;
      if (syncWriteGuardRef.current !== 'conflict_blocked') {
        syncWriteGuardRef.current = 'unverified';
      }
      verifiedRefreshSeqRef.current = null;
      entitledRefreshSeqRef.current = null;
      const startEpoch = authEpochRef.current;
      let activeEpoch = startEpoch;
      let expectedUserId: string | null = userIdRef.current;
      const startOfflineInterruptSeq = offlineInterruptSeqRef.current;
      const wasInterruptedByOffline = () =>
        offlineInterruptSeqRef.current !== startOfflineInterruptSeq ||
        (typeof navigator !== 'undefined' && !navigator.onLine);

      try {
        const { data, error } = await client.auth.getSession();
        if (authEpochRef.current !== startEpoch || refreshSeqRef.current !== seq) {
          return null;
        }
        if (error) {
          throw error;
        }
        let activeSession = data.session;
        if (
          activeSession &&
          !isEligibleAccountSession(activeSession) &&
          typeof navigator !== 'undefined' &&
          navigator.onLine &&
          typeof client.auth.refreshSession === 'function'
        ) {
          const isExpiredCandidate =
            typeof activeSession.expires_at === 'number' &&
            activeSession.expires_at > 0 &&
            activeSession.expires_at * 1000 <= Date.now();
          if (isExpiredCandidate) {
            const refreshed = await client.auth.refreshSession().catch(() => null);
            if (authEpochRef.current !== startEpoch || refreshSeqRef.current !== seq) {
              return null;
            }
            activeSession = refreshed?.data?.session ?? null;
          }
        }
        const eligibleSession = activeSession && isEligibleAccountSession(activeSession);
        const user = eligibleSession ? activeSession?.user : undefined;
        if (!user) {
          if (userIdRef.current !== null || activeScopeRef.current !== null) {
            activeEpoch = beginAccountTransition(null);
            expectedUserId = null;
          } else if (workspaceStatusRef.current !== 'idle') {
            workspaceStatusRef.current = 'idle';
            setWorkspaceStatus('idle');
            setWorkspaceError(null);
          }
          if (refreshSeqRef.current === seq) {
            setReady(true);
          }
          return null;
        }

        if (userIdRef.current !== user.id) {
          activeEpoch = beginAccountTransition(user);
          expectedUserId = user.id;
        } else {
          setUserEmail(user.email ?? null);
          if (workspaceStatusRef.current === 'error') {
            workspaceStatusRef.current = 'loading';
            setWorkspaceStatus('loading');
            setWorkspaceError(null);
          }
        }

        const isStale = () =>
          authEpochRef.current !== activeEpoch ||
          userIdRef.current !== user.id ||
          refreshSeqRef.current !== seq;

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          const userScope: WorkspaceScope = `users/${user.id}`;
          needsOnlineReverifyRef.current = true;
          if (subscriptionMode) {
            const persisted = await loadPersistedOfflineEntitlement(user.id);
            if (isStale()) return null;
            const offlineCfg = billingConfig(user.id, activeEpoch, undefined, undefined, persisted);
            candidateConfigRef.current = offlineCfg;
            setAccess({ epoch: activeEpoch, config: offlineCfg });
          }
          setTierStatus('free');
          tierStatusRef.current = 'free';
          setActiveScope(userScope);
          activeScopeRef.current = userScope;
          const rows = await listOutbox(userScope);
          if (isStale()) return null;
          await hydrateWorkspace(userScope, activeEpoch, { isStale });
          if (isStale()) return null;
          hasCompletedRefreshInEpochRef.current = true;
          latestSettledRefreshSeqRef.current = seq;
          entitledRefreshSeqRef.current = null;
          const nextOfflineBadge: SyncBadgeState =
            syncWriteGuardRef.current === 'conflict_blocked'
              ? 'conflict_local_cloud'
              : rows.some((e) => e.status === 'pending')
                ? 'pending_sync'
                : rows.some((e) => e.status === 'dead_letter')
                  ? 'sync_failed'
                  : cloudBackupVerifiedRef.current
                    ? 'backed_up'
                    : 'local_only';
          syncBadgeStateRef.current = nextOfflineBadge;
          setSyncBadgeState(nextOfflineBadge);
          return null;
        }

        const wasKnownConflict = syncWriteGuardRef.current === 'conflict_blocked';
        const isReverification = hasCompletedRefreshInEpochRef.current;
        const resolveUserScope: WorkspaceScope = `users/${user.id}`;
        const startOutboxEnqueueSeq =
          initialUid === user.id && initialOutboxEnqueueSeq !== null
            ? initialOutboxEnqueueSeq
            : getOutboxEnqueueSeq(resolveUserScope);
        const resolution = await resolvePostSignInWorkspace(
          user.id,
          {
            ...options,
            isStale,
            knownConflict: wasKnownConflict,
            requireCloudComparison: wasKnownConflict || isReverification,
            startOutboxEnqueueSeq,
          }
        );
        if (isStale()) return null;
        if (subscriptionMode) {
          const data = resolution.kind === 'unverified' ? undefined :
            await callSubscriptionBilling(user.id, { action: 'access' }).catch(() => undefined);
          if (isStale()) return null;
          if (!wasInterruptedByOffline()) {
            const config = billingConfig(user.id, activeEpoch, data,
              resolution.kind === 'unverified' ? undefined : resolution.quota ?? undefined);
            candidateConfigRef.current = config;
            setAccess({ epoch: activeEpoch, config });
          }
        }
        if (resolution.kind === 'unverified') {
          const userScope: WorkspaceScope = `users/${user.id}`;
          const interrupted = wasInterruptedByOffline();
          needsOnlineReverifyRef.current = interrupted;
          inconclusiveEntitlementRef.current = true;
          entitlementInvalidRef.current = true;
          entitlementSettledDeniedRef.current = true;
          entitlementEpochRef.current += 1;
          pendingRestoreConfirmRef.current = null;
          setQuotaStatus(null);
          setMergeState(null);
          entitledRefreshSeqRef.current = null;
          verifiedRefreshSeqRef.current = null;
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncWriteGuardRef.current = 'unverified';
          }
          const nextTier: TierStatus =
            tierStatusRef.current === 'pro_canceled' ? 'pro_canceled' : 'pro_unpaid';
          setTierStatus(nextTier);
          tierStatusRef.current = nextTier;
          setActiveScope(userScope);
          activeScopeRef.current = userScope;
          const outboxRows = await listOutbox(userScope);
          if (isStale()) return null;
          const { loadedPlans, loadedPreview } = await hydrateWorkspace(
            userScope,
            activeEpoch,
            { isStale }
          );
          if (isStale()) return null;
          hasCompletedRefreshInEpochRef.current = true;
          latestSettledRefreshSeqRef.current = seq;
          const nextUnverifiedBadge: SyncBadgeState =
            syncWriteGuardRef.current === 'conflict_blocked'
              ? 'conflict_local_cloud'
              : outboxRows.some((e) => e.status === 'pending')
                ? 'pending_sync'
                : outboxRows.some((e) => e.status === 'dead_letter')
                  ? 'sync_failed'
                  : 'local_only';
          syncBadgeStateRef.current = nextUnverifiedBadge;
          setSyncBadgeState(nextUnverifiedBadge);
          const isRecovery =
            typeof window !== 'undefined' &&
            normalizeRoutePath(window.location.pathname) === '/auth' &&
            new URLSearchParams(window.location.search).get('type') === 'recovery';
          const unverifiedLandedOnAuth =
            !isRecovery &&
            typeof window !== 'undefined' &&
            (normalizeRoutePath(window.location.pathname) === '/auth' ||
              normalizeRoutePath(window.location.pathname) === '/');
          if (unverifiedLandedOnAuth) {
            if (loadedPlans.some((p) => p.status === 'active')) {
              navigate('/plan');
            } else if (loadedPreview) {
              navigate('/preview');
            } else {
              navigate('/intake');
            }
          }
          return resolution;
        }
        if (
          (resolution.kind === 'ready' || resolution.kind === 'needs_merge') &&
          wasInterruptedByOffline()
        ) {
          needsOnlineReverifyRef.current = true;
          inconclusiveEntitlementRef.current = true;
          entitledRefreshSeqRef.current = null;
          verifiedRefreshSeqRef.current = null;
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncWriteGuardRef.current = 'unverified';
          }
          setTierStatus('free');
          tierStatusRef.current = 'free';
          return null;
        }
        needsOnlineReverifyRef.current = false;
        inconclusiveEntitlementRef.current = false;
        entitlementInvalidRef.current = false;
        entitlementSettledDeniedRef.current = false;
        setQuotaStatus(resolution.quota);

        if (resolution.kind === 'needs_merge') {
          hasCompletedRefreshInEpochRef.current = true;
          latestSettledRefreshSeqRef.current = seq;
          entitledRefreshSeqRef.current = null;
          setTierStatus('pro_active');
          setMergeState({
            cloudWeekNumber: resolution.cloudWeekNumber,
            source: resolution.source,
          });
          navigate('/auth');
          return resolution;
        }

        setMergeState(null);
        const isRecovery =
          typeof window !== 'undefined' &&
          normalizeRoutePath(window.location.pathname) === '/auth' &&
          new URLSearchParams(window.location.search).get('type') === 'recovery';
        const landedOnAuth =
          !isRecovery &&
          typeof window !== 'undefined' &&
          (normalizeRoutePath(window.location.pathname) === '/auth' ||
            normalizeRoutePath(window.location.pathname) === '/');

        if (resolution.kind === 'ready') {
          const userScope: WorkspaceScope = `users/${user.id}`;
          const abortOfflineInterruptedReady = (
            rows: Awaited<ReturnType<typeof listOutbox>>
          ): null => {
            needsOnlineReverifyRef.current = true;
            inconclusiveEntitlementRef.current = true;
            entitledRefreshSeqRef.current = null;
            verifiedRefreshSeqRef.current = null;
            cloudBackupVerifiedRef.current = false;
            if (syncWriteGuardRef.current !== 'conflict_blocked') {
              syncWriteGuardRef.current = 'unverified';
            }
            const safeTier: TierStatus =
              tierStatusRef.current === 'pro_canceled' ? 'pro_canceled' : 'free';
            setTierStatus(safeTier);
            tierStatusRef.current = safeTier;
            const nextOfflineBadge: SyncBadgeState =
              syncWriteGuardRef.current === 'conflict_blocked'
                ? 'conflict_local_cloud'
                : rows.some((e) => e.status === 'pending')
                  ? 'pending_sync'
                  : rows.some((e) => e.status === 'dead_letter')
                    ? 'sync_failed'
                    : 'local_only';
            syncBadgeStateRef.current = nextOfflineBadge;
            setSyncBadgeState(nextOfflineBadge);
            return null;
          };
          const isConflict = resolution.syncState === 'conflict_local_cloud';
          if (isConflict) {
            syncWriteGuardRef.current = 'conflict_blocked';
            verifiedRefreshSeqRef.current = null;
            cloudBackupVerifiedRef.current = false;
          }
          setActiveScope(userScope);
          activeScopeRef.current = userScope;
          const [outboxRows, persistedDraftDirty] = await Promise.all([
            listOutbox(userScope),
            getUnconfirmedDraftDirty(userScope),
          ]);
          if (isStale()) return null;
          if (wasInterruptedByOffline()) {
            return abortOfflineInterruptedReady(outboxRows);
          }
          const pending = outboxRows.filter((e) => e.status === 'pending');
          const deadLetter = outboxRows.filter((e) => e.status === 'dead_letter');
          await hydrateWorkspace(userScope, activeEpoch, { isStale });
          if (isStale()) return null;
          if (wasInterruptedByOffline()) {
            return abortOfflineInterruptedReady(outboxRows);
          }
          hasCompletedRefreshInEpochRef.current = true;
          latestSettledRefreshSeqRef.current = seq;
          entitledRefreshSeqRef.current = seq;
          setTierStatus('pro_active');
          tierStatusRef.current = 'pro_active';
          const localChangedAfterVerify =
            resolution.verifiedContentSeq !== undefined &&
            getWorkspaceContentSeq(userScope) !== resolution.verifiedContentSeq;
          if (isConflict) {
            syncWriteGuardRef.current = 'conflict_blocked';
            verifiedRefreshSeqRef.current = null;
            cloudBackupVerifiedRef.current = false;
            syncBadgeStateRef.current = 'conflict_local_cloud';
            setSyncBadgeState('conflict_local_cloud');
          } else if (localChangedAfterVerify) {
            syncWriteGuardRef.current = 'unverified';
            verifiedRefreshSeqRef.current = null;
            cloudBackupVerifiedRef.current = false;
            const latestOutbox = await listOutbox(userScope);
            if (isStale()) return null;
            if (wasInterruptedByOffline()) {
              return abortOfflineInterruptedReady(latestOutbox);
            }
            const nextChangedBadge: SyncBadgeState = latestOutbox.some(
              (e) => e.status === 'pending'
            )
              ? 'pending_sync'
              : latestOutbox.some((e) => e.status === 'dead_letter')
                ? 'sync_failed'
                : 'local_only';
            syncBadgeStateRef.current = nextChangedBadge;
            setSyncBadgeState(nextChangedBadge);
          } else if (pending.length > 0) {
            syncWriteGuardRef.current = 'allowed';
            verifiedRefreshSeqRef.current = seq;
            cloudBackupVerifiedRef.current = false;
            syncBadgeStateRef.current = 'pending_sync';
            setSyncBadgeState('pending_sync');
            const isBgAccountStale = () =>
              authEpochRef.current !== activeEpoch ||
              userIdRef.current !== user.id ||
              activeScopeRef.current !== userScope;
            const bgDraftSeqBefore = draftSeqRef.current;
            const bgContentSeqBefore = getWorkspaceContentSeq(userScope);
            if (!isSyncWriteAllowed()) {
              return resolution;
            }
            void flushOutbox(user.id, {
              isStale: isBgAccountStale,
              canDispatch: () =>
                isSyncWriteAllowed() && (typeof navigator === 'undefined' || navigator.onLine),
            }).then((res) => {
              if (res.state === 'canceled' || isBgAccountStale() || !isSyncWriteAllowed()) {
                return;
              }
              if (res.state === 'backed_up' || res.state === 'restored_from_cloud') {
                if (
                  draftSeqRef.current !== bgDraftSeqBefore ||
                  getWorkspaceContentSeq(userScope) !== bgContentSeqBefore
                ) {
                  cloudBackupVerifiedRef.current = false;
                  syncBadgeStateRef.current = 'local_only';
                  setSyncBadgeState('local_only');
                  return;
                }
                const contentSeqBefore = getWorkspaceContentSeq(userScope);
                void hydrateWorkspace(userScope, activeEpoch, {
                  isStale: () => isBgAccountStale() || !isSyncWriteAllowed(),
                }).then(async () => {
                  if (
                    isBgAccountStale() ||
                    !isSyncWriteAllowed() ||
                    getWorkspaceContentSeq(userScope) !== contentSeqBefore ||
                    draftSeqRef.current !== bgDraftSeqBefore
                  ) {
                    return;
                  }
                  const [latestOutbox, latestPlans, persistedDraftDirty] = await Promise.all([
                    listOutbox(userScope),
                    listPlans(userScope),
                    getUnconfirmedDraftDirty(userScope),
                  ]);
                  if (
                    isBgAccountStale() ||
                    !isSyncWriteAllowed() ||
                    getWorkspaceContentSeq(userScope) !== contentSeqBefore ||
                    draftSeqRef.current !== bgDraftSeqBefore
                  ) {
                    return;
                  }
                  const hasPendingAct = Boolean(
                    getCurrentPendingActivationEnqueue(user.id, userScope, activeEpoch)
                  );
                  if (hasPendingAct || latestOutbox.some((e) => e.status === 'dead_letter')) {
                    cloudBackupVerifiedRef.current = false;
                    syncBadgeStateRef.current = 'sync_failed';
                    setSyncBadgeState('sync_failed');
                  } else if (latestOutbox.some((e) => e.status === 'pending')) {
                    cloudBackupVerifiedRef.current = false;
                    syncBadgeStateRef.current = 'pending_sync';
                    setSyncBadgeState('pending_sync');
                  } else if (
                    unconfirmedDraftDirtyRef.current ||
                    persistedDraftDirty ||
                    (res.state === 'backed_up' &&
                      pending.every((e) => e.opType === 'upsert_profile') &&
                      latestPlans.some((p) => p.syncVersion === 0))
                  ) {
                    cloudBackupVerifiedRef.current = false;
                    syncBadgeStateRef.current = 'local_only';
                    setSyncBadgeState('local_only');
                  } else {
                    cloudBackupVerifiedRef.current = true;
                    syncBadgeStateRef.current = 'backed_up';
                    setSyncBadgeState('backed_up');
                  }
                });
              } else if (res.state === 'sync_failed') {
                cloudBackupVerifiedRef.current = false;
                syncBadgeStateRef.current = 'sync_failed';
                setSyncBadgeState('sync_failed');
              } else if (res.state === 'paused_needs_reauth') {
                syncBadgeStateRef.current = 'paused_needs_reauth';
                setSyncBadgeState('paused_needs_reauth');
              } else if (res.state === 'paused_pro_lapsed') {
                syncBadgeStateRef.current = 'paused_pro_lapsed';
                setSyncBadgeState('paused_pro_lapsed');
                setTierStatus('pro_canceled');
              }
            });
          } else if (deadLetter.length > 0) {
            syncWriteGuardRef.current = 'allowed';
            verifiedRefreshSeqRef.current = seq;
            cloudBackupVerifiedRef.current = false;
            syncBadgeStateRef.current = 'sync_failed';
            setSyncBadgeState('sync_failed');
          } else {
            let hasPendingActivation = Boolean(
              getCurrentPendingActivationEnqueue(user.id, userScope, activeEpoch)
            );
            if (!hasPendingActivation) {
              const durableMarker = await getPendingActivationRecovery(userScope);
              if (isStale()) return null;
              if (durableMarker) {
                const [liveProfile, livePlans, liveOutbox] = await Promise.all([
                  getProfile(userScope),
                  listPlans(userScope),
                  listOutbox(userScope),
                ]);
                if (isStale()) return null;
                const matchedPlan = livePlans.find(
                  (p) => p.id === durableMarker.planId && p.status === 'active'
                );
                const alreadyQueued = liveOutbox.some(
                  (e) =>
                    e.opType === 'activate_plan' &&
                    e.status === 'pending' &&
                    e.payload.planId === durableMarker.planId
                );
                if (
                  !matchedPlan ||
                  !liveProfile ||
                  liveProfile.activePlanId !== durableMarker.planId ||
                  alreadyQueued
                ) {
                  await clearPendingActivationRecovery(
                    userScope,
                    durableMarker.planId
                  ).catch(() => undefined);
                  if (isStale()) return null;
                } else {
                  activationRecoveryRef.current = {
                    userId: user.id,
                    scope: userScope,
                    authEpoch: activeEpoch,
                    plan: matchedPlan,
                    profile: liveProfile,
                    prunedPlanIds: durableMarker.prunedPlanIds,
                    enqueueStatus: 'pending',
                    needsReload: false,
                  };
                  hasPendingActivation = true;
                }
              }
            }
            let nextBadge = hasPendingActivation
              ? 'sync_failed'
              : (resolution.syncState ?? 'local_only');
            if (
              nextBadge === 'backed_up' &&
              (unconfirmedDraftDirtyRef.current ||
                persistedDraftDirty ||
                (resolution.verifiedContentSeq !== undefined &&
                  getWorkspaceContentSeq(userScope) !== resolution.verifiedContentSeq))
            ) {
              nextBadge = 'local_only';
            }
            syncWriteGuardRef.current = 'allowed';
            verifiedRefreshSeqRef.current = seq;
            cloudBackupVerifiedRef.current = nextBadge === 'backed_up';
            syncBadgeStateRef.current = nextBadge;
            setSyncBadgeState(nextBadge);
          }
          if (landedOnAuth) {
            const updatedPlans = await listPlans(userScope);
            if (isStale()) return null;
            navigate(updatedPlans.some((p) => p.status === 'active') ? '/plan' : '/intake');
          }
          const activeRouteNow =
            typeof window !== 'undefined'
              ? normalizeRoutePath(window.location.pathname)
              : '/';
          if (activeRouteNow !== '/pro/success') {
            const replayEpoch = activeEpoch;
            const replayEntitlementEpoch = entitlementEpochRef.current;
            const replayUid = user.id;
            const replayScope = userScope;
            const isReplayStale = () =>
              authEpochRef.current !== replayEpoch ||
              entitlementEpochRef.current !== replayEntitlementEpoch ||
              userIdRef.current !== replayUid ||
              activeScopeRef.current !== replayScope;
            const canReplayDispatch = () =>
              !isReplayStale() &&
              (typeof navigator === 'undefined' || navigator.onLine) &&
              isAiGenerationAllowed();
            void replayInFlightIfPresent(replayUid, {
              canDispatch: canReplayDispatch,
              isStale: isReplayStale,
            }).then((res) => {
              if (res?.ok && !isReplayStale() && canReplayDispatch()) {
                void hydrateWorkspace(replayScope, replayEpoch, { isStale: isReplayStale }).then(
                  () => {
                    if (!isReplayStale() && canReplayDispatch()) {
                      navigate('/preview');
                    }
                  }
                );
              }
            });
          }
        } else if (resolution.kind === 'expired_pro') {
          const userScope: WorkspaceScope = `users/${user.id}`;
          entitlementSettledDeniedRef.current = true;
          entitlementEpochRef.current += 1;
          pendingRestoreConfirmRef.current = null;
          entitledRefreshSeqRef.current = null;
          verifiedRefreshSeqRef.current = null;
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncWriteGuardRef.current = 'unverified';
          }
          setTierStatus('pro_canceled');
          tierStatusRef.current = 'pro_canceled';
          setActiveScope(userScope);
          activeScopeRef.current = userScope;
          syncBadgeStateRef.current = 'paused_pro_lapsed';
          setSyncBadgeState('paused_pro_lapsed');
          const { loadedPlans } = await hydrateWorkspace(userScope, activeEpoch, { isStale });
          if (isStale()) return null;
          hasCompletedRefreshInEpochRef.current = true;
          latestSettledRefreshSeqRef.current = seq;
          entitledRefreshSeqRef.current = null;
          if (landedOnAuth) {
            navigate(loadedPlans.some((p) => p.status === 'active') ? '/plan' : '/intake');
          }
        } else {
          const userScope: WorkspaceScope = `users/${user.id}`;
          entitlementSettledDeniedRef.current = true;
          entitlementEpochRef.current += 1;
          pendingRestoreConfirmRef.current = null;
          entitledRefreshSeqRef.current = null;
          verifiedRefreshSeqRef.current = null;
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncWriteGuardRef.current = 'unverified';
          }
          setTierStatus('free');
          tierStatusRef.current = 'free';
          setActiveScope(userScope);
          activeScopeRef.current = userScope;
          syncBadgeStateRef.current = 'local_only';
          setSyncBadgeState('local_only');
          const { loadedPlans, loadedPreview } = await hydrateWorkspace(
            userScope,
            activeEpoch,
            { isStale }
          );
          if (isStale()) return null;
          hasCompletedRefreshInEpochRef.current = true;
          latestSettledRefreshSeqRef.current = seq;
          entitledRefreshSeqRef.current = null;
          if (landedOnAuth) {
            if (loadedPlans.some((p) => p.status === 'active')) {
              navigate('/plan');
            } else if (loadedPreview) {
              navigate('/preview');
            } else {
              navigate('/intake');
            }
          }
        }

        return resolution;
      } catch (err) {
        const isCatchStale = () =>
          authEpochRef.current !== activeEpoch ||
          refreshSeqRef.current !== seq ||
          userIdRef.current !== expectedUserId;
        if (!isCatchStale()) {
          if (
            expectedUserId &&
            (err instanceof CloudSnapshotError ||
              err instanceof CloudRestoreValidationError ||
              err instanceof CloudRestoreBlockedError)
          ) {
            const userScope: WorkspaceScope = `users/${expectedUserId}`;
            const localState = await captureAccountWorkspaceState(userScope).catch(
              () => null
            );
            if (
              !isCatchStale() &&
              localState &&
              (hasMeaningfulLocalData(localState) || workspaceStatusRef.current === 'ready')
            ) {
              await hydrateWorkspace(userScope, activeEpoch, { isStale: isCatchStale }).catch(
                () => undefined
              );
              if (isCatchStale()) return null;
              const interrupted = wasInterruptedByOffline();
              needsOnlineReverifyRef.current = interrupted;
              inconclusiveEntitlementRef.current = true;
              hasCompletedRefreshInEpochRef.current = true;
              latestSettledRefreshSeqRef.current = seq;
              entitledRefreshSeqRef.current = null;
              if (syncWriteGuardRef.current === 'conflict_blocked') {
                const conflictBadge: SyncBadgeState =
                  err instanceof CloudSnapshotError && err.kind === 'auth'
                    ? 'paused_needs_reauth'
                    : err instanceof CloudSnapshotError && err.kind === 'permission'
                      ? 'paused_pro_lapsed'
                      : 'conflict_local_cloud';
                syncBadgeStateRef.current = conflictBadge;
                setSyncBadgeState(conflictBadge);
              } else if (err instanceof CloudSnapshotError && err.kind === 'auth') {
                syncWriteGuardRef.current = 'unverified';
                syncBadgeStateRef.current = 'paused_needs_reauth';
                setSyncBadgeState('paused_needs_reauth');
              } else if (err instanceof CloudSnapshotError && err.kind === 'permission') {
                syncWriteGuardRef.current = 'unverified';
                syncBadgeStateRef.current = 'paused_pro_lapsed';
                setSyncBadgeState('paused_pro_lapsed');
              } else {
                syncWriteGuardRef.current = 'unverified';
                const nextBadge: SyncBadgeState = localState.outboxRows.some(
                  (e) => e.status === 'pending'
                )
                  ? 'pending_sync'
                  : localState.outboxRows.some((e) => e.status === 'dead_letter')
                    ? 'sync_failed'
                    : 'local_only';
                syncBadgeStateRef.current = nextBadge;
                setSyncBadgeState(nextBadge);
              }
              return null;
            }
          }
          if (!isCatchStale()) {
            const interrupted = wasInterruptedByOffline();
            needsOnlineReverifyRef.current = interrupted;
            inconclusiveEntitlementRef.current = true;
            hasCompletedRefreshInEpochRef.current = true;
            latestSettledRefreshSeqRef.current = seq;
            entitledRefreshSeqRef.current = null;
            if (workspaceStatusRef.current !== 'ready') {
              workspaceStatusRef.current = 'error';
              setWorkspaceStatus('error');
              setWorkspaceError(WORKSPACE_LOAD_ERROR_MESSAGE);
            }
          }
        }
        return null;
      } finally {
        if (authEpochRef.current === activeEpoch && refreshSeqRef.current === seq) {
          setReady(true);
        }
      }
    },
    [
      beginAccountTransition,
      getCurrentPendingActivationEnqueue,
      hydrateWorkspace,
      isAiGenerationAllowed,
      isSyncWriteAllowed,
      navigate,
      subscriptionMode,
      billingConfig,
    ]
  );
  refreshBillingRef.current = async (reconcile) => {
    const result = await refreshProStatus({ reconcile });
    return result?.kind === 'ready' && evaluateLiveCandidateDecision()?.allowed === true;
  };

  const applyCommittedRestoreSyncState = useCallback(
    async (
      scope: WorkspaceScope,
      commitRefreshSeq: number,
      expectedEpoch: number,
      expectedUid: string
    ) => {
      if (
        authEpochRef.current !== expectedEpoch ||
        userIdRef.current !== expectedUid ||
        activeScopeRef.current !== scope
      ) {
        return;
      }
      if (latestSettledRefreshSeqRef.current > commitRefreshSeq) {
        return;
      }
      const hasCurrentVerifiedEntitlement =
        tierStatusRef.current === 'pro_active' &&
        entitledRefreshSeqRef.current !== null &&
        entitledRefreshSeqRef.current === refreshSeqRef.current;
      if (hasCurrentVerifiedEntitlement) {
        syncWriteGuardRef.current = 'allowed';
        verifiedRefreshSeqRef.current = entitledRefreshSeqRef.current;
        cloudBackupVerifiedRef.current = true;
        syncBadgeStateRef.current = 'backed_up';
        setSyncBadgeState('backed_up');
        return;
      }
      if (syncWriteGuardRef.current === 'conflict_blocked') {
        syncWriteGuardRef.current = 'unverified';
      }
      verifiedRefreshSeqRef.current = null;
      cloudBackupVerifiedRef.current = false;
      if (
        tierStatusRef.current === 'pro_canceled' ||
        syncBadgeStateRef.current === 'paused_pro_lapsed'
      ) {
        syncBadgeStateRef.current = 'paused_pro_lapsed';
        setSyncBadgeState('paused_pro_lapsed');
        return;
      }
      if (syncBadgeStateRef.current === 'paused_needs_reauth') {
        return;
      }
      const rows = await listOutbox(scope);
      if (
        authEpochRef.current !== expectedEpoch ||
        userIdRef.current !== expectedUid ||
        activeScopeRef.current !== scope ||
        latestSettledRefreshSeqRef.current > commitRefreshSeq
      ) {
        return;
      }
      const nextBadge: SyncBadgeState = rows.some((r) => r.status === 'dead_letter')
        ? 'sync_failed'
        : 'local_only';
      syncBadgeStateRef.current = nextBadge;
      setSyncBadgeState(nextBadge);
    },
    []
  );

  const retryWorkspaceLoad = useCallback(async () => {
    const recovery = activationRecoveryRef.current;
    if (
      recovery &&
      recovery.needsReload &&
      userIdRef.current === recovery.userId &&
      activeScopeRef.current === recovery.scope &&
      authEpochRef.current === recovery.authEpoch
    ) {
      const { userId: uid, scope, authEpoch: epoch, plan } = recovery;
      const existingRetry = activeLocalActivationRetryRef.current;
      if (
        existingRetry &&
        existingRetry.userId === uid &&
        existingRetry.scope === scope &&
        existingRetry.authEpoch === epoch &&
        existingRetry.planId === plan.id
      ) {
        return existingRetry.promise;
      }
      const opId = ++localActivationRetryOpSeqRef.current;
      const isRetryCurrent = () =>
        activeLocalActivationRetryRef.current?.opId === opId &&
        authEpochRef.current === epoch &&
        userIdRef.current === uid &&
        activeScopeRef.current === scope;
      const retryPromise = (async () => {
        workspaceStatusRef.current = 'loading';
        setWorkspaceStatus('loading');
        setWorkspaceError(null);
        try {
          await hydrateWorkspace(scope, epoch);
        } catch {
          if (isRetryCurrent()) {
            workspaceStatusRef.current = 'error';
            setWorkspaceStatus('error');
            setWorkspaceError(LOCAL_ACTIVATION_RELOAD_ERROR_MESSAGE);
          }
          return;
        }
        if (!isRetryCurrent()) {
          return;
        }
        let newlyEnqueued = false;
        if (recovery.enqueueStatus === 'pending' && isSyncWriteAllowed()) {
          const enqueueResult = await ensurePendingActivationEnqueued(uid, scope, epoch);
          if (enqueueResult === 'enqueued') {
            newlyEnqueued = true;
          }
        }
        if (!isRetryCurrent()) {
          return;
        }
        if (activationRecoveryRef.current === recovery) {
          recovery.needsReload = false;
          if (recovery.enqueueStatus === 'enqueued') {
            activationRecoveryRef.current = null;
          }
        }
        if (newlyEnqueued && isSyncWriteAllowed()) {
          syncBadgeStateRef.current = 'pending_sync';
          setSyncBadgeState('pending_sync');
          void syncNow();
        }
        navigate('/plan');
      })().finally(() => {
        if (activeLocalActivationRetryRef.current?.opId === opId) {
          activeLocalActivationRetryRef.current = null;
        }
      });
      activeLocalActivationRetryRef.current = {
        opId,
        userId: uid,
        scope,
        authEpoch: epoch,
        planId: plan.id,
        promise: retryPromise,
      };
      return retryPromise;
    }
    const pendingEnqueue =
      userIdRef.current && activeScopeRef.current
        ? getCurrentPendingActivationEnqueue(
            userIdRef.current,
            activeScopeRef.current,
            authEpochRef.current
          )
        : null;
    if (!pendingPostCommitReloadRef.current && pendingEnqueue && isSyncWriteAllowed()) {
      const enqueueResult = await ensurePendingActivationEnqueued(
        pendingEnqueue.userId,
        pendingEnqueue.scope,
        pendingEnqueue.authEpoch
      );
      if (enqueueResult === 'enqueued') {
        await syncNow();
      }
      return;
    }
    if (
      pendingPostCommitReloadRef.current &&
      userIdRef.current &&
      activeScopeRef.current
    ) {
      const uid = userIdRef.current;
      const scope = activeScopeRef.current;
      const epoch = authEpochRef.current;
      const commitSeq = pendingPostCommitReloadSeqRef.current ?? refreshSeqRef.current;
      workspaceStatusRef.current = 'loading';
      setWorkspaceStatus('loading');
      setWorkspaceError(null);
      try {
        await hydrateWorkspace(scope, epoch);
        if (authEpochRef.current === epoch && userIdRef.current === uid) {
          pendingPostCommitReloadRef.current = false;
          pendingPostCommitReloadSeqRef.current = null;
          await applyCommittedRestoreSyncState(scope, commitSeq, epoch, uid);
        }
      } catch {
        if (authEpochRef.current === epoch && userIdRef.current === uid) {
          workspaceStatusRef.current = 'error';
          setWorkspaceStatus('error');
          setWorkspaceError(POST_COMMIT_RELOAD_ERROR_MESSAGE);
        }
      }
      return;
    }
    if (workspaceStatusRef.current === 'error') {
      workspaceStatusRef.current = 'loading';
      setWorkspaceStatus('loading');
      setWorkspaceError(null);
    }
    await refreshProStatus();
  }, [
    applyCommittedRestoreSyncState,
    ensurePendingActivationEnqueued,
    getCurrentPendingActivationEnqueue,
    hydrateWorkspace,
    isSyncWriteAllowed,
    navigate,
    refreshProStatus,
    syncNow,
  ]);

  const resolveMerge = useCallback(
    async (choice: 'keep_cloud' | 'keep_local') => {
      const uid = userIdRef.current;
      const epoch = authEpochRef.current;
      if (!uid || !mergeState) return;
      const isStale = () => authEpochRef.current !== epoch || userIdRef.current !== uid;
      await applyMergeChoice(uid, choice, undefined, mergeState.source, { isStale });
      if (isStale()) return;
      setMergeState(null);
      const userScope: WorkspaceScope = `users/${uid}`;
      setActiveScope(userScope);
      activeScopeRef.current = userScope;
      setTierStatus('pro_active');
      tierStatusRef.current = 'pro_active';
      const allOutbox = await listOutbox(userScope);
      if (authEpochRef.current !== epoch || userIdRef.current !== uid) return;
      const pending = allOutbox.filter((e) => e.status === 'pending');
      const deadLetter = allOutbox.filter((e) => e.status === 'dead_letter');
      const hasPendingAct = Boolean(getCurrentPendingActivationEnqueue(uid, userScope, epoch));
      const nextBadge: SyncBadgeState =
        pending.length > 0
          ? 'pending_sync'
          : deadLetter.length > 0 || hasPendingAct
            ? 'sync_failed'
            : choice === 'keep_cloud'
              ? 'backed_up'
              : 'local_only';
      cloudBackupVerifiedRef.current = nextBadge === 'backed_up';
      syncBadgeStateRef.current = nextBadge;
      setSyncBadgeState(nextBadge);
      await hydrateWorkspace(userScope, epoch);
      if (authEpochRef.current !== epoch || userIdRef.current !== uid) return;
      navigate('/plan');
    },
    [getCurrentPendingActivationEnqueue, hydrateWorkspace, mergeState, navigate]
  );

  const cancelMerge = useCallback(() => {
    setMergeState(null);
    navigate('/');
  }, [navigate]);

  const hydrateUserPreview = useCallback(async () => {
    if (!activeScope) return;
    await hydrateWorkspace(activeScope);
  }, [activeScope, hydrateWorkspace]);

  const cancelPendingRestore = useCallback(() => {
    restoreEpochRef.current += 1;
    activeRestoreOpIdRef.current = null;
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
      if (activeRestoreOpIdRef.current !== null) {
        return {
          status: 'blocked',
          reason: 'in_progress',
          message: 'A cloud restore is already in progress. Please wait.',
        };
      }
      if (entitlementInvalidRef.current || entitlementSettledDeniedRef.current) {
        return {
          status: 'failed',
          message:
            'An active Pro subscription is required to access your cloud backup. Your local data was kept.',
        };
      }
      const candAtStart = evaluateLiveCandidateDecision(uid);
      if (candAtStart && (!candAtStart.allowed || !candAtStart.canSyncCloud)) {
        return {
          status: 'failed',
          message:
            'An active subscription and online connection are required to restore from your cloud backup. Your local data was kept.',
        };
      }

      const opId = ++restoreOpSeqRef.current;
      activeRestoreOpIdRef.current = opId;
      const authEpoch = authEpochRef.current;
      const restoreEpoch = restoreEpochRef.current;
      const entitlementEpoch = entitlementEpochRef.current;
      const userScope: WorkspaceScope = `users/${uid}`;

      const isStale = () =>
        activeRestoreOpIdRef.current !== opId ||
        authEpochRef.current !== authEpoch ||
        restoreEpochRef.current !== restoreEpoch ||
        userIdRef.current !== uid ||
        activeScopeRef.current !== userScope;

      const isPreCommitStale = () => {
        const candNow = evaluateLiveCandidateDecision(uid);
        return (
          isStale() ||
          entitlementEpochRef.current !== entitlementEpoch ||
          Boolean(candNow && (!candNow.allowed || !candNow.canSyncCloud))
        );
      };

      const canceledResult: RestoreFromCloudResult = {
        status: 'blocked',
        reason: 'confirmation_invalid',
        message: 'Restore was canceled because your account changed.',
      };

      const finalizeCommittedRestore = async (
        commitRefreshSeq: number
      ): Promise<RestoreFromCloudResult> => {
        if (isStale()) {
          return {
            status: 'committed_account_changed',
            message: POST_COMMIT_ACCOUNT_CHANGED_MESSAGE,
          };
        }
        activationRecoveryRef.current = null;
        activeActivationEnqueueRef.current = null;
        try {
          await hydrateWorkspace(userScope, authEpoch, { isStale });
        } catch {
          if (isStale()) {
            return {
              status: 'committed_account_changed',
              message: POST_COMMIT_ACCOUNT_CHANGED_MESSAGE,
            };
          }
          pendingPostCommitReloadRef.current = true;
          pendingPostCommitReloadSeqRef.current = commitRefreshSeq;
          uiStateSeqRef.current += 1;
          setProfile(null);
          setPlans([]);
          setPendingPreviewState(null);
          if (
            tierStatusRef.current === 'pro_active' &&
            entitledRefreshSeqRef.current !== null &&
            entitledRefreshSeqRef.current === refreshSeqRef.current &&
            latestSettledRefreshSeqRef.current <= commitRefreshSeq
          ) {
            syncBadgeStateRef.current = 'backed_up';
            setSyncBadgeState('backed_up');
          }
          workspaceStatusRef.current = 'error';
          setWorkspaceStatus('error');
          setWorkspaceError(POST_COMMIT_RELOAD_ERROR_MESSAGE);
          return {
            status: 'committed_reload_failed',
            message: POST_COMMIT_RELOAD_ERROR_MESSAGE,
          };
        }
        if (isStale()) {
          return {
            status: 'committed_account_changed',
            message: POST_COMMIT_ACCOUNT_CHANGED_MESSAGE,
          };
        }
        pendingPostCommitReloadRef.current = false;
        pendingPostCommitReloadSeqRef.current = null;
        await applyCommittedRestoreSyncState(userScope, commitRefreshSeq, authEpoch, uid);
        if (isStale()) {
          return {
            status: 'committed_account_changed',
            message: POST_COMMIT_ACCOUNT_CHANGED_MESSAGE,
          };
        }
        return { status: 'restored' };
      };

      try {
        if (options?.confirmationToken !== undefined) {
          const pending = pendingRestoreConfirmRef.current;
          pendingRestoreConfirmRef.current = null;
          if (
            !pending ||
            pending.token !== options.confirmationToken ||
            pending.userId !== uid ||
            pending.authEpoch !== authEpoch ||
            pending.restoreEpoch !== restoreEpoch ||
            pending.entitlementEpoch !== entitlementEpoch
          ) {
            return {
              status: 'blocked',
              reason: 'confirmation_invalid',
              message:
                'That confirmation is no longer valid. Please check your cloud backup again.',
            };
          }

          const currentLocalRevision = await captureWorkspaceRevision(userScope);
          if (isPreCommitStale()) return canceledResult;
          if (!revisionsEqual(currentLocalRevision, pending.localRevision)) {
            return {
              status: 'blocked',
              reason: 'concurrent_local_edit',
              message:
                'Your local data changed after the prompt opened. Review the latest state before restoring.',
            };
          }

          const freshSnapshot = await fetchCloudWorkspaceSnapshot(uid);
          if (isPreCommitStale()) return canceledResult;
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
            isCanceled: isPreCommitStale,
          });
          return await finalizeCommittedRestore(refreshSeqRef.current);
        }

        pendingRestoreConfirmRef.current = null;
        const localRevision = await captureWorkspaceRevision(userScope);
        if (isPreCommitStale()) return canceledResult;
        const snapshot = await fetchCloudWorkspaceSnapshot(uid);
        if (isPreCommitStale()) return canceledResult;

        let committed = false;
        try {
          await restoreCloudWorkspace(uid, snapshot.profile, snapshot.plans, {
            expectedRevision: localRevision,
            isCanceled: isPreCommitStale,
          });
          committed = true;
        } catch (err) {
          if (isPreCommitStale()) return canceledResult;
          if (err instanceof CloudRestoreBlockedError) {
            if (
              err.reason === 'concurrent_local_edit' ||
              err.reason === 'operation_canceled'
            ) {
              return {
                status: 'blocked',
                reason:
                  err.reason === 'operation_canceled'
                    ? 'confirmation_invalid'
                    : 'concurrent_local_edit',
                message: err.message,
              };
            }
            const token = crypto.randomUUID();
            pendingRestoreConfirmRef.current = {
              token,
              userId: uid,
              authEpoch,
              restoreEpoch,
              entitlementEpoch,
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
        if (committed) {
          return await finalizeCommittedRestore(refreshSeqRef.current);
        }
        return canceledResult;
      } catch (err) {
        if (isStale()) return canceledResult;
        if (err instanceof CloudSnapshotError) {
          if (err.kind === 'auth') {
            syncBadgeStateRef.current = 'paused_needs_reauth';
            setSyncBadgeState('paused_needs_reauth');
            return {
              status: 'failed',
              message: 'Please sign in again to check your cloud backup. Your local data was kept.',
            };
          }
          if (err.kind === 'permission') {
            syncBadgeStateRef.current = 'paused_pro_lapsed';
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
        if (activeRestoreOpIdRef.current === opId) {
          activeRestoreOpIdRef.current = null;
        }
      }
    },
    [applyCommittedRestoreSyncState, evaluateLiveCandidateDecision, hydrateWorkspace]
  );

  const onSignedOutReset = useCallback(
    async (expectedUserId?: string, expectedEpoch?: number) => {
      if (expectedEpoch !== undefined && authEpochRef.current !== expectedEpoch) {
        return;
      }
      if (expectedUserId) {
        if (userIdRef.current !== null && userIdRef.current !== expectedUserId) {
          return;
        }
        const client = getSupabaseClient();
        if (client) {
          const { data } = await client.auth.getSession();
          if (expectedEpoch !== undefined && authEpochRef.current !== expectedEpoch) {
            return;
          }
          const sessionUser = data.session?.user;
          if (sessionUser && sessionUser.id !== expectedUserId) {
            beginAccountTransition(sessionUser);
            void refreshProStatus().catch(() => undefined);
            return;
          }
        }
        if (
          (expectedEpoch !== undefined && authEpochRef.current !== expectedEpoch) ||
          (userIdRef.current !== null && userIdRef.current !== expectedUserId)
        ) {
          return;
        }
      }
      clearPersistedOfflineEntitlement(expectedUserId ?? userIdRef.current);
      const epoch = beginAccountTransition(null);
      if (authEpochRef.current === epoch) {
        setReady(true);
        navigate('/');
      }
    },
    [beginAccountTransition, navigate, refreshProStatus]
  );

  const handleSignOut = useCallback(
    async (options?: { force?: boolean; syncFirst?: boolean }) => {
      const initiatingUid = userIdRef.current;
      const initiatingScope = activeScopeRef.current;
      const initiatingEpoch = authEpochRef.current;
      const isStale = () =>
        authEpochRef.current !== initiatingEpoch ||
        userIdRef.current !== initiatingUid ||
        activeScopeRef.current !== initiatingScope;
      const res = await signOutWithGuard(initiatingUid, {
        ...options,
        isStale,
        canSync: isSyncWriteAllowed,
      });
      if (!res.signedOut) {
        return res;
      }
      if (!isStale()) {
        await onSignedOutReset(initiatingUid ?? undefined, initiatingEpoch);
        return res;
      }
      if (userIdRef.current === null && authEpochRef.current === initiatingEpoch + 1) {
        navigate('/');
        return res;
      }
      return { signedOut: false };
    },
    [isSyncWriteAllowed, navigate, onSignedOutReset]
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
              event === 'SIGNED_OUT' ||
              ((event === 'SIGNED_IN' ||
                event === 'TOKEN_REFRESHED' ||
                event === 'USER_UPDATED') &&
                !isEligibleAccountSession(session))
            ) {
              refreshSeqRef.current += 1;
              clearPersistedOfflineEntitlement(userIdRef.current);
              const epoch = beginAccountTransition(null);
              if (active && authEpochRef.current === epoch) {
                setReady(true);
              }
              return;
            }
            if (
              (event === 'SIGNED_IN' ||
                event === 'TOKEN_REFRESHED' ||
                event === 'USER_UPDATED') &&
              nextUser?.id &&
              nextUser.id !== userIdRef.current
            ) {
              const epoch = beginAccountTransition(nextUser);
              void refreshProStatus()
                .catch(() => undefined)
                .finally(() => {
                  if (active && authEpochRef.current === epoch) {
                    setReady(true);
                  }
                });
            }
          })
        : null;

    const init = async () => {
      let bootScope: WorkspaceScope | null = null;
      let signedInUserId: string | null = null;
      let signedInEmail: string | null = null;
      const bootEpoch = authEpochRef.current;

      try {
        if (client) {
          const { data, error } = await client.auth.getSession();
          if (!active || authEpochRef.current !== bootEpoch) return;
          if (error) {
            throw error;
          }
          let bootSession = data.session;
          if (
            bootSession &&
            !isEligibleAccountSession(bootSession) &&
            typeof navigator !== 'undefined' &&
            navigator.onLine &&
            typeof client.auth.refreshSession === 'function'
          ) {
            const isExpiredCandidate =
              typeof bootSession.expires_at === 'number' &&
              bootSession.expires_at > 0 &&
              bootSession.expires_at * 1000 <= Date.now();
            if (isExpiredCandidate) {
              const refreshed = await client.auth.refreshSession().catch(() => null);
              if (!active || authEpochRef.current !== bootEpoch) return;
              bootSession = refreshed?.data?.session ?? null;
            }
          }
          if (bootSession?.user && isEligibleAccountSession(bootSession)) {
            signedInUserId = bootSession.user.id;
            signedInEmail = bootSession.user.email ?? null;
            bootScope = `users/${signedInUserId}`;
            const bootDraftSeq = draftSeqRef.current;
            const bootDirty = await getUnconfirmedDraftDirty(bootScope);
            if (!active || authEpochRef.current !== bootEpoch) return;
            if (draftSeqRef.current === bootDraftSeq) {
              unconfirmedDraftDirtyRef.current = bootDirty;
            }
            userIdRef.current = signedInUserId;
            activeScopeRef.current = bootScope;
            workspaceStatusRef.current = 'loading';
            setTierStatus('free');
            tierStatusRef.current = 'free';
            setUserId(signedInUserId);
            setUserEmail(signedInEmail);
            setActiveScope(bootScope);
            setWorkspaceStatus('loading');
            setWorkspaceError(null);

            const outboxRows = await listOutbox(bootScope);
            if (!active || authEpochRef.current !== bootEpoch) return;
            const bootBadge: SyncBadgeState = outboxRows.some((e) => e.status === 'pending')
              ? 'pending_sync'
              : outboxRows.some((e) => e.status === 'dead_letter')
                ? 'sync_failed'
                : 'local_only';
            syncBadgeStateRef.current = bootBadge;
            setSyncBadgeState(bootBadge);
          }
        }

        if (!bootScope) {
          setReady(true);
          return;
        }

        const hydrated = await hydrateWorkspace(bootScope, bootEpoch);
        const { loadedPlans, loadedPreview, loadedInFlight } = hydrated;
        if (!active || authEpochRef.current !== bootEpoch) return;

        const requestedPath =
          typeof window !== 'undefined' ? normalizeRoutePath(window.location.pathname) : '/';

        if (requestedPath === '/') {
          if (loadedInFlight) {
            navigate('/pro');
          } else if (loadedPreview) {
            navigate('/preview');
          } else if (loadedPlans.some((p) => p.status === 'active')) {
            navigate('/plan');
          } else {
            navigate('/intake');
          }
        }
        setReady(true);

        if (signedInUserId && requestedPath !== '/pro/success') {
          void refreshProStatus();
        }
      } catch {
        if (!active || authEpochRef.current !== bootEpoch) return;
        workspaceStatusRef.current = 'error';
        setWorkspaceStatus('error');
        setWorkspaceError(WORKSPACE_LOAD_ERROR_MESSAGE);
        setReady(true);
      }
    };

    void init();

    const handleOffline = () => {
      if (!userIdRef.current) return;
      offlineInterruptSeqRef.current += 1;
      if (
        inconclusiveEntitlementRef.current ||
        reconnectRefreshInFlightRef.current ||
        latestSettledRefreshSeqRef.current < refreshSeqRef.current
      ) {
        inconclusiveEntitlementRef.current = true;
        needsOnlineReverifyRef.current = true;
        reconnectRefreshInFlightRef.current = false;
        reconnectRefreshTokenRef.current += 1;
      }
    };

    const handleReconnect = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        const uid = userIdRef.current;
        if (uid && needsOnlineReverifyRef.current) {
          if (reconnectRefreshInFlightRef.current) {
            return;
          }
          const token = ++reconnectRefreshTokenRef.current;
          reconnectRefreshInFlightRef.current = true;
          const refreshEpoch = authEpochRef.current;
          void refreshProStatus().finally(() => {
            if (
              reconnectRefreshTokenRef.current === token &&
              authEpochRef.current === refreshEpoch
            ) {
              reconnectRefreshInFlightRef.current = false;
            }
          });
          return;
        }
        void syncNow();
        const epoch = authEpochRef.current;
        if (
          uid &&
          tierStatusRef.current === 'pro_active' &&
          !entitlementInvalidRef.current &&
          entitledRefreshSeqRef.current !== null &&
          entitledRefreshSeqRef.current === refreshSeqRef.current
        ) {
          const scope: WorkspaceScope = `users/${uid}`;
          const replayEntitlementEpoch = entitlementEpochRef.current;
          const isReplayStale = () =>
            !active ||
            authEpochRef.current !== epoch ||
            entitlementEpochRef.current !== replayEntitlementEpoch ||
            userIdRef.current !== uid ||
            activeScopeRef.current !== scope;
          const canReplayDispatch = () =>
            !isReplayStale() &&
            (typeof navigator === 'undefined' || navigator.onLine) &&
            isAiGenerationAllowed();
          void replayInFlightIfPresent(uid, {
            canDispatch: canReplayDispatch,
            isStale: isReplayStale,
          }).then((res) => {
            if (res?.ok && !isReplayStale() && canReplayDispatch()) {
              void hydrateWorkspace(scope, epoch, { isStale: isReplayStale }).then(() => {
                if (!isReplayStale() && canReplayDispatch()) {
                  navigate('/preview');
                }
              });
            }
          });
        }
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('offline', handleOffline);
      window.addEventListener('online', handleReconnect);
      document.addEventListener('visibilitychange', handleReconnect);
    }

    return () => {
      active = false;
      authSub?.data.subscription.unsubscribe();
      unbindRefresh();
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', handleOffline);
        window.removeEventListener('online', handleReconnect);
        document.removeEventListener('visibilitychange', handleReconnect);
      }
    };
  }, [beginAccountTransition, hydrateWorkspace, isAiGenerationAllowed, navigate, refreshProStatus, syncNow]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      setCheckoutReturnSessionId(readCheckoutReturnSessionId());
      setCurrentPath(normalizeRoutePath(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const isWorkspaceMutationAllowed = useCallback(
    (expectedScope?: WorkspaceScope) => {
      if (expectedScope && activeScopeRef.current !== expectedScope) {
        return false;
      }
      const cand = evaluateLiveCandidateDecision();
      if (cand && !cand.allowed) {
        return false;
      }
      return Boolean(userIdRef.current && activeScopeRef.current);
    },
    [evaluateLiveCandidateDecision]
  );

  const createProGenerationGuard = useCallback(
    (expectedUserId: string) => {
      const capturedEpoch = authEpochRef.current;
      const capturedEntitlementEpoch = entitlementEpochRef.current;
      const expectedScope: WorkspaceScope = `users/${expectedUserId}`;
      const isStale = () =>
        authEpochRef.current !== capturedEpoch ||
        entitlementEpochRef.current !== capturedEntitlementEpoch ||
        userIdRef.current !== expectedUserId ||
        activeScopeRef.current !== expectedScope;
      return {
        isStale,
        canDispatch: () => !isStale() && isAiGenerationAllowed(),
      };
    },
    [isAiGenerationAllowed]
  );

  const canEnqueueCloudWrite = useCallback(
    () => isSyncWriteAllowed(),
    [isSyncWriteAllowed]
  );

  const maybeFlushProfile = useCallback(
    async (updated: ProfileRecord) => {
      const uid = userIdRef.current;
      const scope = activeScopeRef.current;
      const epoch = authEpochRef.current;
      const verifiedSeq = verifiedRefreshSeqRef.current;
      if (canEnqueueCloudWrite() && uid && scope) {
        const pendingAct = getCurrentPendingActivationEnqueue(uid, scope, epoch);
        if (pendingAct) {
          pendingAct.profile = updated;
          const enqueueResult = await ensurePendingActivationEnqueued(uid, scope, epoch);
          if (
            authEpochRef.current !== epoch ||
            userIdRef.current !== uid ||
            activeScopeRef.current !== scope
          ) {
            return;
          }
          if (enqueueResult === 'failed' || enqueueResult === 'stale') {
            return;
          }
        }
        await enqueueProfileSync(uid, updated);
        if (
          authEpochRef.current !== epoch ||
          userIdRef.current !== uid ||
          activeScopeRef.current !== scope
        ) {
          return;
        }
        if (!canEnqueueCloudWrite() || verifiedRefreshSeqRef.current !== verifiedSeq) {
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncBadgeStateRef.current = 'pending_sync';
            setSyncBadgeState('pending_sync');
          }
          return;
        }
        syncBadgeStateRef.current = 'pending_sync';
        setSyncBadgeState('pending_sync');
        void syncNow();
      } else {
        cloudBackupVerifiedRef.current = false;
        if (syncBadgeStateRef.current === 'backed_up') {
          syncBadgeStateRef.current = 'local_only';
          setSyncBadgeState('local_only');
        }
      }
    },
    [
      canEnqueueCloudWrite,
      ensurePendingActivationEnqueued,
      getCurrentPendingActivationEnqueue,
      syncNow,
    ]
  );

  const saveDraftStep = useCallback(
    async (draft: Partial<Intake>) => {
      if (
        !isCurrentWorkspace(userId, activeScope, workspaceEpoch) ||
        !activeScope ||
        !isWorkspaceMutationAllowed(activeScope)
      ) {
        return;
      }
      const updated = await saveIntakeDraft(activeScope, draft);
      if (isCurrentWorkspace(userId, activeScope, workspaceEpoch)) {
        draftSeqRef.current += 1;
        unconfirmedDraftDirtyRef.current = true;
        cloudBackupVerifiedRef.current = false;
        if (syncBadgeStateRef.current === 'backed_up') {
          syncBadgeStateRef.current = 'local_only';
          setSyncBadgeState('local_only');
        }
        uiStateSeqRef.current += 1;
        setProfile(updated);
      }
    },
    [activeScope, isCurrentWorkspace, isWorkspaceMutationAllowed, userId, workspaceEpoch]
  );

  const completeIntake = useCallback(
    async (intake: Intake) => {
      if (
        !isCurrentWorkspace(userId, activeScope, workspaceEpoch) ||
        !activeScope ||
        !isWorkspaceMutationAllowed(activeScope)
      ) {
        return;
      }
      const updated = await saveConfirmedIntake(activeScope, intake);
      if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch)) return;
      unconfirmedDraftDirtyRef.current = false;
      uiStateSeqRef.current += 1;
      setProfile(updated);
      await maybeFlushProfile(updated);
      if (isCurrentWorkspace(userId, activeScope, workspaceEpoch)) {
        navigate(tierStatusRef.current === 'pro_active' ? '/pro' : '/generate');
      }
    },
    [
      activeScope,
      isCurrentWorkspace,
      isWorkspaceMutationAllowed,
      maybeFlushProfile,
      navigate,
      userId,
      workspaceEpoch,
    ]
  );

  const updateDisplayUnits = useCallback(
    async (displayUnits: DisplayUnits) => {
      if (
        !isCurrentWorkspace(userId, activeScope, workspaceEpoch) ||
        !activeScope ||
        !isWorkspaceMutationAllowed(activeScope)
      ) {
        return;
      }
      await saveDisplayUnits(activeScope, displayUnits);
      const { loadedProfile } = await hydrateWorkspace(activeScope, workspaceEpoch);
      if (isCurrentWorkspace(userId, activeScope, workspaceEpoch) && loadedProfile) {
        await maybeFlushProfile(loadedProfile);
      }
    },
    [
      activeScope,
      hydrateWorkspace,
      isCurrentWorkspace,
      isWorkspaceMutationAllowed,
      maybeFlushProfile,
      userId,
      workspaceEpoch,
    ]
  );

  const updateProgramStartDate = useCallback(
    async (dateStr: string) => {
      if (
        !isCurrentWorkspace(userId, activeScope, workspaceEpoch) ||
        !activeScope ||
        !isWorkspaceMutationAllowed(activeScope)
      ) {
        return;
      }
      const updated = await saveProgramStartDate(activeScope, dateStr);
      if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch)) return;
      uiStateSeqRef.current += 1;
      setProfile(updated);
      await maybeFlushProfile(updated);
    },
    [activeScope, isCurrentWorkspace, isWorkspaceMutationAllowed, maybeFlushProfile, userId, workspaceEpoch]
  );

  const updateLastSelectedSession = useCallback(
    async (planId: string, weekNumber: number, dayNumber: number) => {
      if (
        !isCurrentWorkspace(userId, activeScope, workspaceEpoch) ||
        !activeScope ||
        !isWorkspaceMutationAllowed(activeScope)
      ) {
        return;
      }
      const updated = await saveLastSelectedSession(
        activeScope,
        planId,
        weekNumber,
        dayNumber
      );
      if (isCurrentWorkspace(userId, activeScope, workspaceEpoch)) {
        uiStateSeqRef.current += 1;
        setProfile(updated);
      }
    },
    [activeScope, isCurrentWorkspace, isWorkspaceMutationAllowed, userId, workspaceEpoch]
  );

  const stagePreviewBlueprint = useCallback(
    async (blueprint: Blueprint, intake: Intake, origin: PlanOrigin) => {
      if (
        !isCurrentWorkspace(userId, activeScope, workspaceEpoch) ||
        !activeScope ||
        !isWorkspaceMutationAllowed(activeScope)
      ) {
        return;
      }
      const record: PendingPreviewRecord = {
        scope: activeScope,
        blueprint,
        intake,
        origin,
        createdAt: new Date().toISOString(),
      };
      await setPendingPreview(record);
      if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch)) return;
      uiStateSeqRef.current += 1;
      setPendingPreviewState(record);
      navigate('/preview');
    },
    [activeScope, isCurrentWorkspace, isWorkspaceMutationAllowed, navigate, userId, workspaceEpoch]
  );

  const discardPreview = useCallback(
    async (expectedPreview?: PendingPreviewRecord): Promise<boolean> => {
      const initiatingUid = userId;
      const initiatingScope = activeScope;
      const initiatingEpoch = workspaceEpoch;
      const target = expectedPreview ?? pendingPreview;
      if (
        !target ||
        !initiatingScope ||
        !isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch) ||
        !isWorkspaceMutationAllowed(initiatingScope) ||
        target.scope !== initiatingScope
      ) {
        return false;
      }
      const removed = await clearPendingPreviewIfMatches(initiatingScope, target);
      if (!isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch)) {
        return false;
      }
      if (!removed) {
        await hydrateWorkspace(initiatingScope, initiatingEpoch).catch(() => undefined);
        return false;
      }
      uiStateSeqRef.current += 1;
      setPendingPreviewState(null);
      navigate(tierStatusRef.current === 'pro_active' ? '/pro' : '/generate');
      return true;
    },
    [
      activeScope,
      hydrateWorkspace,
      isCurrentWorkspace,
      isWorkspaceMutationAllowed,
      navigate,
      pendingPreview,
      userId,
      workspaceEpoch,
    ]
  );

  const activatePendingPreview = useCallback(async () => {
    const initiatingUid = userId;
    const initiatingScope = activeScope;
    const initiatingEpoch = workspaceEpoch;
    const initiatingPreview = pendingPreview;
    if (
      !initiatingPreview ||
      !initiatingScope ||
      !isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch) ||
      !isWorkspaceMutationAllowed(initiatingScope) ||
      initiatingPreview.scope !== initiatingScope
    ) {
      return null;
    }
    const existingActive = activePreviewActivationRef.current;
    if (
      existingActive &&
      existingActive.authEpoch === authEpochRef.current &&
      existingActive.scope === initiatingScope
    ) {
      return null;
    }
    const opId = ++previewActivationOpSeqRef.current;
    const opAuthEpoch = authEpochRef.current;
    activePreviewActivationRef.current = {
      opId,
      authEpoch: opAuthEpoch,
      scope: initiatingScope,
    };
    try {
      const stamped = stampBlueprintToPlanDocument(
        initiatingPreview.blueprint,
        initiatingPreview.intake,
        initiatingPreview.origin
      );
      const outcome = await activatePendingPreviewAtomically(
        initiatingScope,
        initiatingPreview,
        stamped
      );
      if (!outcome.activated) {
        if (isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch)) {
          await hydrateWorkspace(initiatingScope, initiatingEpoch).catch(() => undefined);
        }
        return null;
      }
      const { plan, profile: committedProfile, prunedPlanIds } = outcome;
      if (!isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch)) return null;
      activationRecoveryRef.current = null;
      activeActivationEnqueueRef.current = null;
      void requestPersistentStorage();
      let enqueued = false;
      let enqueueFailed = false;
      const verifiedSeq = verifiedRefreshSeqRef.current;
      if (canEnqueueCloudWrite() && initiatingUid) {
        try {
          await enqueuePlanActivationSync(
            initiatingUid,
            committedProfile,
            plan,
            prunedPlanIds
          );
          enqueued = true;
        } catch {
          if (!isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch)) {
            return null;
          }
          enqueueFailed = true;
          activationRecoveryRef.current = {
            userId: initiatingUid,
            scope: initiatingScope,
            authEpoch: opAuthEpoch,
            plan,
            profile: committedProfile,
            prunedPlanIds,
            enqueueStatus: 'pending',
            needsReload: false,
          };
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncBadgeStateRef.current = 'sync_failed';
            setSyncBadgeState('sync_failed');
          }
        }
      }
      if (!isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch)) return null;
      try {
        await hydrateWorkspace(initiatingScope, initiatingEpoch);
      } catch {
        if (!isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch)) return null;
        const existingRecovery = activationRecoveryRef.current;
        if (
          existingRecovery &&
          existingRecovery.plan.id === plan.id &&
          existingRecovery.authEpoch === opAuthEpoch
        ) {
          existingRecovery.needsReload = true;
        } else {
          activationRecoveryRef.current = {
            userId: initiatingUid!,
            scope: initiatingScope,
            authEpoch: opAuthEpoch,
            plan,
            profile: committedProfile,
            prunedPlanIds,
            enqueueStatus: enqueued ? 'enqueued' : 'pending',
            needsReload: true,
          };
        }
        if (enqueued && syncWriteGuardRef.current !== 'conflict_blocked') {
          cloudBackupVerifiedRef.current = false;
          syncBadgeStateRef.current = 'pending_sync';
          setSyncBadgeState('pending_sync');
        } else if (enqueueFailed && syncWriteGuardRef.current !== 'conflict_blocked') {
          cloudBackupVerifiedRef.current = false;
          syncBadgeStateRef.current = 'sync_failed';
          setSyncBadgeState('sync_failed');
        }
        workspaceStatusRef.current = 'error';
        setWorkspaceStatus('error');
        setWorkspaceError(LOCAL_ACTIVATION_RELOAD_ERROR_MESSAGE);
        return plan;
      }
      if (!isCurrentWorkspace(initiatingUid, initiatingScope, initiatingEpoch)) return null;
      const postHydrateRecovery = activationRecoveryRef.current;
      if (
        postHydrateRecovery &&
        postHydrateRecovery.plan.id === plan.id &&
        postHydrateRecovery.authEpoch === opAuthEpoch
      ) {
        postHydrateRecovery.needsReload = false;
        if (postHydrateRecovery.enqueueStatus === 'enqueued') {
          activationRecoveryRef.current = null;
        }
      }
      if (enqueued) {
        if (!canEnqueueCloudWrite() || verifiedRefreshSeqRef.current !== verifiedSeq) {
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncBadgeStateRef.current = 'pending_sync';
            setSyncBadgeState('pending_sync');
          }
          navigate('/plan');
          return plan;
        }
        syncBadgeStateRef.current = 'pending_sync';
        setSyncBadgeState('pending_sync');
        void syncNow();
      }
      navigate('/plan');
      return plan;
    } finally {
      if (activePreviewActivationRef.current?.opId === opId) {
        activePreviewActivationRef.current = null;
      }
    }
  }, [
    activeScope,
    canEnqueueCloudWrite,
    hydrateWorkspace,
    isCurrentWorkspace,
    isWorkspaceMutationAllowed,
    navigate,
    pendingPreview,
    syncNow,
    userId,
    workspaceEpoch,
  ]);

  const removeArchivedPlan = useCallback(
    async (planId: string) => {
      if (
        !isCurrentWorkspace(userId, activeScope, workspaceEpoch) ||
        !activeScope ||
        !isWorkspaceMutationAllowed(activeScope)
      ) {
        return;
      }
      const removed = await deleteArchivedPlan(activeScope, planId);
      if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch)) return;
      await hydrateWorkspace(activeScope, workspaceEpoch);
      if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch)) return;
      if (removed && canEnqueueCloudWrite() && userId) {
        const verifiedSeq = verifiedRefreshSeqRef.current;
        await enqueuePlanDeleteSync(userId, planId);
        if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch)) return;
        if (!canEnqueueCloudWrite() || verifiedRefreshSeqRef.current !== verifiedSeq) {
          cloudBackupVerifiedRef.current = false;
          if (syncWriteGuardRef.current !== 'conflict_blocked') {
            syncBadgeStateRef.current = 'pending_sync';
            setSyncBadgeState('pending_sync');
          }
          return;
        }
        syncBadgeStateRef.current = 'pending_sync';
        setSyncBadgeState('pending_sync');
        void syncNow();
      }
    },
    [
      activeScope,
      canEnqueueCloudWrite,
      hydrateWorkspace,
      isCurrentWorkspace,
      isWorkspaceMutationAllowed,
      syncNow,
      userId,
      workspaceEpoch,
    ]
  );

  const resetLocalWorkspace = useCallback(async () => {
    if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch) || !activeScope) return;
    await clearWorkspace(activeScope);
    if (!isCurrentWorkspace(userId, activeScope, workspaceEpoch)) return;
    activationRecoveryRef.current = null;
    activeActivationEnqueueRef.current = null;
    uiStateSeqRef.current += 1;
    setProfile(null);
    setPlans([]);
    setPendingPreviewState(null);
    navigate('/intake');
  }, [activeScope, isCurrentWorkspace, navigate, userId, workspaceEpoch]);

  const activePlan = plans.find((p) => p.status === 'active') ?? null;
  const archivedPlans = plans.filter((p) => p.status === 'archived');
  const candidateDecision = evaluateLiveCandidateDecision(userId);
  const candidateEntitlementState =
    candidateConfig?.enabled === true && candidateDecision
      ? {
          config: candidateConfig,
          decision: candidateDecision,
          remainingPlans: Number.isSafeInteger(candidateConfig.snapshot.aiPlansRemaining)
            ? Math.max(0, candidateConfig.snapshot.aiPlansRemaining)
            : 0,
        }
      : null;

  useEffect(() => {
    if (candidateConfig?.enabled !== true) return;
    const bump = () => setCandidateTick((n) => n + 1);
    const onVisibility = () => {
      bump();
    };
    window.addEventListener('online', bump);
    window.addEventListener('offline', bump);
    window.addEventListener('focus', bump);
    document.addEventListener('visibilitychange', onVisibility);

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (candidateDecision?.allowed) {
      const now = candidateConfig.nowMs();
      const isOffline =
        candidateConfig.isOffline?.() ??
        (typeof navigator !== 'undefined' ? !navigator.onLine : false);
      const accessRemaining =
        candidateConfig.snapshot.accessExpiresAtMs !== null &&
        Number.isFinite(candidateConfig.snapshot.accessExpiresAtMs)
          ? candidateConfig.snapshot.accessExpiresAtMs - now
          : Number.POSITIVE_INFINITY;
      const offlineRemaining =
        isOffline &&
        Number.isFinite(candidateConfig.snapshot.verifiedAtMs) &&
        Number.isFinite(candidateConfig.offer.offlineMaxValidityMs)
          ? candidateConfig.snapshot.verifiedAtMs +
            candidateConfig.offer.offlineMaxValidityMs -
            now
          : Number.POSITIVE_INFINITY;
      const nextRemaining = Math.min(accessRemaining, offlineRemaining);
      if (Number.isFinite(nextRemaining)) {
        const delayMs = Math.max(1, Math.min(nextRemaining + 2, 2_147_483_647));
        timer = setTimeout(bump, delayMs);
      }
    }

    return () => {
      window.removeEventListener('online', bump);
      window.removeEventListener('offline', bump);
      window.removeEventListener('focus', bump);
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [candidateConfig, candidateDecision]);

  return (
    <AppStoreContext.Provider
      value={{
        ready,
        currentPath,
        checkoutReturnSessionId,
        navigate,
        activeScope,
        workspaceEpoch,
        workspaceStatus,
        workspaceError,
        retryWorkspaceLoad,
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
        isAiGenerationAllowed,
        isWorkspaceMutationAllowed,
        createProGenerationGuard,
        candidateEntitlement: candidateEntitlementState,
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
