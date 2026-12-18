import { useEffect, useMemo, useState } from 'react';
import { Archive, ArchiveRestore, BadgeCheck, FileDown, Loader as Loader2, PencilLine, Plus, Wallet, X } from 'lucide-react';
import { supabase, type Creator } from '@/lib/supabase';
import {
  loadEntries,
  loadPlatformConfig,
  type EntrySource,
  type PlatformConfig,
} from '@/lib/statistics';
import {
  PAYOUT_STAGES,
  STAGE_DOT_CLASS,
  STAGE_LABELS,
  STAGE_PILL_CLASS,
  WITHDRAWAL_PILL_CLASS,
  archivePayout,
  buildLedger,
  issuePayout,
  loadPaymentConfigs,
  loadPayouts,
  periodBadge,
  scopedPlatformCatalog,
  setPayoutStage,
  upsertPaymentConfig,
  withdrawalLabel,
  type LedgerRow,
  type PayoutStage,
  type PaymentConfig,
} from '@/lib/payouts';
import { writeKV } from '@/lib/snapshotStore';
import IssuePaymentModal from '@/components/payouts/IssuePaymentModal';
import PaymentConfigModal from '@/components/payouts/PaymentConfigModal';

const CATEGORY_LABEL: Record<EntrySource, string> = {
  streaming: 'Streaming App',
  off_platform: 'Off-Platform App',
  subscription: 'Subscription App',
};

const CATEGORY_TITLE: Record<EntrySource, string> = {
  streaming: 'All Streaming',
  off_platform: 'All Off-Platform',
  subscription: 'All Subscriptions',
};

function fmtUsd(value: number): string {
  return '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

interface IssueTarget {
  row: LedgerRow;
  creator: Creator;
}

export default function Payouts() {
  const [creators, setCreators] = useState<Creator[]>([]);
  const [entries, setEntries] = useState<Parameters<typeof buildLedger>[0]['entries']>([]);
  const [payouts, setPayouts] = useState<Parameters<typeof buildLedger>[0]['payouts']>([]);
  const [configs, setConfigs] = useState<PaymentConfig[]>([]);
  const [platformConfig, setPlatformConfig] = useState<PlatformConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const [modelKey, setModelKey] = useState('all');
  const [selectedPlatforms, setSelectedPlatforms] = useState<string[]>([]);
  const [platformScope, setPlatformScope] = useState<'all' | 'selected'>('all');
  const [tab, setTab] = useState<'active' | 'archived'>('active');

  const [issueTarget, setIssueTarget] = useState<IssueTarget | null>(null);
  const [editConfigTarget, setEditConfigTarget] = useState<Creator | null>(null);
  const [proofView, setProofView] = useState<LedgerRow | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [creatorsRes, entriesRes, payoutsRes, configsRes, configRes] = await Promise.all([
        supabase.from('creators').select('*').order('created_at', { ascending: true }),
        loadEntries(),
        loadPayouts(),
        loadPaymentConfigs(),
        loadPlatformConfig(),
      ]);
      if (cancelled) return;
      setCreators(creatorsRes.data ?? []);
      setEntries(entriesRes.entries);
      setLoadError(entriesRes.error);
      setPayouts(payoutsRes);
      setConfigs(configsRes);
      setPlatformConfig(configRes);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const catalog = useMemo(
    () => (platformConfig ? scopedPlatformCatalog(platformConfig, creators, entries, modelKey) : []),
    [platformConfig, creators, entries, modelKey]
  );

  const togglePlatform = (platform: string) =>
    setSelectedPlatforms((prev) =>
      prev.includes(platform) ? prev.filter((p) => p !== platform) : [...prev, platform]
    );

  const selectCategory = (category: EntrySource) => {
    const group = catalog.filter((p) => p.category === category).map((p) => p.platform);
    const allSelected = group.every((p) => selectedPlatforms.includes(p));
    setSelectedPlatforms((prev) =>
      allSelected
        ? prev.filter((p) => !group.includes(p))
        : Array.from(new Set([...prev, ...group]))
    );
  };

  /* Totals always count every payout, archived or not. */
  const ledgerRows = useMemo(() => {
    if (!platformConfig) return [];
    return buildLedger({ creators, entries, payouts, modelKey, platforms: selectedPlatforms, config: platformConfig });
  }, [creators, entries, payouts, modelKey, selectedPlatforms, platformConfig]);

  const activeRows = useMemo(
    () => ledgerRows.filter((row) => !row.archived),
    [ledgerRows]
  );

  const archivedRows = useMemo(
    () => ledgerRows.filter((row) => row.archived),
    [ledgerRows]
  );

  const totals = useMemo(() => {
    const gross = ledgerRows.reduce((sum, row) => sum + row.gross, 0);
    const net = ledgerRows.reduce((sum, row) => sum + row.net, 0);
    const issuedRows = ledgerRows.filter((row) => row.stage === 'payment_issued');
    const issued = issuedRows.reduce((sum, row) => sum + row.net, 0);
    return { gross, agency: gross - net, net, issued, remaining: net - issued };
  }, [ledgerRows]);

  const applySaved = (saved: Parameters<typeof buildLedger>[0]['payouts'][number] | null) => {
    if (!saved) return;
    setPayouts((prev) => {
      const without = prev.filter(
        (p) => !(p.creator_id === saved.creator_id && p.platform === saved.platform)
      );
      return [saved, ...without];
    });
  };

  const handleMarkProcessing = async (row: LedgerRow) => {
    if (!row.creatorId) return;
    applySaved(await setPayoutStage(row.creatorId, row.platform, 'funds_processing'));
  };

  const handleMarkReady = async (row: LedgerRow) => {
    if (!row.creatorId) return;
    applySaved(await setPayoutStage(row.creatorId, row.platform, 'ready_for_request'));
  };

  const handleArchive = async (row: LedgerRow) => {
    if (!row.creatorId) return;
    applySaved(await archivePayout(row.creatorId, row.platform, !row.archived));
  };

  const handleSaveConfig = async (input: {
    creator_id: string;
    method: PaymentConfig['method'];
    account_details: string;
    verified: boolean;
    routing_streaming: string;
    routing_off_platform: string;
    routing_subscription: string;
  }) => {
    /* One shared field: admin writes the same KV the model portal reads. */
    writeKV(`minicookies_settings_${input.creator_id}_payout_method`, {
      method: input.method,
      detail: input.account_details.trim(),
    });
    const saved = await upsertPaymentConfig(input);
    if (!saved) return false;
    setConfigs((prev) => {
      const without = prev.filter((c) => c.creator_id !== input.creator_id);
      return [saved, ...without];
    });
    return true;
  };

  if (loading || !platformConfig) {
    return (
      <div className="flex min-h-[400px] items-center justify-center rounded-2xl border border-white/10 bg-[#0A0A0A]">
        <Loader2 size={20} className="animate-spin text-[#888888]" />
      </div>
    );
  }

  const selectedCreator = modelKey === 'all' ? null : creators.find((c) => c.id === modelKey) ?? null;
  const visibleRows = tab === 'active' ? activeRows : archivedRows;
  const visibleBreakdown =
    platformScope === 'selected'
      ? visibleRows.filter((row) => selectedPlatforms.includes(row.platform))
      : visibleRows;

  const kpis = [
    { label: 'TOTAL GROSS', value: fmtUsd(totals.gross) },
    { label: 'AGENCY SHARE', value: fmtUsd(totals.agency) },
    { label: 'NET MODEL PAYOUT', value: fmtUsd(totals.net) },
    {
      label: 'ISSUED vs. REMAINING',
      value: fmtUsd(totals.issued) + ' / ' + fmtUsd(totals.remaining),
    },
  ];

  const stageAction = (row: LedgerRow) => {
    if (row.stage === 'unrequested') {
      return (
        <button
          onClick={() => handleMarkProcessing(row)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#FF1493]/50 bg-[#FF1493]/10 px-3 py-1.5 text-xs text-[#FF1493] transition-colors hover:bg-[#FF1493]/20"
        >
          Mark Processing
        </button>
      );
    }
    if (row.stage === 'funds_processing') {
      return (
        <button
          onClick={() => handleMarkReady(row)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#FF1493]/50 bg-[#FF1493]/10 px-3 py-1.5 text-xs text-[#FF1493] transition-colors hover:bg-[#FF1493]/20"
        >
          Mark Ready for Request
        </button>
      );
    }
    if (row.stage === 'ready_for_request') {
      return <span className="text-xs text-[#666666]">Awaiting Model Request</span>;
    }
    if (row.stage === 'payout_requested') {
      return (
        <button
          onClick={() => row.creator && setIssueTarget({ row, creator: row.creator })}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[#FF1493] px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90"
        >
          <Wallet size={12} />
          Issue Payment
        </button>
      );
    }
    return (
      <button
        onClick={() => handleArchive(row)}
        className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#111111] px-3 py-1.5 text-xs text-[#888888] transition-colors hover:border-[#FF1493]/50 hover:text-white"
      >
        <Archive size={12} />
        Archive
      </button>
    );
  };

  return (
    <div>
      <div className="mb-8">
        <h1 className="text-3xl font-semibold tracking-tight text-white">Payouts</h1>
        <p className="mt-2 text-sm text-[#888888]">Track creator payouts and payment runs.</p>
      </div>

      <div className="mb-6 flex gap-2">
        {(
          [
            { key: 'active' as const, label: 'Active' },
            { key: 'archived' as const, label: 'Archived' },
          ]
        ).map((option) => (
          <button
            key={option.key}
            onClick={() => setTab(option.key)}
            className={
              'rounded-full border px-5 py-2 text-xs transition-colors ' +
              (tab === option.key
                ? 'border-[#FF1493]/60 bg-[#FF1493]/15 text-[#FF1493]'
                : 'border-white/10 bg-black/40 text-[#888888] hover:border-white/25 hover:text-white')
            }
          >
            {option.label}
            {option.key === 'archived' && archivedRows.length > 0 && (
              <span className="ml-1.5 text-[10px] opacity-70">{archivedRows.length}</span>
            )}
          </button>
        ))}
      </div>

      {loadError && (
        <div className="mb-6 rounded-xl border border-red-400/30 bg-red-400/10 px-4 py-3 text-sm text-red-300">
          Could not load payout data. Please refresh the page.
        </div>
      )}

      <div className="rounded-2xl border border-white/10 bg-[#0A0A0A] p-6">
        <div>
          <h3 className="text-xs font-medium uppercase tracking-wide text-[#888888]">Model</h3>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              onClick={() => setModelKey('all')}
              className={
                'rounded-full border px-4 py-1.5 text-xs transition-colors ' +
                (modelKey === 'all'
                  ? 'border-[#FF1493]/60 bg-[#FF1493]/15 text-[#FF1493]'
                  : 'border-white/10 bg-black/40 text-[#888888] hover:border-white/25 hover:text-white')
              }
            >
              All Models (Total)
            </button>
            {creators.map((creator) => (
              <button
                key={creator.id}
                onClick={() => setModelKey(creator.id)}
                className={
                  'rounded-full border px-4 py-1.5 text-xs transition-colors ' +
                  (modelKey === creator.id
                    ? 'border-[#FF1493]/60 bg-[#FF1493]/15 text-[#FF1493]'
                    : 'border-white/10 bg-black/40 text-[#888888] hover:border-white/25 hover:text-white')
                }
              >
                {creator.display_name}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-6">
          <h3 className="text-xs font-medium uppercase tracking-wide text-[#888888]">App Platforms</h3>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              onClick={() => setSelectedPlatforms([])}
              className={
                'rounded-full border px-4 py-1.5 text-xs transition-colors ' +
                (selectedPlatforms.length === 0
                  ? 'border-[#FF1493]/60 bg-[#FF1493]/15 text-[#FF1493]'
                  : 'border-white/10 bg-black/40 text-[#888888] hover:border-white/25 hover:text-white')
              }
            >
              All Platforms
            </button>
            {(['streaming', 'off_platform', 'subscription'] as EntrySource[]).map((category) => {
              const group = catalog.filter((p) => p.category === category).map((p) => p.platform);
              const allSelected = group.length > 0 && group.every((p) => selectedPlatforms.includes(p));
              return (
                <button
                  key={category}
                  onClick={() => selectCategory(category)}
                  className={
                    'rounded-full border px-4 py-1.5 text-xs transition-colors ' +
                    (allSelected
                      ? 'border-[#FF1493]/60 bg-[#FF1493]/15 text-[#FF1493]'
                      : 'border-white/10 bg-black/40 text-[#888888] hover:border-white/25 hover:text-white')
                  }
                >
                  {CATEGORY_TITLE[category]}
                </button>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {catalog.map(({ platform, category }) => {
              const active = selectedPlatforms.includes(platform);
              return (
                <button
                  key={category + platform}
                  onClick={() => togglePlatform(platform)}
                  className={
                    'rounded-full border px-3 py-1.5 text-xs transition-colors ' +
                    (active
                      ? 'border-[#FF1493]/60 bg-[#FF1493]/15 text-[#FF1493]'
                      : 'border-white/10 bg-black/40 text-[#888888] hover:border-white/25 hover:text-white')
                  }
                >
                  <span className={'mr-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle ' + (
                    category === 'streaming'
                      ? 'bg-[#FF1493]'
                      : category === 'off_platform'
                        ? 'bg-sky-400'
                        : 'bg-emerald-400'
                  )} />
                  {platform}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {kpis.map((kpi) => (
          <div key={kpi.label} className="rounded-2xl border border-white/10 bg-[#0A0A0A] p-5">
            <p className="text-[11px] tracking-wide text-[#888888]">{kpi.label}</p>
            <p className="mt-3 text-2xl font-semibold text-white">{kpi.value}</p>
            {kpi.label === 'ISSUED vs. REMAINING' && (
              <p className="mt-2 text-xs text-[#666666]">
                {selectedCreator ? selectedCreator.display_name : 'All Models'} · net model payouts
              </p>
            )}
          </div>
        ))}
      </div>

      <div className="mt-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold tracking-tight text-white">PER-PLATFORM BREAKDOWN</h2>
          <div className="flex items-center gap-2">
            {(
              [
                { key: 'all' as const, label: 'All Platforms' },
                { key: 'selected' as const, label: 'Only Selected Platforms' },
              ]
            ).map((option) => (
              <button
                key={option.key}
                onClick={() => setPlatformScope(option.key)}
                className={
                  'rounded-full border px-4 py-1.5 text-xs transition-colors ' +
                  (platformScope === option.key
                    ? 'border-[#FF1493]/60 bg-[#FF1493]/15 text-[#FF1493]'
                    : 'border-white/10 bg-black/40 text-[#888888] hover:border-white/25 hover:text-white')
                }
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {visibleBreakdown.length === 0 ? (
          <div className="mt-4 flex min-h-[140px] items-center justify-center rounded-2xl border border-white/10 bg-[#0A0A0A]">
            <p className="text-sm text-[#666666]">
              {platformScope === 'selected'
                ? 'Select at least one platform in the filter bar'
                : 'No payout activity recorded yet'}
            </p>
          </div>
        ) : (
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {visibleBreakdown.map((row) => {
              const active = selectedPlatforms.includes(row.platform);
              return (
                <div
                  key={(row.creatorId ?? 'none') + '\u0000' + row.platform}
                  onClick={() => togglePlatform(row.platform)}
                  className={
                    'cursor-pointer rounded-2xl border p-5 transition-colors ' +
                    (active
                      ? 'border-[#FF1493]/60 bg-[#0A0A0A]'
                      : 'border-white/10 bg-[#0A0A0A] hover:border-white/25')
                  }
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-white">{row.platform}</p>
                      <p className="mt-0.5 text-xs text-[#888888]">
                        {row.creator ? row.creator.display_name : 'Unknown Model'} · {CATEGORY_LABEL[row.category]}
                      </p>
                    </div>
                    <span
                      className={
                        'inline-block rounded-full border px-3 py-1 text-[10px] ' + STAGE_PILL_CLASS[row.stage]
                      }
                    >
                      {STAGE_LABELS[row.stage]}
                    </span>
                  </div>

                  <div className="mt-3">
                    {periodBadge(row) && (
                      <span className="inline-block rounded-full border border-white/10 bg-[#111111] px-3 py-1 text-[10px] text-[#888888]">
                        {periodBadge(row)}
                      </span>
                    )}
                  </div>

                  <div className="mt-4 grid grid-cols-2 gap-3 text-xs text-[#888888]">
                    <span>
                      Gross <span className="text-white">{fmtUsd(row.gross)}</span>
                    </span>
                    <span>
                      Net Payout <span className="text-[#FF1493]">{fmtUsd(row.net)}</span>
                    </span>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
                    {stageAction(row)}
                    {row.receiptId && (
                      <button
                        onClick={() => setProofView(row)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-3 py-1.5 text-xs text-emerald-300 transition-colors hover:border-emerald-400/60"
                      >
                        <FileDown size={12} />
                        View Receipt
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="mt-10 rounded-2xl border border-white/10 bg-[#0A0A0A]">
        <div className="border-b border-white/10 px-6 py-4">
          <h2 className="text-lg font-semibold tracking-tight text-white">
            {tab === 'active' ? 'MANUAL PAYOUT CONTROL LEDGER' : 'ARCHIVED PAYOUT LEDGER'}
          </h2>
          <p className="mt-1 text-xs text-[#888888]">
            {selectedCreator ? selectedCreator.display_name : 'All Models'} ·{' '}
            {selectedPlatforms.length === 0 ? 'All Platforms' : selectedPlatforms.length + ' platform(s) selected'}
          </p>
        </div>

        {visibleRows.length === 0 ? (
          <div className="flex min-h-[160px] items-center justify-center">
            <p className="text-sm text-[#666666]">
              {tab === 'active' ? 'No payout line items recorded yet' : 'No archived payouts yet'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1080px] text-left text-sm">
              <thead>
                <tr className="border-b border-white/10 text-[10px] uppercase tracking-wide text-[#888888]">
                  <th className="px-6 py-3 font-medium">Creator</th>
                  <th className="px-4 py-3 font-medium">Platform</th>
                  <th className="px-4 py-3 font-medium">Period</th>
                  <th className="px-4 py-3 font-medium">Payout Amount</th>
                  <th className="px-4 py-3 font-medium">Withdrawal</th>
                  <th className="px-4 py-3 font-medium">Status Workflow</th>
                  <th className="px-6 py-3 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr
                    key={(row.creatorId ?? 'none') + '\u0000' + row.platform}
                    className="border-b border-white/5 last:border-0 hover:bg-white/[0.03]"
                  >
                    <td className="px-6 py-4">
                      {row.creator ? (
                        <>
                          <span className="text-white">{row.creator.display_name}</span>
                          <span className="ml-2 text-xs text-[#888888]">{row.creator.handle}</span>
                        </>
                      ) : (
                        <span className="text-[#888888]">Unknown Model</span>
                      )}
                    </td>
                    <td className="px-4 py-4">
                      <span className="text-white">{row.platform}</span>
                      <span className="ml-2 text-xs text-[#888888]">{CATEGORY_LABEL[row.category]}</span>
                    </td>
                    <td className="px-4 py-4">
                      <span className="rounded-full border border-white/10 bg-[#111111] px-3 py-1 text-[10px] text-[#888888]">
                        {periodBadge(row) || '—'}
                      </span>
                    </td>
                    <td className="px-4 py-4 font-medium text-[#FF1493]">{fmtUsd(row.net)}</td>
                    <td className="px-4 py-4">
                      <span
                        className={
                          'rounded-full border px-3 py-1 text-xs ' +
                          WITHDRAWAL_PILL_CLASS[withdrawalLabel(row)]
                        }
                      >
                        {withdrawalLabel(row)}
                      </span>
                    </td>
                    <td className="px-4 py-4">
                      <div className="flex items-center gap-1.5">
                        {PAYOUT_STAGES.map((stage, index) => {
                          const currentIndex = PAYOUT_STAGES.indexOf(row.stage);
                          const done = index < currentIndex;
                          const activeStage = index === currentIndex;
                          return (
                            <span key={stage} className="flex items-center gap-1.5">
                              <span
                                className={
                                  'flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] ' +
                                  (activeStage
                                    ? STAGE_PILL_CLASS[stage]
                                    : done
                                      ? 'border-emerald-400/20 bg-emerald-400/5 text-emerald-300/70'
                                      : 'border-white/10 bg-black/40 text-[#555555]')
                                }
                              >
                                <span
                                  className={
                                    'h-1 w-1 rounded-full ' +
                                    (activeStage
                                      ? STAGE_DOT_CLASS[stage]
                                      : done
                                        ? 'bg-emerald-400/70'
                                        : 'bg-[#555555]')
                                  }
                                />
                                <span className="hidden xl:inline">{STAGE_LABELS[stage]}</span>
                              </span>
                              {index < PAYOUT_STAGES.length - 1 && (
                                <span className="h-px w-2 bg-white/10" />
                              )}
                            </span>
                          );
                        })}
                      </div>
                      {row.receiptId && (
                        <p className="mt-1.5 flex items-center gap-1 text-[10px] text-emerald-300">
                          <BadgeCheck size={11} />
                          Receipt ID: {row.receiptId}
                          {row.issuedAt ? ` · Issued ${row.issuedAt}` : ''}
                        </p>
                      )}
                    </td>
                    <td className="px-6 py-4 text-right">{stageAction(row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="mt-10">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold tracking-tight text-white">PAYMENT CONFIGURATION &amp; ROUTING</h2>
          <span className="text-xs text-[#888888]">{creators.length} creator{creators.length === 1 ? '' : 's'} on roster</span>
        </div>

        {creators.length === 0 ? (
          <div className="flex min-h-[140px] items-center justify-center rounded-2xl border border-white/10 bg-[#0A0A0A]">
            <p className="text-sm text-[#666666]">Add creators on the Dashboard to configure payouts</p>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {creators.map((creator) => {
              const config = configs.find((c) => c.creator_id === creator.id) ?? null;
              return (
                <div key={creator.id} className="rounded-2xl border border-white/10 bg-[#0A0A0A] p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#FF1493]/15 text-base font-semibold text-[#FF1493]">
                        {creator.display_name.charAt(0).toUpperCase()}
                      </div>
                      <div>
                        <p className="text-sm font-semibold text-white">{creator.display_name}</p>
                        <p className="text-xs text-[#888888]">{creator.handle}</p>
                      </div>
                    </div>
                    {config?.verified && (
                      <span className="flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-400/10 px-2.5 py-1 text-[10px] text-emerald-300">
                        <BadgeCheck size={11} />
                        Verified
                      </span>
                    )}
                  </div>

                  {config ? (
                    <div className="mt-4 space-y-2 text-xs">
                      <p className="flex justify-between">
                        <span className="text-[#888888]">Method</span>
                        <span className="text-white">{config.method}</span>
                      </p>
                      <p className="flex justify-between gap-3">
                        <span className="shrink-0 text-[#888888]">Details</span>
                        <span className="truncate text-white">{config.account_details}</span>
                      </p>
                      <div className="pt-2">
                        <p className="text-[#888888]">Routing rules</p>
                        <ul className="mt-1.5 space-y-1">
                          {(
                            [
                              { label: 'Streaming', value: config.routing_streaming },
                              { label: 'Off-Platform', value: config.routing_off_platform },
                              { label: 'Subscription', value: config.routing_subscription },
                            ] as const
                          ).map((rule) => (
                            <li key={rule.label} className="flex justify-between gap-3">
                              <span className="text-[#666666]">{rule.label}</span>
                              <span className="truncate text-[#888888]">{rule.value || 'Not set'}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-4 flex min-h-[80px] items-center justify-center rounded-xl border border-white/5 bg-[#111111]">
                      <p className="text-xs text-[#666666]">No payment details saved yet</p>
                    </div>
                  )}

                  <button
                    onClick={() => setEditConfigTarget(creator)}
                    className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg border border-white/10 bg-[#111111] px-3 py-2 text-xs text-[#888888] transition-colors hover:border-[#FF1493]/50 hover:text-white"
                  >
                    {config ? <PencilLine size={12} /> : <Plus size={12} />}
                    {config ? 'Edit Payment Details' : 'Add Payment Details'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {issueTarget && (
        <IssuePaymentModal
          open
          creatorName={issueTarget.creator.display_name}
          platform={issueTarget.row.platform}
          amount={issueTarget.row.net}
          onClose={() => setIssueTarget(null)}
          onConfirm={async (proof) => {
            if (!issueTarget.row.creatorId) return false;
            const saved = await issuePayout(
              issueTarget.row.creatorId,
              issueTarget.row.platform,
              proof.ref,
              /* Modal supplies dd/mm/yyyy; fall back to today. */
              proof.issuedAt
            );
            applySaved(saved);
            return saved !== null;
          }}
        />
      )}

      {editConfigTarget && (
        <PaymentConfigModal
          open
          creatorId={editConfigTarget.id}
          creatorName={editConfigTarget.display_name}
          existing={configs.find((c) => c.creator_id === editConfigTarget.id) ?? null}
          onClose={() => setEditConfigTarget(null)}
          onSave={handleSaveConfig}
        />
      )}

      {proofView && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setProofView(null)} aria-hidden="true" />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Payment receipt"
            className="relative w-full max-w-md rounded-2xl border border-white/10 bg-[#0A0A0A] p-6 shadow-2xl"
          >
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-lg font-semibold text-white">Payment Receipt</h3>
                <p className="mt-1 text-xs text-[#888888]">
                  {proofView.creator ? proofView.creator.display_name + ' · ' : ''}
                  {proofView.platform}
                </p>
              </div>
              <button
                onClick={() => setProofView(null)}
                aria-label="Close"
                className="rounded-lg p-2 text-[#888888] transition-colors hover:bg-white/5 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>
            <div className="mt-5 space-y-2 rounded-xl border border-white/10 bg-[#111111] p-4 text-sm">
              <p className="flex justify-between gap-3">
                <span className="text-[#888888]">Receipt ID</span>
                <span className="break-all text-right text-white">{proofView.receiptId}</span>
              </p>
              {periodBadge(proofView) && (
                <p className="flex justify-between gap-3">
                  <span className="shrink-0 text-[#888888]">Period</span>
                  <span className="text-right text-white">{periodBadge(proofView)}</span>
                </p>
              )}
              <p className="flex justify-between gap-3">
                <span className="text-[#888888]">Issued</span>
                <span className="text-white">{proofView.issuedAt || '—'}</span>
              </p>
              <p className="flex justify-between gap-3 border-t border-white/5 pt-2">
                <span className="text-[#888888]">Amount</span>
                <span className="text-[#FF1493]">{fmtUsd(proofView.net)}</span>
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
