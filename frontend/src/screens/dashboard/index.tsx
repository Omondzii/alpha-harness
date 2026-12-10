/**
 * Dashboard (spec §4.1): the day in one sentence, the Submittable Alphas counter, today's
 * allowance and queue, and the work in flight. The live matrix has its own screen.
 */

import { useQueries, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { LineSeries, TickMarkType, type IChartApi, type Time } from 'lightweight-charts'
import {
  AwardIcon,
  CopyIcon,
  CpuIcon,
  LayersIcon,
  MaximizeIcon,
  RefreshCwIcon,
  SendIcon,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type ConsultantQuarter, consultant, today } from '@/api/core'
import type { components } from '@/api/generated'
import { errorMessage, http } from '@/api/http'
import { cn } from '@/lib/cn'
import { fmt } from '@/lib/format'
import { useNow } from '@/lib/now'
import { useRefetchOn } from '@/lib/ws'
import { alpha as alphaApi } from '@/screens/alpha/api'
import { BRAIN_ALPHA_URL } from '@/screens/pool/api'
import { baseChart } from '@/screens/pool/pnl-chart'
import { AstInspector, checkFigure } from '@/screens/pool/shared'
import {
  Badge,
  Button,
  Chips,
  checkTone,
  Disclosure,
  Empty,
  ErrorNotice,
  KV,
  Metric,
  Notice,
  Page,
  Panel,
  Progress,
  Skeleton,
  signTone,
  Switch,
  TEXT_TONE,
  type Tone,
} from '@/ui/kit'
import { Sheet } from '@/ui/overlay'
import { type Column, DataTable } from '@/ui/table'
import { GettingStarted } from './getting-started'
import { WorkInFlight } from './work'

type QuarterStanding = components['schemas']['QuarterStanding']

export function DashboardScreen() {
  const [selectedAlphaId, setSelectedAlphaId] = useState<string | null>(null)
  const day = useQuery({ queryKey: ['today'], queryFn: () => today.get() })
  const consultantSummary = useQuery({
    queryKey: ['consultant-summary'],
    queryFn: consultant.summary,
    staleTime: 10 * 60 * 1000,
  })
  const consultantThemes = useQuery({
    queryKey: ['consultant-themes'],
    queryFn: consultant.themes,
    staleTime: 10 * 60 * 1000,
  })
  useRefetchOn('simulations', ['today'], 10_000)
  const sims = day.data?.simulations
  const submissions = useQuery({
    queryKey: ['submissions', 'today'],
    queryFn: today.submissions,
    staleTime: 60_000,
    refetchInterval: 60_000,
  })
  const submittedAlphas = submissions.data?.alphas
  const submittedAlphaPreviews = useQueries({
    queries: (submittedAlphas ?? []).map(({ alphaId }) => ({
      queryKey: ['alpha', alphaId, 'preview'],
      queryFn: () => alphaApi.preview(alphaId),
      staleTime: 5 * 60 * 1000,
      retry: false,
    })),
  })
  // The quarter BRAIN judges on: submitted Alphas and the pyramids they formed. It moves
  // only when something is submitted, which is rare, so it is not worth polling hard.
  const quarter = useQuery({
    queryKey: ['quarter'],
    queryFn: () => http.get<QuarterStanding>('/api/quarter'),
    staleTime: 10 * 60 * 1000,
  })

  return (
    <Page>
      {sims ? (
        <Hero name={day.data?.you.fullName} text={sims.headline} />
      ) : (
        !day.isError && (
          <Skeleton className="mx-1 mt-2 h-18 w-2/3" label="Loading today's figures" />
        )
      )}
      <GettingStarted today={day.data} />
      {day.isError && <ErrorNotice error={day.error} title="Today's figures could not load" />}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          icon={<AwardIcon />}
          label="Submitted Today"
          loading={submissions.isPending}
          value={
            submissions.isError ? (
              '—'
            ) : (
              <span className="flex flex-col gap-1">
                <span className="text-body font-medium">
                  Regular{' '}
                  <span className="num" style={{ color: 'var(--color-status-running)' }}>
                    {fmt.int(submissions.data?.regular)}/{fmt.int(submissions.data?.regularLimit)}
                  </span>
                </span>
                <span className="text-body font-medium">
                  SuperAlpha{' '}
                  <span className="num" style={{ color: 'var(--color-pnl-positive)' }}>
                    {fmt.int(submissions.data?.superAlpha)}/
                    {fmt.int(submissions.data?.superAlphaLimit)}
                  </span>
                </span>
              </span>
            )
          }
          hint={
            submissions.isError ? (
              'Submission counts could not load.'
            ) : (
              <>
                US Eastern day · resets in{' '}
                <ResetCountdown
                  seconds={submissions.data?.resetsInSeconds ?? 0}
                  since={submissions.dataUpdatedAt}
                />
              </>
            )
          }
        />
        <StatTile
          icon={<CpuIcon />}
          label="Simulations Left Today"
          loading={!sims}
          value={
            sims && (
              <>
                {sims.exact ? '' : '~'}
                {fmt.int(sims.remaining)}
                <span className="text-body text-ink-subtle"> / {fmt.int(sims.limit)}</span>
              </>
            )
          }
          extra={
            sims && (
              <Progress
                value={sims.limit ? sims.used / sims.limit : 0}
                label="Simulation quota depletion"
              />
            )
          }
          hint={
            sims && (
              <>
                Resets in{' '}
                <ResetCountdown seconds={sims.resetsInSeconds} since={day.dataUpdatedAt} />
                {sims.exact ? '' : ' · estimate until the first result today'}
              </>
            )
          }
        />
        <StatTile
          icon={<SendIcon />}
          label="Sent Today"
          loading={!sims}
          value={sims && fmt.int(sims.used)}
          hint={
            sims && (
              <>
                <span className="num">
                  {fmt.pct(sims.limit ? sims.used / sims.limit : null, 0)}
                </span>{' '}
                of the allowance
              </>
            )
          }
        />
        <StatTile
          icon={<LayersIcon />}
          label="Pyramids Completed"
          loading={quarter.isPending}
          value={quarter.isError ? '—' : fmt.int(quarter.data?.pyramidsFormulated)}
          hint={
            quarter.isError ? (
              'The count could not load.'
            ) : (
              <>
                <span className="num">{fmt.int(quarter.data?.alphasPerPyramid)}</span> submitted
                Alphas complete one
                {quarter.data?.pyramidsStarted ? (
                  <>
                    {' · '}
                    <span className="num">{fmt.int(quarter.data.pyramidsStarted)}</span> started
                  </>
                ) : null}
              </>
            )
          }
        />
      </div>

      <ConsultantSummaryPanel query={consultantSummary} themesQuery={consultantThemes} />

      <WorkInFlight />
      <Panel
        title="Alphas Submitted Today"
        description="Submitted on BRAIN today, including Alphas submitted outside Alpha Harness."
        actions={
          submissions.data && (
            <span className="num text-body-compact text-ink-subtle">
              {fmt.int(submissions.data.total)}
            </span>
          )
        }
        bodyClassName="flex flex-col gap-3"
      >
        {submissions.isPending ? (
          <Skeleton className="h-20 w-full" label="Loading today's submitted Alphas" />
        ) : submissions.isError ? (
          <ErrorNotice error={submissions.error} title="Today's submissions could not load" />
        ) : !Array.isArray(submittedAlphas) ? (
          <Notice tone="warn" title="Submitted Alpha list is unavailable">
            The running backend returned the counts but not the Alpha list. Restart Alpha Harness
            after updating it to load the list.
          </Notice>
        ) : submittedAlphas.length === 0 ? (
          <Empty title="No Alphas submitted today" />
        ) : (
          <>
            <ul className="overflow-x-auto divide-y divide-hairline">
              {submittedAlphas.map((alpha, index) => {
                const preview = submittedAlphaPreviews[index]
                const stats = preview?.data?.inSample
                return (
                  <li key={alpha.alphaId} className="flex min-w-[900px] items-center gap-2">
                    <span className="flex w-[180px] shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-w-0 justify-start truncate px-1 font-medium text-link hover:underline"
                        title={alpha.name ?? alpha.alphaId}
                        onClick={() => setSelectedAlphaId(alpha.alphaId)}
                      >
                        {alpha.alphaId}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="shrink-0"
                        aria-label={`Copy Alpha ID ${alpha.alphaId}`}
                        title={`Copy ${alpha.alphaId}`}
                        onClick={() =>
                          void navigator.clipboard.writeText(alpha.alphaId).then(
                            () => toast.success(`Copied ${alpha.alphaId}`),
                            (error: unknown) =>
                              toast.error(`Could not copy ${alpha.alphaId}`, {
                                description: errorMessage(error),
                              }),
                          )
                        }
                      >
                        <CopyIcon aria-hidden />
                      </Button>
                    </span>
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-4 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-primary"
                      onClick={() => setSelectedAlphaId(alpha.alphaId)}
                    >
                      <span className="flex shrink-0 items-center gap-2">
                        {alpha.type && (
                          <Badge tone={alpha.type === 'SUPER' ? 'profit' : 'muted'}>
                            {alpha.type}
                          </Badge>
                        )}
                        {alpha.status && <Badge tone="outline">{alpha.status}</Badge>}
                      </span>
                      {stats ? (
                        <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                          <SubmittedMetric label="Sharpe" value={fmt.ratio(stats.sharpe)} />
                          <SubmittedMetric
                            label="Returns"
                            value={fmt.pct(stats.returns)}
                            tone={signTone(stats.returns)}
                          />
                          <SubmittedMetric label="Fitness" value={fmt.ratio(stats.fitness)} />
                          <SubmittedMetric label="Margin" value={fmt.bps(stats.margin)} />
                          <SubmittedMetric label="Turnover" value={fmt.pct(stats.turnover)} />
                          <SubmittedMetric label="Drawdown" value={fmt.pct(stats.drawdown)} />
                        </span>
                      ) : preview?.isError ? (
                        <span className="min-w-0 flex-1 text-body-compact text-status-warning">
                          Performance metrics unavailable
                        </span>
                      ) : (
                        <span className="min-w-0 flex-1 text-body-compact text-ink-subtle">
                          Loading performance metrics…
                        </span>
                      )}
                      {alpha.dateSubmitted && (
                        <span className="num w-[112px] shrink-0 text-right text-body-compact text-ink-subtle">
                          {fmt.dateTime(alpha.dateSubmitted)}
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
            {submissions.data.truncated && (
              <p className="text-body-compact text-ink-subtle">
                Showing the latest {fmt.int(submittedAlphas.length)} of{' '}
                {fmt.int(submissions.data.total)} submitted Alphas.
              </p>
            )}
          </>
        )}
      </Panel>
      <SubmittedAlphaSheet
        alphaId={selectedAlphaId}
        onClose={() => setSelectedAlphaId(null)}
      />
    </Page>
  )
}

type HistoryMetric = { key: string; label: string; shortLabel: string; count?: boolean }

const HISTORY_METRICS: HistoryMetric[] = [
  { key: 'alphaCount', label: 'Signals', shortLabel: 'Signals', count: true },
  { key: 'pyramidCount', label: 'Pyramids Completed', shortLabel: 'Pyramids', count: true },
  {
    key: 'combinedAlphaPerformance',
    label: 'Combined Alpha Performance',
    shortLabel: 'Alpha perf.',
  },
  {
    key: 'combinedSelectedAlphaPerformance',
    label: 'Combined Selected Alpha Performance',
    shortLabel: 'Selected',
  },
  {
    key: 'combinedPowerPoolAlphaPerformance',
    label: 'Combined Power Pool Alpha Performance',
    shortLabel: 'Power Pool',
  },
  {
    key: 'combinedOsmosisPerformance',
    label: 'Combined Osmosis Performance',
    shortLabel: 'Osmosis',
  },
]
const RAW_PERFORMANCE_KEYS = new Set([
  'combinedAlphaPerformance',
  'combinedSelectedAlphaPerformance',
  'combinedPowerPoolAlphaPerformance',
  'combinedOsmosisPerformance',
])
const COMMUNITY_METRIC_KEY = 'communityActivity'
const METRIC_LABELS: Record<string, string> = {
  operatorCount: 'Operators',
  operatorAvg: 'Avg Operators per Alpha',
  fieldCount: 'Datafields',
  fieldAvg: 'Avg Datafields per Alpha',
  communityActivity: 'Community Activity',
  maxSimulationStreak: 'Max Simulation Streak',
  completedReferrals: 'Completed Referrals',
}
const METRIC_SHORT_LABELS: Record<string, string> = {
  operatorCount: 'Operators',
  operatorAvg: 'Avg Ops/Alpha',
  fieldCount: 'Datafields',
  fieldAvg: 'Avg Fields/Alpha',
  communityActivity: 'Community',
  maxSimulationStreak: 'Max Streak',
  completedReferrals: 'Referrals',
}
const TREND_COLORS = [
  '#5BC0EB',
  '#FDE74C',
  '#BAFF29',
  '#FE5F55',
  '#56E39F',
  '#52DEE5',
  '#8D86C9',
  '#C3423F',
  '#59C9A5',
  '#9BC53D',
  '#EF6F6C',
  '#92DCE5',
  '#725AC1',
]
const countFormat = new Intl.NumberFormat()
const formatCount = (number: number) => countFormat.format(number)
const formatPerformance = (number: number) => number.toFixed(2)

const metricColor = (metric: HistoryMetric, metrics: HistoryMetric[]) => {
  const index = metrics.findIndex((candidate) => candidate.key === metric.key)
  return TREND_COLORS[index % TREND_COLORS.length] ?? '#FFFFFF'
}

function recurringMetrics(history: ConsultantQuarter[]): HistoryMetric[] {
  const known = new Set(HISTORY_METRICS.map((metric) => metric.key))
  const appearances = new Map<string, number>()
  for (const quarter of history) {
    for (const [key, value] of Object.entries(quarter)) {
      if (typeof value === 'number') appearances.set(key, (appearances.get(key) ?? 0) + 1)
    }
  }
  const additional = [...appearances]
    .filter(([key, count]) => count > 1 && !known.has(key))
    .map(([key]): HistoryMetric => ({
      key,
      label: METRIC_LABELS[key] ?? humanizeKey(key),
      shortLabel: METRIC_SHORT_LABELS[key] ?? humanizeKey(key),
      count: /count|streak|referral/i.test(key),
    }))
    .toSorted((a, b) => a.label.localeCompare(b.label))
  return [...HISTORY_METRICS, ...additional]
}

function ConsultantSummaryPanel({
  query,
  themesQuery,
}: {
  query: ReturnType<typeof useQuery<Awaited<ReturnType<typeof consultant.summary>>>>
  themesQuery: ReturnType<typeof useQuery<Awaited<ReturnType<typeof consultant.themes>>>>
}) {
  const history = useMemo(() => {
    const performance = query.data?.performance
    return (performance?.history ?? [])
      .filter(
        (
          quarter,
        ): quarter is ConsultantQuarter & {
          quarter: { name?: string | null; startDate: string; endDate?: string | null }
        } => Boolean(quarter.quarter?.startDate),
      )
      .map((quarter) => {
        const recent = [performance?.current, performance?.previous].find(
          (item) => item?.quarter?.name === quarter.quarter?.name,
        )
        return recent ? { ...quarter, ...recent, quarter: quarter.quarter } : quarter
      })
      .toSorted((a, b) => (a.quarter?.startDate ?? '').localeCompare(b.quarter?.startDate ?? ''))
  }, [query.data?.performance])
  const allValues = query.data ? consultantValueRows(query.data) : []
  const metrics = useMemo(() => recurringMetrics(history), [history])
  return (
    <Panel
      title="Consultant Metrics"
      description="Current summary from BRAIN"
      actions={
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh consultant metrics"
          title="Refresh consultant metrics"
          loading={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {!query.isFetching && <RefreshCwIcon aria-hidden />}
        </Button>
      }
    >
      {query.isPending ? (
        <Skeleton className="h-16 w-full" label="Loading consultant metrics" />
      ) : query.isError ? (
        <ErrorNotice error={query.error} title="Consultant metrics could not load" />
      ) : history.length ? (
        <QuarterHistoryChart
          metrics={metrics}
          history={history}
        />
      ) : (
        <Empty title="No consultant metrics returned" />
      )}
      <Disclosure
        summary={
          themesQuery.data
            ? `BRAIN Themes (${fmt.int(themesQuery.data.themes.length)})`
            : 'BRAIN Themes'
        }
        className="mt-4"
      >
        {themesQuery.isPending ? (
          <Skeleton className="h-16 w-full" label="Loading BRAIN themes" />
        ) : themesQuery.isError ? (
          <ErrorNotice error={themesQuery.error} title="BRAIN themes could not load" />
        ) : themesQuery.data.themes.length === 0 ? (
          <Empty title="No themes available" />
        ) : (
          <ul className="divide-y divide-hairline">
            {themesQuery.data.themes.map((theme) => {
              const description = theme.description ? themeText(theme.description) : ''
              const requirements = theme.requirements ? themeText(theme.requirements) : ''
              const datasets = theme.recommendedDatasets ?? []
              const articles = theme.recommendedArticles ?? []
              const isPowerPool = theme.name.includes('Power Pool')
              const multiplier = description.match(/(?:^|\n)\s*-?\s*(\d+(?:\.\d+)?)\s*x\b/i)?.[1]
              return (
                <li key={theme.id} className="flex flex-col gap-4 py-4 first:pt-1 last:pb-1">
                  <header className="flex flex-wrap items-center gap-2">
                    <div
                      className={`inline-flex max-w-full flex-wrap items-center gap-2 rounded-sm border px-2 py-1.5 ${
                        isPowerPool
                          ? 'border-hairline-strong bg-surface-2 text-ink'
                          : 'border-theme-cerulean-edge bg-theme-cerulean text-theme-pale-sky'
                      }`}
                    >
                      {isPowerPool && (
                        <Badge className="border border-theme-taupe-edge bg-theme-taupe text-theme-pale-sky">
                          Power Pool
                        </Badge>
                      )}
                      {multiplier && (
                        <Badge className="border border-theme-golden-pollen-edge bg-theme-golden-pollen-fill text-theme-golden-pollen">
                          ×{multiplier}
                        </Badge>
                      )}
                      <h3 className="text-body font-semibold">{theme.name}</h3>
                    </div>
                  </header>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <section className="min-w-0 border-l-2 border-hairline-strong pl-3">
                      <h4 className="text-caption font-semibold uppercase tracking-wide text-ink-subtle">
                        Multiplier
                      </h4>
                      <p className="mt-1 whitespace-pre-wrap text-body-compact text-ink-muted">
                        {description || 'No description provided by BRAIN.'}
                      </p>
                    </section>
                    {requirements && (
                      <section className="min-w-0 border-l-2 border-hairline-strong pl-3">
                        <h4 className="text-caption font-semibold uppercase tracking-wide text-ink-subtle">
                          Requirements
                        </h4>
                        <p className="mt-1 whitespace-pre-wrap text-body-compact text-ink-muted">
                          {requirements}
                        </p>
                      </section>
                    )}
                  </div>
                  {datasets.length > 0 && (
                    <section className="flex flex-col gap-2 border-t border-hairline-subtle pt-3">
                      <div className="flex items-center gap-2">
                        <h4 className="text-caption font-semibold uppercase tracking-wide text-ink-subtle">
                          Recommended datasets
                        </h4>
                        <Badge tone="muted">{fmt.int(datasets.length)}</Badge>
                      </div>
                      <ul className="flex flex-wrap gap-1.5">
                        {datasets.map((dataset) => (
                          <li key={dataset.id}>
                            <button
                              type="button"
                              className="inline-flex items-center rounded-sm border border-theme-cerulean-edge bg-theme-cerulean px-2.5 py-1.5 text-body-compact text-theme-pale-sky transition-colors hover:border-hairline-strong hover:bg-surface-3 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                              title={`Copy dataset ID ${dataset.id}`}
                              aria-label={`Copy dataset ID ${dataset.id} (${dataset.name})`}
                              onClick={() =>
                                void navigator.clipboard.writeText(dataset.id).then(
                                  () => toast.success(`Copied ${dataset.id}`),
                                  (error: unknown) =>
                                    toast.error(`Could not copy ${dataset.id}`, {
                                      description: errorMessage(error),
                                    }),
                                )
                              }
                            >
                              {dataset.name}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {articles.length > 0 && (
                    <section className="flex flex-col gap-2 border-t border-hairline-subtle pt-3">
                      <h4 className="text-caption font-semibold uppercase tracking-wide text-ink-subtle">
                        Recommended articles
                      </h4>
                      <ul className="flex flex-col gap-1 text-body-compact">
                        {articles.map((article) => (
                          <li key={article.url}>
                            <a
                              className="text-theme-pale-sky underline-offset-2 hover:underline"
                              href={article.url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {article.title}
                            </a>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </Disclosure>
      {!query.isPending && !query.isError && allValues.length > 0 && (
        <Disclosure
          summary={`All BRAIN summary values (${fmt.int(allValues.length)})`}
          className="mt-4"
        >
          <DataTable
            rows={allValues}
            columns={SUMMARY_COLUMNS}
            rowKey={(row) => row.path}
            label="All consultant summary values"
            maxHeight="55vh"
            rowHeight={32}
          />
        </Disclosure>
      )}
    </Panel>
  )
}

function themeText(html: string): string {
  const withLineBreaks = html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|div)>/gi, '\n')
  return (
    new DOMParser()
      .parseFromString(withLineBreaks, 'text/html')
      .body.textContent?.replace(/\r\n?/g, '\n')
      .replace(/\n[\t ]*\n+/g, '\n')
      .trim() ?? ''
  )
}

type ConsultantValueRow = { path: string; value: string }

const humanizeKey = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ')

function consultantValueRows(summary: unknown): ConsultantValueRow[] {
  const rows: ConsultantValueRow[] = []
  const formatValue = (value: unknown) => {
    if (value === null || value === undefined) return '—'
    if (typeof value === 'number')
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(value)
    if (typeof value === 'string' || typeof value === 'boolean') return String(value)
    return JSON.stringify(value)
  }
  const visit = (value: unknown, path: string[]) => {
    if (Array.isArray(value)) {
      if (value.length === 0) rows.push({ path: path.join(' · '), value: '[]' })
      value.forEach((item, index) => {
        const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : null
        const quarter = record?.['quarter'] as { name?: unknown } | undefined
        const itemName =
          typeof quarter?.name === 'string'
            ? quarter.name
            : typeof record?.['region'] === 'string'
              ? `${record['region']}/D${String(record['delay'] ?? '?')}`
              : `Item ${index + 1}`
        visit(item, [...path, itemName])
      })
      return
    }
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value)
      if (entries.length === 0) rows.push({ path: path.join(' · '), value: '{}' })
      for (const [key, child] of entries) {
        if (key === 'quarter' && child && typeof child === 'object') {
          for (const [periodKey, periodValue] of Object.entries(child)) {
            rows.push({
              path: [...path, 'Quarter', humanizeKey(periodKey)].join(' · '),
              value: formatValue(periodValue),
            })
          }
        } else {
          visit(child, [...path, humanizeKey(key)])
        }
      }
      return
    }
    rows.push({ path: path.join(' · '), value: formatValue(value) })
  }
  visit(summary, [])
  return rows
}

const SUMMARY_COLUMNS: Column<ConsultantValueRow>[] = [
  { key: 'path', header: 'Metric / Period', width: 'minmax(300px,2fr)', cell: (row) => row.path },
  {
    key: 'value',
    header: 'Value',
    width: 'minmax(120px,1fr)',
    align: 'right',
    cell: (row) => row.value,
  },
]

function QuarterHistoryChart({
  metrics,
  history,
}: {
  metrics: HistoryMetric[]
  history: ConsultantQuarter[]
}) {
  const element = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const rawModeRef = useRef(false)
  const seriesControls = useRef(
    new Map<
      string,
      { setMode: (raw: boolean) => void; setVisible: (visible: boolean) => void }
    >(),
  )
  const [hiddenMetrics, setHiddenMetrics] = useState<Set<string>>(() => new Set())
  const hiddenMetricsRef = useRef(hiddenMetrics)
  const seriesVisibility = useRef(new Map<string, (visible: boolean) => void>())
  const visibleMetrics = metrics.filter((metric) => !hiddenMetrics.has(metric.key))
  const visibleKeys = new Set(visibleMetrics.map((metric) => metric.key))
  const rawPerformanceMode =
    visibleMetrics.length > 0 &&
    visibleMetrics.every(
      (metric) => RAW_PERFORMANCE_KEYS.has(metric.key) || metric.key === COMMUNITY_METRIC_KEY,
    )
  const communityScaleActive = rawPerformanceMode && visibleKeys.has(COMMUNITY_METRIC_KEY)

  useEffect(() => {
    rawModeRef.current = rawPerformanceMode
  }, [rawPerformanceMode])

  useEffect(() => {
    hiddenMetricsRef.current = hiddenMetrics
  }, [hiddenMetrics])

  useEffect(() => {
    const node = element.current
    if (!node) return
    const chart = baseChart(node)
    chartRef.current = chart
    chart.applyOptions({
      localization: {
        priceFormatter: (value: number) => value.toFixed(rawModeRef.current ? 2 : 0),
      },
      timeScale: {
        tickMarkFormatter: (time: Time, type: TickMarkType) => {
          if (type !== TickMarkType.Month && type !== TickMarkType.Year) return ''
          const date = String(time)
          const month = Number(date.slice(5, 7))
          return `Q${Math.ceil(month / 3)} '${date.slice(2, 4)}`
        },
        rightOffset: 0,
        fixLeftEdge: true,
        fixRightEdge: true,
      },
      handleScroll: false,
      handleScale: false,
    })
    seriesVisibility.current.clear()
    seriesControls.current.clear()
    for (const metric of metrics) {
      const values = history.map((quarter) => {
        const value = quarter[metric.key]
        return typeof value === 'number' ? value : null
      })
      const finiteValues = values.filter((value): value is number => value !== null)
      const low = Math.min(...finiteValues)
      const high = Math.max(...finiteValues)
      const series = chart.addSeries(LineSeries, {
        color: metricColor(metric, metrics),
        priceScaleId:
          rawModeRef.current && metric.key === COMMUNITY_METRIC_KEY ? 'left' : 'right',
        lineWidth: 1,
        pointMarkersVisible: true,
        pointMarkersRadius: 4,
        priceLineVisible: false,
        lastValueVisible: false,
      })
      seriesVisibility.current.set(metric.key, (visible) => series.applyOptions({ visible }))
      const rawPoints = history.flatMap((quarter, index) => {
        const startDate = quarter.quarter?.startDate
        if (!startDate) return []
        const value = values[index]
        return value === null || value === undefined
          ? [{ time: startDate as Time }]
          : [{ time: startDate as Time, value }]
      })
      const normalizedPoints = history.flatMap((quarter, index) => {
          const startDate = quarter.quarter?.startDate
          if (!startDate) return []
          const time = startDate as Time
          const value = values[index]
          if (value === null || value === undefined) return [{ time }]
          const relative = high === low ? 50 : ((value - low) / (high - low)) * 100
          return [{ time, value: relative }]
      })
          const usesRawValues =
            rawModeRef.current &&
            (RAW_PERFORMANCE_KEYS.has(metric.key) || metric.key === COMMUNITY_METRIC_KEY)
          series.setData(usesRawValues ? rawPoints : normalizedPoints)
          series.applyOptions({ visible: !hiddenMetricsRef.current.has(metric.key) })
      seriesControls.current.set(metric.key, {
            setMode: (raw) => {
              const usesRaw = raw && (RAW_PERFORMANCE_KEYS.has(metric.key) || metric.key === COMMUNITY_METRIC_KEY)
              series.applyOptions({
                priceScaleId: raw && metric.key === COMMUNITY_METRIC_KEY ? 'left' : 'right',
              })
              series.setData(usesRaw ? rawPoints : normalizedPoints)
            },
        setVisible: (visible) => series.applyOptions({ visible }),
      })
    }
    chart.priceScale('right').setAutoScale(rawModeRef.current)
    if (!rawModeRef.current) chart.priceScale('right').setVisibleRange({ from: 0, to: 100 })
        chart.priceScale('left').applyOptions({
          visible: rawModeRef.current && !hiddenMetricsRef.current.has(COMMUNITY_METRIC_KEY),
          autoScale: true,
          borderVisible: true,
        })
    chart.timeScale().fitContent()
    return () => {
      seriesVisibility.current.clear()
      seriesControls.current.clear()
      chartRef.current = null
      chart.remove()
    }
  }, [history, metrics])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return
    for (const control of seriesControls.current.values()) control.setMode(rawPerformanceMode)
    chart.applyOptions({
      localization: {
        priceFormatter: (value: number) => value.toFixed(rawPerformanceMode ? 2 : 0),
      },
    })
    const scale = chart.priceScale('right')
    scale.setAutoScale(rawPerformanceMode)
    if (!rawPerformanceMode) scale.setVisibleRange({ from: 0, to: 100 })
    chart.priceScale('left').applyOptions({
      visible: communityScaleActive,
      autoScale: true,
      borderVisible: communityScaleActive,
    })
  }, [communityScaleActive, rawPerformanceMode])

  useEffect(() => {
    for (const [key, control] of seriesControls.current) {
      control.setVisible(!hiddenMetrics.has(key))
    }
  }, [hiddenMetrics])

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Switch
            checked={communityScaleActive}
            onChange={(enabled) =>
              setHiddenMetrics(
                new Set(
                  enabled
                    ? metrics
                        .filter(
                          (metric) =>
                            !RAW_PERFORMANCE_KEYS.has(metric.key) &&
                            metric.key !== COMMUNITY_METRIC_KEY,
                        )
                        .map((metric) => metric.key)
                    : [],
                ),
              )
            }
            aria-label="Show performance metrics with community score"
          />
          <span className="text-body-compact text-ink-muted">Performance + community</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Chips
            items={metrics.map((metric) => {
              const latest = [...history]
                .reverse()
                .find((quarter) => typeof quarter[metric.key] === 'number')
              const value = latest?.[metric.key]
              const formatted =
                typeof value === 'number'
                  ? metric.count
                    ? formatCount(value)
                    : formatPerformance(value)
                  : '—'
              return {
                value: metric.key,
                title: `${metric.label}: ${formatted}`,
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: metricColor(metric, metrics) }}
                    />
                    {metric.shortLabel}
                    <span className="num text-ink-subtle">{formatted}</span>
                  </span>
                ),
              }
            })}
            value={visibleMetrics.map((metric) => metric.key)}
            onChange={(visible) =>
              setHiddenMetrics(
                new Set(
                  metrics.map((metric) => metric.key).filter((key) => !visible.includes(key)),
                ),
              )
            }
            label="Visible consultant metrics"
          />
        </div>
      </div>
      <p className="text-body-compact text-ink-subtle">
        {communityScaleActive
          ? 'Performance uses the right scale; Community Activity uses the left scale.'
          : rawPerformanceMode
            ? 'The four performance lines share one scale in their original values.'
          : 'Each line is scaled independently from 0 to 100 across available quarters; legend values show the original metric.'}
      </p>
      <div
        ref={element}
        role="img"
        aria-label={`Quarterly trends for ${visibleMetrics.map((metric) => metric.label).join(', ')}`}
        className="h-[26rem] w-full min-w-0"
      />
      {visibleKeys.size === 0 && <Empty title="Turn on a metric to show its trend" />}
    </div>
  )
}

function SubmittedAlphaSheet({
  alphaId,
  onClose,
}: {
  alphaId: string | null
  onClose: () => void
}) {
  const query = useQuery({
    queryKey: ['alpha', alphaId, 'preview'],
    queryFn: () => {
      if (!alphaId) throw new Error('Choose an Alpha to preview.')
      return alphaApi.preview(alphaId)
    },
    enabled: alphaId !== null,
    retry: false,
  })
  const alpha = query.data
  const settings = alpha?.settings
  const settingItems = settings
    ? Object.entries(settings)
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => [key, String(value)] as [string, string])
    : []

  return (
    <Sheet
      open={alphaId !== null}
      onOpenChange={(open) => !open && onClose()}
      title={
        <div className="flex items-center gap-2">
          <span className="num">{alphaId ?? 'Alpha'}</span>
          {alphaId && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Copy ${alphaId}`}
              onClick={() =>
                void navigator.clipboard.writeText(alphaId).then(
                  () => toast.success(`Copied ${alphaId}`),
                  (error: unknown) =>
                    toast.error(`Could not copy ${alphaId}`, {
                      description: errorMessage(error),
                    }),
                )
              }
            >
              <CopyIcon aria-hidden />
            </Button>
          )}
        </div>
      }
      footer={
        alphaId && (
          <Button
            size="sm"
            variant="secondary"
            render={
              <a
                href={alpha?.brainUrl ?? BRAIN_ALPHA_URL(alphaId)}
                target="_blank"
                rel="noopener noreferrer"
              />
            }
          >
            Open in BRAIN
          </Button>
        )
      }
    >
      {query.isPending ? (
        <Skeleton className="h-60 w-full" label="Loading Alpha preview" />
      ) : query.isError ? (
        <ErrorNotice error={query.error} title="Could not load this Alpha" />
      ) : alpha ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            {alpha.type && <Badge tone={alpha.type === 'SUPER' ? 'profit' : 'muted'}>{alpha.type}</Badge>}
            <Badge tone="outline">{alpha.status ?? 'UNKNOWN'}</Badge>
            {alpha.stage && <Badge tone="muted">{alpha.stage}</Badge>}
            {alpha.dateSubmitted && (
              <span className="num text-body-compact text-ink-subtle">
                Submitted {fmt.dateTime(alpha.dateSubmitted)}
              </span>
            )}
          </div>
          {alpha.inSample && (
            <section className="flex flex-col gap-3 border-t border-hairline pt-4">
              <h3 className="text-title">In-sample performance</h3>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Metric
                  label="Sharpe"
                  value={fmt.ratio(alpha.inSample.sharpe)}
                  tone={signTone(alpha.inSample.sharpe)}
                  boxed
                />
                <Metric label="Fitness" value={fmt.ratio(alpha.inSample.fitness)} boxed />
                <Metric label="Turnover" value={fmt.pct(alpha.inSample.turnover)} boxed />
                <Metric
                  label="Returns"
                  value={fmt.pct(alpha.inSample.returns)}
                  tone={signTone(alpha.inSample.returns)}
                  boxed
                />
              </div>
            </section>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              render={<Link to="/alpha/$alphaId" params={{ alphaId: alpha.alphaId }} />}
            >
              <MaximizeIcon aria-hidden />
              Open Full Page
            </Button>
            <Button
              size="sm"
              variant="secondary"
              render={
                <a
                  href={alpha.brainUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                />
              }
            >
              Open in BRAIN
            </Button>
          </div>
          {alpha.type === 'SUPER' ? (
            <section className="flex flex-col gap-3 border-t border-hairline pt-4">
              <div className="flex flex-col gap-2">
                <h3 className="text-title">Selection Expression</h3>
                <AstInspector expression={alpha.selectionExpression} />
              </div>
              <div className="flex flex-col gap-2">
                <h3 className="text-title">Combo Expression</h3>
                <AstInspector expression={alpha.code} />
              </div>
            </section>
          ) : (
            <section className="flex flex-col gap-2 border-t border-hairline pt-4">
              <h3 className="text-title">Expression</h3>
              <AstInspector expression={alpha.code} />
            </section>
          )}
          {settingItems.length > 0 && (
            <section className="flex flex-col gap-2 border-t border-hairline pt-4">
              <h3 className="text-title">Settings</h3>
              <KV items={settingItems} />
            </section>
          )}
          {alpha.dataFields && (
            <section className="flex flex-col gap-2 border-t border-hairline pt-4">
              <h3 className="text-title">Data fields</h3>
              {alpha.dataFields.length > 0 ? (
                <ul className="flex flex-col divide-y divide-hairline-subtle">
                  {alpha.dataFields.map((field) => (
                    <li key={field} className="py-1.5 text-body">
                      <code className="num break-all text-ink">{field}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-body-compact text-ink-subtle">No data fields used.</p>
              )}
            </section>
          )}
          {alpha.checks.length > 0 && (
            <section className="flex flex-col gap-2 border-t border-hairline pt-4">
              <h3 className="text-title">Submission Checks</h3>
              <ul className="flex flex-col divide-y divide-hairline-subtle">
                {alpha.checks.map((check, index) => {
                  const result = typeof check.result === 'string' ? check.result : 'PENDING'
                  return (
                    <li
                      key={`${check.name}-${index}`}
                      className="flex flex-wrap items-center gap-2 py-1.5 text-body"
                    >
                      <Badge tone={checkTone(result)}>{result}</Badge>
                      <span className="num text-ink">{check.name}</span>
                      {typeof check.value === 'number' && (
                        <span className="num text-body-compact text-ink-subtle">
                          {checkFigure(check.name, check.value)}
                          {typeof check.limit === 'number' &&
                            ` / ${checkFigure(check.name, check.limit)}`}
                        </span>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
        </div>
      ) : null}
    </Sheet>
  )
}

function SubmittedMetric({
  label,
  value,
  tone = 'muted',
}: {
  label: string
  value: string
  tone?: Tone
}) {
  return (
    <span className="flex min-w-[64px] shrink-0 flex-col gap-0.5">
      <span className="text-[0.625rem] font-medium uppercase tracking-wide text-ink-subtle">
        {label}
      </span>
      <span className={cn('num text-body-compact', TEXT_TONE[tone])}>{value}</span>
    </span>
  )
}

/**
 * The day in one sentence, as the page's heading, greeted by the account's name from
 * `/api/today` (BRAIN profile, falling back to the email). Figures keep tabular digits.
 */
function Hero({ name, text }: { name?: string | null | undefined; text: string }) {
  const parts = text.split(/(~?\d[\d,.]*%?)/)
  return (
    <header className="flex flex-col px-1 pt-2 pb-1">
      {name && <p className="text-display text-ink">Welcome, {name}</p>}
      {/* text-wrap beats the base h1 balance rule, which splits this into an extra short line. */}
      <h1 className="text-display text-wrap text-ink-muted">
        {parts.map((part, i) =>
          i % 2 === 1 ? (
            <span key={i} className="num text-display text-primary">
              {part}
            </span>
          ) : (
            part
          ),
        )}
      </h1>
    </header>
  )
}

/** One layout for every tile: icon + label on top, the figure, then a hint. */
function StatTile({
  icon,
  label,
  value,
  hint,
  tone = 'neutral',
  loading,
  extra,
}: {
  icon?: ReactNode
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: Tone
  loading: boolean
  extra?: ReactNode
}) {
  return (
    <Panel bodyClassName="flex h-full flex-col justify-between gap-3">
      <div className="flex min-h-5 items-center gap-2">
        {icon && <span className="text-ink-subtle [&_svg]:size-3.5">{icon}</span>}
        <span className="text-caption font-medium uppercase tracking-wide text-ink-subtle">
          {label}
        </span>
      </div>
      {loading ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-6 w-28" />
          <Skeleton className="h-4 w-40" />
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <span className={cn('num text-headline font-semibold leading-none', TEXT_TONE[tone])}>
            {value}
          </span>
          {extra}
          {hint && <span className="text-body-compact text-ink-subtle">{hint}</span>}
        </div>
      )}
    </Panel>
  )
}

/** Ticks locally between refetches, in its own component so the page does not re-render. */
function ResetCountdown({ seconds, since }: { seconds: number; since: number }) {
  const now = useNow(1000)
  return <span className="num">{fmt.countdown(seconds - Math.max(0, (now - since) / 1000))}</span>
}
