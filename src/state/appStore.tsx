import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Blueprint, DisplayUnits, Intake } from '@block12/plan-schema';
import {
  stampBlueprintToPlanDocument,
  type PlanOrigin,
} from '../plans/planDocument.ts';
import {
  clearPendingPreview,
  clearWorkspace,
  deleteArchivedPlan,
  getInFlightGeneration,
  getPendingPreview,
  getProfile,
  listPlans,
  requestPersistentStorage,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveDisplayUnits,
  saveIntakeDraft,
  saveProgramStartDate,
  setPendingPreview,
  type PendingPreviewRecord,
  type ProfileRecord,
  type StoredPlanRecord,
  type WorkspaceScope,
} from '../services/localWorkspace.ts';

export type TierStatus = 'free';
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
  profile: ProfileRecord | null;
  plans: StoredPlanRecord[];
  activePlan: StoredPlanRecord | null;
  archivedPlans: StoredPlanRecord[];
  pendingPreview: PendingPreviewRecord | null;
  saveDraftStep: (draft: Partial<Intake>) => Promise<void>;
  completeIntake: (intake: Intake) => Promise<void>;
  updateDisplayUnits: (displayUnits: DisplayUnits) => Promise<void>;
  updateProgramStartDate: (dateStr: string) => Promise<void>;
  stagePreviewBlueprint: (
    blueprint: Blueprint,
    intake: Intake,
    origin: PlanOrigin
  ) => Promise<void>;
  discardPreview: () => Promise<void>;
  activatePendingPreview: () => Promise<StoredPlanRecord | null>;
  removeArchivedPlan: (planId: string) => Promise<void>;
  resetLocalWorkspace: () => Promise<void>;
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
  const [activeScope] = useState<WorkspaceScope>('guest');
  const [tierStatus] = useState<TierStatus>('free');
  const [syncBadgeState] = useState<SyncBadgeState>('local_only');
  const [profile, setProfile] = useState<ProfileRecord | null>(null);
  const [plans, setPlans] = useState<StoredPlanRecord[]>([]);
  const [pendingPreview, setPendingPreviewState] =
    useState<PendingPreviewRecord | null>(null);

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

  useEffect(() => {
    let active = true;
    const init = async () => {
      const { loadedProfile, loadedPlans, loadedPreview, loadedInFlight } =
        await hydrateWorkspace(activeScope);
      if (!active) return;

      const requestedPath =
        typeof window !== 'undefined' ? normalizeRoutePath(window.location.pathname) : '/';

      if (requestedPath === '/') {
        if (loadedInFlight) {
          navigate('/generate');
        } else if (loadedPreview) {
          navigate('/preview');
        } else if (loadedPlans.some((p) => p.status === 'active')) {
          navigate('/plan');
        } else if (loadedProfile?.intakeDraft) {
          navigate('/intake');
        }
      }
      setReady(true);
    };

    void init();
    return () => {
      active = false;
    };
  }, [activeScope, hydrateWorkspace, navigate]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      setCurrentPath(normalizeRoutePath(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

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
      navigate('/generate');
    },
    [activeScope, navigate]
  );

  const updateDisplayUnits = useCallback(
    async (displayUnits: DisplayUnits) => {
      await saveDisplayUnits(activeScope, displayUnits);
      await hydrateWorkspace(activeScope);
    },
    [activeScope, hydrateWorkspace]
  );

  const updateProgramStartDate = useCallback(
    async (dateStr: string) => {
      const updated = await saveProgramStartDate(activeScope, dateStr);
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
    navigate('/generate');
  }, [activeScope, navigate]);

  const activatePendingPreview = useCallback(async () => {
    if (!pendingPreview) return null;
    const stamped = stampBlueprintToPlanDocument(
      pendingPreview.blueprint,
      pendingPreview.intake,
      pendingPreview.origin
    );
    const { plan } = await saveAndActivatePlan(activeScope, stamped);
    await clearPendingPreview(activeScope);
    void requestPersistentStorage();
    await hydrateWorkspace(activeScope);
    navigate('/plan');
    return plan;
  }, [activeScope, hydrateWorkspace, navigate, pendingPreview]);

  const removeArchivedPlan = useCallback(
    async (planId: string) => {
      await deleteArchivedPlan(activeScope, planId);
      await hydrateWorkspace(activeScope);
    },
    [activeScope, hydrateWorkspace]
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
        profile,
        plans,
        activePlan,
        archivedPlans,
        pendingPreview,
        saveDraftStep,
        completeIntake,
        updateDisplayUnits,
        updateProgramStartDate,
        stagePreviewBlueprint,
        discardPreview,
        activatePendingPreview,
        removeArchivedPlan,
        resetLocalWorkspace,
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
