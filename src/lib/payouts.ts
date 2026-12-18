import { supabase, type Creator } from '@/lib/supabase';
import {
  FIXED_PLATFORMS,
  type CategoryKey,
  type PlatformConfig,
} from '@/lib/statistics';
import { platformRosterForModel } from '@/lib/platformStore';
import { safeTrim } from '@/lib/strings';
import { findModel } from '@/lib/modelMatch';

/* ---- 5-stage lifecycle ---- */

export const PAYOUT_STAGES = [
  'unrequested',
  'funds_processing',
  'ready_for_request',
  'payout_requested',
  'payment_issued',
] as const;

export type PayoutStage = (typeof PAYOUT_STAGES)[number];

export const STAGE_LABELS: Record<PayoutStage, string> = {
  unrequested: 'Unrequested',
  funds_processing: 'Funds Processing',
  ready_for_request: 'Ready for Request',
  payout_requested: 'Payout Requested',
  payment_issued: 'Payment Issued',
};

/* Back-compat alias for existing consumers (adminModelData, tracker). */
export const PAYOUT_STATUSES = PAYOUT_STAGES;

/* Legacy 4-stage labels found in old rows map to the closest new stage. */
function stageFromLegacy(status: unknown): PayoutStage {
  const value = safeTrim(status).toLowerCase();
  if (value.includes('issued')) return 'payment_issued';
  if (value.includes('requested')) return 'payout_requested';
  if (value.includes('ready')) return 'ready_for_request';
  if (value.includes('processing')) return 'funds_processing';
  return 'unrequested';
}

/* ---- dd/mm/yyyy date helpers ---- */

export function isoToDdMmYyyy(iso: string | null | undefined): string {
  const value = safeTrim(iso);
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return '';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function ddMmYyyyToIso(value: string | null | undefined): string {
  const trimmed = safeTrim(value);
  const match = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return '';
  return `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
}

export function todayDdMmYyyy(): string {
  return isoToDdMmYyyy(new Date().toISOString().slice(0, 10));
}

/* ---- Payout batch schema ---- */

export interface Payout {
  id: string;
  creator_id: string;
  platform: string;
  periodFrom: string; // dd/mm/yyyy
  periodTo: string; // dd/mm/yyyy
  grossAmount: number;
  modelSplitPct: number;
  netAmount: number;
  stage: PayoutStage;
  requestedAt: string; // dd/mm/yyyy
  issuedAt: string; // dd/mm/yyyy
  receiptId: string;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface PaymentConfig {
  creator_id: string;
  method: PayoutMethod;
  account_details: string;
  verified: boolean;
  routing_streaming: string;
  routing_off_platform: string;
  routing_subscription: string;
  updated_at: string;
}

export const PAYOUT_METHODS = ['Bank Wire / ACH', 'USDT', 'BTC', 'Paxum', 'Revolut', 'Revolut / Wise'] as const;
export type PayoutMethod = (typeof PAYOUT_METHODS)[number];

function normalizePayout(row: Record<string, unknown>): Payout {
  const stageRaw = safeTrim(row.stage);
  const stage = (PAYOUT_STAGES as readonly string[]).includes(stageRaw)
    ? (stageRaw as PayoutStage)
    : stageFromLegacy(safeTrim(row.status));
  const periodFrom = safeTrim(row.periodFrom);
  const periodTo = safeTrim(row.periodTo);
  return {
    id: safeTrim(row.id),
    creator_id: safeTrim(row.creator_id),
    platform: safeTrim(row.platform),
    periodFrom,
    periodTo: periodTo || periodFrom,
    grossAmount: Number(row.grossAmount) || 0,
    modelSplitPct: Number(row.modelSplitPct) || 0,
    netAmount: Number(row.netAmount) || Number(row.amount_usd) || 0,
    stage,
    requestedAt: safeTrim(row.requestedAt),
    issuedAt: safeTrim(row.issuedAt) || isoToDdMmYyyy(safeTrim(row.paid_at)),
    receiptId: safeTrim(row.receiptId) || safeTrim(row.proof_ref),
    archived: row.archived === true,
    created_at: safeTrim(row.created_at),
    updated_at: safeTrim(row.updated_at),
  };
}

export async function loadPayouts(): Promise<Payout[]> {
  const { data, error } = await supabase.from('payouts').select('*');
  if (error || !data) return [];
  return data.map(normalizePayout);
}

function nowIso(): string {
  return new Date().toISOString();
}

/* Writes a full batch row; stage transitions go through the dedicated
   helpers below so timestamps stay consistent. */
export async function upsertPayout(
  input: Pick<Payout, 'creator_id' | 'platform'> & Partial<Omit<Payout, 'creator_id' | 'platform'>>
): Promise<Payout | null> {
  const { data, error } = await supabase
    .from('payouts')
    .upsert(input, { onConflict: 'creator_id,platform' })
    .select()
    .single();
  if (error || !data) return null;
  return normalizePayout(data as Record<string, unknown>);
}

export async function setPayoutStage(
  creatorId: string,
  platform: string,
  stage: PayoutStage,
  extras: Partial<Payout> = {}
): Promise<Payout | null> {
  const patch: Partial<Payout> = { stage, ...extras };
  if (stage === 'payout_requested' && !extras.requestedAt) patch.requestedAt = todayDdMmYyyy();
  if (stage === 'unrequested') {
    patch.requestedAt = '';
    patch.issuedAt = '';
    patch.receiptId = '';
  }
  return upsertPayout({ creator_id: creatorId, platform, ...patch });
}

/* Model-side action: unlock happens at ready_for_request. */
export async function requestPayout(creatorId: string, platform: string): Promise<Payout | null> {
  return setPayoutStage(creatorId, platform, 'payout_requested');
}

/* Admin action from the Issue Payment modal: stamps receipt + issued date. */
export async function issuePayout(
  creatorId: string,
  platform: string,
  receiptId: string,
  issuedAt: string
): Promise<Payout | null> {
  return setPayoutStage(creatorId, platform, 'payment_issued', {
    receiptId: safeTrim(receiptId),
    issuedAt: safeTrim(issuedAt) || todayDdMmYyyy(),
  });
}

export async function archivePayout(
  creatorId: string,
  platform: string,
  archived: boolean
): Promise<Payout | null> {
  return upsertPayout({ creator_id: creatorId, platform, archived });
}

/* ---- Payment configs + shared payout method ---- */

export async function loadPaymentConfigs(): Promise<PaymentConfig[]> {
  const { data, error } = await supabase.from('payment_configs').select('*');
  if (error || !data) return [];
  return data as PaymentConfig[];
}

export async function upsertPaymentConfig(
  input: Pick<PaymentConfig, 'creator_id'> & Partial<Omit<PaymentConfig, 'creator_id' | 'updated_at'>>
): Promise<PaymentConfig | null> {
  const { data, error } = await supabase
    .from('payment_configs')
    .upsert({ ...input, updated_at: nowIso() }, { onConflict: 'creator_id' })
    .select()
    .single();
  if (error || !data) return null;
  return data as PaymentConfig;
}

/* ---- Platform catalog (unchanged behavior) ---- */

export function isPlaceholderPlatform(label: string): boolean {
  const trimmed = safeTrim(label);
  return trimmed === '' || /^option(al)?\s*\d+$/i.test(trimmed);
}

export function platformCatalog(config: PlatformConfig): { platform: string; category: CategoryKey }[] {
  return (Object.keys(FIXED_PLATFORMS) as CategoryKey[])
    .flatMap((category) => [
      ...FIXED_PLATFORMS[category].map((platform) => ({ platform, category })),
      ...config[category].map((slot) => ({ platform: slot.label, category })),
    ])
    .filter((entry) => !isPlaceholderPlatform(entry.platform));
}

export function scopedPlatformCatalog(
  config: PlatformConfig,
  creators: Creator[],
  entries: EntryLike[],
  modelKey: string
): { platform: string; category: CategoryKey }[] {
  const catalog = platformCatalog(config);
  const entryPlatforms = new Set(
    entries
      .filter((entry) => modelKey === 'all' || entry.creator_id === modelKey)
      .map((entry) => safeTrim(entry.platform))
      .filter((platform) => !isPlaceholderPlatform(platform))
  );
  const roster = new Set<string>();
  const rosterCreators = modelKey === 'all' ? creators : creators.filter((c) => c.id === modelKey);
  for (const creator of rosterCreators) {
    for (const entry of catalog) {
      if (platformRosterForModel(creator.id, entry.category).includes(entry.platform)) {
        roster.add(entry.platform);
      }
    }
  }
  return catalog.filter((entry) => roster.has(entry.platform) || entryPlatforms.has(entry.platform));
}

export function categoryOf(platform: string, config: PlatformConfig): CategoryKey {
  const found = platformCatalog(config).find((p) => p.platform === platform);
  return found ? found.category : 'streaming';
}

/* ---- Ledger: one row per creator + platform batch ---- */

export interface EntryLike {
  creator_id: string | null;
  model_name: string;
  platform: string;
  gross_usd: number | string;
  agency_pct: number | string;
  entry_date?: string; // ISO yyyy-mm-dd
}

export interface PayoutScope {
  creators: Creator[];
  entries: EntryLike[];
  payouts: Payout[];
  modelKey: string;
  platforms: string[];
  config: PlatformConfig;
}

export interface LedgerRow {
  creatorId: string | null;
  creator: Creator | null;
  platform: string;
  category: CategoryKey;
  periodFrom: string; // dd/mm/yyyy
  periodTo: string; // dd/mm/yyyy
  gross: number;
  modelSplitPct: number;
  net: number;
  stage: PayoutStage;
  requestedAt: string;
  issuedAt: string;
  receiptId: string;
  archived: boolean;
  payoutId: string | null;
}

export function periodBadge(row: Pick<LedgerRow, 'periodFrom' | 'periodTo'>): string {
  if (!row.periodFrom && !row.periodTo) return '';
  if (row.periodFrom === row.periodTo) return row.periodFrom;
  return `${row.periodFrom || '—'} – ${row.periodTo || '—'}`;
}

export function buildLedger(scope: PayoutScope): LedgerRow[] {
  const { creators, entries, payouts, modelKey, platforms, config } = scope;
  const catalog = new Map(platformCatalog(config).map((p) => [p.platform, p.category]));

  interface Batch {
    creatorId: string;
    gross: number;
    splitSum: number;
    splitCount: number;
    dates: string[];
  }
  const batches = new Map<string, Batch>();

  for (const entry of entries) {
    const creator =
      findModel({ id: entry.creator_id ?? undefined, name: entry.model_name }, creators) ?? null;
    if (!creator) continue;
    if (modelKey !== 'all' && creator.id !== modelKey) continue;
    const platform = safeTrim(entry.platform);
    if (isPlaceholderPlatform(platform)) continue;
    if (platforms.length > 0 && !platforms.includes(platform)) continue;
    const gross = Number(entry.gross_usd) || 0;
    const split = Number(entry.agency_pct) || 0;
    const date = safeTrim(entry.entry_date);
    const key = creator.id + '\u0000' + platform;
    const current = batches.get(key) ?? {
      creatorId: creator.id,
      gross: 0,
      splitSum: 0,
      splitCount: 0,
      dates: [],
    };
    current.gross += gross;
    current.splitSum += split;
    current.splitCount += 1;
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) current.dates.push(date);
    batches.set(key, current);
  }

  const rows: LedgerRow[] = [];
  for (const [key, batch] of batches) {
    const platform = key.split('\u0000')[1] ?? '';
    const creator = creators.find((c) => c.id === batch.creatorId) ?? null;
    const splitPct = batch.splitCount > 0 ? batch.splitSum / batch.splitCount : 0;
    const net = batch.gross * (1 - splitPct / 100);
    const dates = [...batch.dates].sort();
    /* Period auto-derives from the batch's earliest → latest entry date;
       a saved payout row may override it, and stage/receipt come from there. */
    const payout =
      payouts.find((p) => p.creator_id === batch.creatorId && p.platform === platform) ?? null;
    const periodFromIso = payout?.periodFrom ? ddMmYyyyToIso(payout.periodFrom) : dates[0] ?? '';
    const periodToIso = payout?.periodTo ? ddMmYyyyToIso(payout.periodTo) : dates[dates.length - 1] ?? '';
    rows.push({
      creatorId: batch.creatorId,
      creator,
      platform,
      category: catalog.get(platform) ?? 'streaming',
      periodFrom: payout?.periodFrom || isoToDdMmYyyy(periodFromIso),
      periodTo: payout?.periodTo || isoToDdMmYyyy(periodToIso),
      gross: batch.gross,
      modelSplitPct: splitPct,
      net,
      stage: payout?.stage ?? 'unrequested',
      requestedAt: payout?.requestedAt ?? '',
      issuedAt: payout?.issuedAt ?? '',
      receiptId: payout?.receiptId ?? '',
      archived: payout?.archived ?? false,
      payoutId: payout?.id ?? null,
    });
  }
  return rows.sort((a, b) => b.net - a.net || a.platform.localeCompare(b.platform));
}

export const STAGE_DOT_CLASS: Record<PayoutStage, string> = {
  unrequested: 'bg-[#555555]',
  funds_processing: 'bg-amber-400',
  ready_for_request: 'bg-sky-400',
  payout_requested: 'bg-[#FF1493]',
  payment_issued: 'bg-emerald-400',
};

export const STAGE_PILL_CLASS: Record<PayoutStage, string> = {
  unrequested: 'border-white/10 bg-black/40 text-[#888888]',
  funds_processing: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  ready_for_request: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  payout_requested: 'border-[#FF1493]/30 bg-[#FF1493]/10 text-[#FF1493]',
  payment_issued: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
};

export function withdrawalLabel(row: Pick<LedgerRow, 'stage'>): 'Pending' | 'Requested' | 'Issued' {
  if (row.stage === 'payment_issued') return 'Issued';
  if (row.stage === 'payout_requested') return 'Requested';
  return 'Pending';
}

export const WITHDRAWAL_PILL_CLASS: Record<string, string> = {
  Pending: 'border-white/10 bg-black/40 text-[#888888]',
  Requested: 'border-[#FF1493]/30 bg-[#FF1493]/10 text-[#FF1493]',
  Issued: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
};

export function stageLabel(stage: PayoutStage): string {
  return STAGE_LABELS[stage] ?? stage;
}
