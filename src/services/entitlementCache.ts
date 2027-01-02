import { openDB, type IDBPDatabase } from 'idb';
import {
  isEntitledPhase,
  type CandidateOfferPolicy,
  type CandidateSubscriptionPhase,
} from './entitlementCandidate.ts';

export interface PersistedOfflineEntitlement {
  userId: string;
  phase: CandidateSubscriptionPhase;
  verifiedAtMs: number;
  maxObservedClockMs: number;
  accessExpiresAtMs: number;
  aiPlansRemaining: number;
  hasCustomer: boolean;
  offer: CandidateOfferPolicy;
}

const ENTITLEMENT_DB_NAME = 'block12_entitlement_cache';
const ENTITLEMENT_STORE_NAME = 'entitlements';
let entitlementDbPromise: Promise<IDBPDatabase> | null = null;

function getEntitlementDb(): Promise<IDBPDatabase> | null {
  if (typeof indexedDB === 'undefined') return null;
  if (!entitlementDbPromise) {
    entitlementDbPromise = openDB(ENTITLEMENT_DB_NAME, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(ENTITLEMENT_STORE_NAME)) {
          db.createObjectStore(ENTITLEMENT_STORE_NAME, { keyPath: 'userId' });
        }
      },
    });
  }
  return entitlementDbPromise;
}

function entitlementStorageKey(userId: string): string {
  return `block12:entitlement:users/${userId}`;
}

function getBrowserStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined' && typeof localStorage?.getItem === 'function') {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function isValidOfferPolicy(value: unknown): value is CandidateOfferPolicy {
  if (!value || typeof value !== 'object') return false;
  const o = value as CandidateOfferPolicy;
  return typeof o.offerId === 'string' && !!o.offerId.trim() &&
    typeof o.termsVersion === 'string' && !!o.termsVersion.trim() &&
    typeof o.currency === 'string' && /^[a-z]{3}$/.test(o.currency) &&
    (o.billingInterval === 'month' || o.billingInterval === 'year') &&
    Number.isSafeInteger(o.unitAmountCents) && o.unitAmountCents > 0 &&
    [o.trialAiAllowance, o.paidAiAllowance, o.offlineMaxValidityMs].every(
      n => Number.isSafeInteger(n) && n >= 0
    );
}

function validatePersistedRecord(
  parsed: unknown,
  userId: string
): PersistedOfflineEntitlement | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const r = parsed as Partial<PersistedOfflineEntitlement>;
  if (
    r.userId !== userId ||
    typeof r.phase !== 'string' ||
    !isEntitledPhase(r.phase) ||
    typeof r.verifiedAtMs !== 'number' ||
    !Number.isFinite(r.verifiedAtMs) ||
    typeof r.maxObservedClockMs !== 'number' ||
    !Number.isFinite(r.maxObservedClockMs) ||
    typeof r.accessExpiresAtMs !== 'number' ||
    !Number.isFinite(r.accessExpiresAtMs) ||
    typeof r.aiPlansRemaining !== 'number' ||
    !Number.isSafeInteger(r.aiPlansRemaining) ||
    r.aiPlansRemaining < 0 ||
    typeof r.hasCustomer !== 'boolean' ||
    !isValidOfferPolicy(r.offer)
  ) {
    return null;
  }
  return {
    userId: r.userId,
    phase: r.phase as CandidateSubscriptionPhase,
    verifiedAtMs: r.verifiedAtMs,
    maxObservedClockMs: r.maxObservedClockMs,
    accessExpiresAtMs: r.accessExpiresAtMs,
    aiPlansRemaining: r.aiPlansRemaining,
    hasCustomer: r.hasCustomer,
    offer: r.offer,
  };
}

export function savePersistedOfflineEntitlement(record: PersistedOfflineEntitlement): void {
  if (!record.userId.trim()) return;
  try {
    const storage = getBrowserStorage();
    if (storage) {
      storage.setItem(entitlementStorageKey(record.userId), JSON.stringify(record));
    }
  } catch {
    // IDB fallback below handles durability.
  }
  const dbP = getEntitlementDb();
  if (dbP) {
    void dbP
      .then((db) => db.put(ENTITLEMENT_STORE_NAME, record))
      .catch(() => undefined);
  }
}

export function clearPersistedOfflineEntitlement(userId: string | null | undefined): void {
  if (!userId?.trim()) return;
  try {
    const storage = getBrowserStorage();
    if (storage) {
      storage.removeItem(entitlementStorageKey(userId));
    }
  } catch {
    // Ignore
  }
  const dbP = getEntitlementDb();
  if (dbP) {
    void dbP
      .then((db) => db.delete(ENTITLEMENT_STORE_NAME, userId))
      .catch(() => undefined);
  }
}

export async function loadPersistedOfflineEntitlement(
  userId: string,
  nowMs: number = Date.now()
): Promise<PersistedOfflineEntitlement | null> {
  if (!userId.trim()) return null;
  let record: PersistedOfflineEntitlement | null = null;
  try {
    const raw = getBrowserStorage()?.getItem(entitlementStorageKey(userId));
    if (raw) record = validatePersistedRecord(JSON.parse(raw), userId);
  } catch {
    // IndexedDB can still hold a valid copy.
  }
  if (!record) {
    try {
      const db = await getEntitlementDb();
      if (!db) return null;
      record = validatePersistedRecord(await db.get(ENTITLEMENT_STORE_NAME, userId), userId);
    } catch {
      return null;
    }
  }
  if (record && Number.isFinite(nowMs) && nowMs > record.maxObservedClockMs) {
    record.maxObservedClockMs = nowMs;
    savePersistedOfflineEntitlement(record);
  }
  return record;
}
