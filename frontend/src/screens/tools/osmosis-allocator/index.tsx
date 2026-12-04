/** Review scope coverage, stage quality-weighted point allocations, then apply them to BRAIN. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { errorMessage } from '@/api/http'
import { fmt } from '@/lib/format'
import { BRAIN_ALPHA_URL } from '@/screens/pool/api'
import {
  Button,
  Empty,
  ErrorNotice,
  Input,
  Notice,
  Page,
  PageHeader,
  Panel,
  Segmented,
  Skeleton,
} from '@/ui/kit'
import { Confirm, Select } from '@/ui/overlay'
import { type Column, DataTable } from '@/ui/table'
import { type OsmosisCandidate, type OsmosisScope, osmosisAllocator } from './api'
import { type OsmosisCandidateView, useOsmosisReview } from './state'

const SCOPE_TARGET = 100_000
const ALPHAS_PER_SCOPE = 10
const MAX_RECOMMENDED_CANDIDATES = 40
const MIN_SCOPES = 3
const CANDIDATE_VIEWS: { value: OsmosisCandidateView; label: string }[] = [
  { value: 'shortlist', label: 'Shortlist' },
  { value: 'all', label: 'All submitted' },
]

type ScopePlanRow = OsmosisScope & {
  activeCount: number
  draftPoints: number
  valid: boolean
}

const keyOf = (region: string, delay: number) => `${region}|${delay}`
const labelOf = (region: string, delay: number) => `${region} / D${delay}`
const scoreOf = (candidate: OsmosisCandidate) =>
  candidate.investabilitySharpe ?? candidate.sharpe ?? Number.NEGATIVE_INFINITY

function uniqueFields(candidate: OsmosisCandidate, rows: OsmosisCandidate[]) {
  return candidate.dataFields.some(
    (field) => rows.filter((other) => other.dataFields.includes(field)).length === 1,
  )
}

function recommendationReason(candidate: OsmosisCandidate, rows: OsmosisCandidate[]) {
  const unique = uniqueFields(candidate, rows)
  if (hasSevereDrop(candidate) && !unique) return 'Investability Sharpe drops by at least 60%'
  if ((candidate.turnover ?? 0) > 0.2)
    return isRobustHighTurnover(candidate)
      ? 'Robust constrained Sharpe; review >20% turnover costs'
      : 'Over 20% turnover without robust constrained Sharpe; manual review'
  if (scoreOf(candidate) <= 0) return 'No positive available Sharpe'
  if (candidate.investabilitySharpe === null)
    return 'Ranked by gross Sharpe; constrained Sharpe unavailable'
  return unique ? 'Unique data field in this scope' : 'Ranked by investability Sharpe'
}

function hasSevereDrop(candidate: OsmosisCandidate) {
  return (
    candidate.sharpe !== null &&
    candidate.sharpe > 0 &&
    candidate.investabilitySharpe !== null &&
    candidate.investabilitySharpe <= candidate.sharpe * 0.4
  )
}

function isRobustHighTurnover(candidate: OsmosisCandidate) {
  return (
    (candidate.turnover ?? 0) > 0.2 &&
    candidate.investabilitySharpe !== null &&
    candidate.investabilitySharpe > 0
  )
}

function fieldsSimilarity(left: string[], right: string[]) {
  const leftSet = new Set(left)
  const rightSet = new Set(right)
  const union = new Set([...leftSet, ...rightSet])
  if (!union.size) return 0
  let shared = 0
  for (const value of leftSet) if (rightSet.has(value)) shared += 1
  return shared / union.size
}

function similarity(left: OsmosisCandidate, right: OsmosisCandidate) {
  return (
    fieldsSimilarity(left.dataFields, right.dataFields) * 0.5 +
    fieldsSimilarity(left.operators, right.operators) * 0.2 +
    fieldsSimilarity(left.pyramids, right.pyramids) * 0.2 +
    (left.type && left.type === right.type ? 0.05 : 0) +
    (left.neutralization && left.neutralization === right.neutralization ? 0.05 : 0)
  )
}

function recommendationQuality(candidate: OsmosisCandidate) {
  const sharpeConfidence = candidate.investabilitySharpe === null ? 0.75 : 1
  const turnover = Math.max(0, candidate.turnover ?? 0)
  const turnoverCost = 1 - Math.min(turnover, 0.5) * 0.4
  const drawdownPenalty = 1 / (1 + Math.max(0, candidate.drawdown ?? 0) * 0.1)
  const correlationPenalty = 1 - Math.min(Math.max(candidate.correlation ?? 0, 0), 1) * 0.25
  const sharpeWeight = Math.max(Number.isFinite(scoreOf(candidate)) ? scoreOf(candidate) : 0, 0.01)
  return sharpeWeight * sharpeConfidence * turnoverCost * drawdownPenalty * correlationPenalty
}

function recommendAlphas(rows: OsmosisCandidate[]) {
  const eligible = rows.filter((candidate) => {
    const grossSharpe = candidate.sharpe
    return grossSharpe !== null ? grossSharpe > 0 : scoreOf(candidate) > 0
  })
  const selected: OsmosisCandidate[] = []
  const remaining = [...eligible]
  while (selected.length < MAX_RECOMMENDED_CANDIDATES && remaining.length) {
    remaining.sort((a, b) => {
      const aDiversity =
        selected.length === 0 ? 0 : Math.max(...selected.map((chosen) => similarity(a, chosen)))
      const bDiversity =
        selected.length === 0 ? 0 : Math.max(...selected.map((chosen) => similarity(b, chosen)))
      const aRank = recommendationQuality(a) * (1 - aDiversity * 0.5)
      const bRank = recommendationQuality(b) * (1 - bDiversity * 0.5)
      return (
        bRank - aRank ||
        recommendationQuality(b) - recommendationQuality(a) ||
        a.alphaId.localeCompare(b.alphaId)
      )
    })
    const next = remaining.shift()
    if (next) selected.push(next)
  }
  if (selected.length < MAX_RECOMMENDED_CANDIDATES) {
    const fallback = rows
      .filter((candidate) => !selected.some((chosen) => chosen.alphaId === candidate.alphaId))
      .toSorted(
        (a, b) =>
          recommendationQuality(b) - recommendationQuality(a) || a.alphaId.localeCompare(b.alphaId),
      )
    selected.push(...fallback.slice(0, MAX_RECOMMENDED_CANDIDATES - selected.length))
  }
  return selected
}

function splitBySharpe(selected: OsmosisCandidate[]) {
  const ordered = [...selected].sort((a, b) => a.alphaId.localeCompare(b.alphaId))
  const weights = ordered.map((candidate) => recommendationQuality(candidate))
  if (
    ordered.length !== ALPHAS_PER_SCOPE ||
    weights.some((weight) => !Number.isFinite(weight) || weight <= 0)
  )
    return null
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
  const distributable = SCOPE_TARGET - ordered.length
  const raw = weights.map((weight) => (distributable * weight) / totalWeight)
  const allocations = raw.map((points) => Math.floor(points) + 1)
  const remainder = SCOPE_TARGET - allocations.reduce((sum, points) => sum + points, 0)
  const priority = raw
    .map((points, index) => ({ index, fraction: points - Math.floor(points) }))
    .toSorted((a, b) => {
      const byFraction = b.fraction - a.fraction
      if (byFraction) return byFraction
      return (ordered[a.index]?.alphaId ?? '').localeCompare(ordered[b.index]?.alphaId ?? '')
    })
  for (let index = 0; index < remainder; index++) {
    const target = priority[index]
    if (target) allocations[target.index] = (allocations[target.index] ?? 0) + 1
  }
  return Object.fromEntries(
    ordered.map((candidate, index) => [candidate.alphaId, allocations[index] ?? 1]),
  )
}

export function OsmosisAllocatorScreen() {
  const client = useQueryClient()
  const review = useOsmosisReview()
  const scopeSummary = useQuery({
    queryKey: ['osmosis-scopes'],
    queryFn: () => osmosisAllocator.allocations(),
    staleTime: 60_000,
    retry: false,
  })
  const [candidateCache, setCandidateCache] = useState<Record<string, OsmosisCandidate[]>>({})
  const [loadedScopes, setLoadedScopes] = useState<ReadonlySet<string>>(new Set())
  const [confirmOpen, setConfirmOpen] = useState(false)
  const scopes = scopeSummary.data?.scopes ?? []
  const selectedScopeKey = scopes.some(
    (scope) => keyOf(scope.region, scope.delay) === review.activeScopeKey,
  )
    ? review.activeScopeKey
    : keyOf(scopes[0]?.region ?? 'USA', scopes[0]?.delay ?? 1)
  const [selectedRegion, selectedDelay] = selectedScopeKey.split('|')
  const allocation = useQuery({
    queryKey: ['osmosis-candidates', selectedScopeKey],
    queryFn: () => osmosisAllocator.allocations(selectedRegion, Number(selectedDelay)),
    enabled: scopes.length > 0 && Boolean(selectedRegion && selectedDelay),
    staleTime: 60_000,
    retry: false,
  })
  const candidates = Object.values(candidateCache).flat()
  const scopeCandidates = candidateCache[selectedScopeKey] ?? []
  const shortlistIds = review.shortlistedByScope[selectedScopeKey] ?? []
  const shortlisted = new Set(shortlistIds)
  const selectedIds = new Set(review.selectedByScope[selectedScopeKey] ?? [])
  const selectedInScope = scopeCandidates.filter((candidate) => selectedIds.has(candidate.alphaId))
  const shortlistedCandidates = scopeCandidates.filter((candidate) =>
    shortlisted.has(candidate.alphaId),
  )
  const view = review.viewByScope[selectedScopeKey] ?? (shortlistIds.length ? 'shortlist' : 'all')
  const visibleCandidates = view === 'shortlist' ? shortlistedCandidates : scopeCandidates

  useEffect(() => {
    if (!allocation.data) return
    setCandidateCache((current) => ({
      ...current,
      [selectedScopeKey]: allocation.data.candidates,
    }))
    setLoadedScopes((current) => new Set(current).add(selectedScopeKey))
    review.initializeScope(
      selectedScopeKey,
      allocation.data.candidates
        .filter((candidate) => candidate.osmosisPoints > 0)
        .map((candidate) => candidate.alphaId),
      Object.fromEntries(
        allocation.data.candidates.map((candidate) => [candidate.alphaId, candidate.osmosisPoints]),
      ),
    )
  }, [allocation.data, selectedScopeKey, review])

  const scopeStates = useMemo(() => {
    return scopes.map((scope) => {
      const id = keyOf(scope.region, scope.delay)
      const rows = candidateCache[id] ?? []
      if (!loadedScopes.has(id) || (rows.length === 0 && scope.alphas > 0)) {
        return {
          ...scope,
          activeCount: scope.alphas,
          draftPoints: scope.pointsAllocated,
          valid:
            scope.alphas === 0 ||
            (scope.alphas === ALPHAS_PER_SCOPE && scope.pointsAllocated === SCOPE_TARGET),
        }
      }
      const active = rows.filter((candidate) => (review.draftPoints[candidate.alphaId] ?? 0) > 0)
      const points = active.reduce(
        (sum, candidate) => sum + (review.draftPoints[candidate.alphaId] ?? 0),
        0,
      )
      const valid =
        active.length === 0 || (active.length === ALPHAS_PER_SCOPE && points === SCOPE_TARGET)
      return { ...scope, activeCount: active.length, draftPoints: points, valid }
    })
  }, [candidateCache, loadedScopes, review.draftPoints, scopes])
  const activeScopes = scopeStates.filter((scope) => scope.activeCount > 0)
  const invalidScopes = activeScopes.filter((scope) => !scope.valid)
  const unknownPoints = candidates.some((candidate) => !candidate.pointsReported)
  const invalidPointValues = candidates.some((candidate) => {
    const value = review.draftPoints[candidate.alphaId] ?? 0
    return !Number.isInteger(value) || value < 0 || value > SCOPE_TARGET
  })
  const updates = candidates.filter(
    (candidate) => (review.draftPoints[candidate.alphaId] ?? 0) !== candidate.osmosisPoints,
  )
  const planValid =
    activeScopes.length >= MIN_SCOPES &&
    invalidScopes.length === 0 &&
    !unknownPoints &&
    !invalidPointValues &&
    activeScopes.every((scope) => scope.activeCount === ALPHAS_PER_SCOPE)
  const scopeColumns: Column<ScopePlanRow>[] = [
    {
      key: 'scope',
      header: 'Scope',
      width: 'minmax(120px,1fr)',
      cell: (scope) => labelOf(scope.region, scope.delay),
    },
    {
      key: 'current',
      header: 'Current',
      align: 'right',
      width: 'minmax(140px,1fr)',
      cell: (scope) => `${fmt.int(scope.pointsAllocated)} pts · ${fmt.int(scope.alphas)} alphas`,
    },
    {
      key: 'staged',
      header: 'Staged',
      align: 'right',
      width: 'minmax(140px,1fr)',
      cell: (scope) => `${fmt.int(scope.draftPoints)} pts · ${fmt.int(scope.activeCount)} alphas`,
    },
    {
      key: 'status',
      header: 'Status',
      width: 'minmax(160px,1fr)',
      cell: (scope) =>
        scope.activeCount === 0
          ? 'Unused'
          : scope.valid
            ? 'Ready'
            : scope.activeCount !== ALPHAS_PER_SCOPE
              ? `Needs exactly ${ALPHAS_PER_SCOPE} alphas`
              : 'Needs exactly 100,000 points',
    },
  ]

  const save = useMutation({
    mutationFn: async () => {
      const applied: string[] = []
      const failed: { alphaId: string; message: string }[] = []
      for (const candidate of updates) {
        try {
          await osmosisAllocator.setPoints(
            candidate.alphaId,
            review.draftPoints[candidate.alphaId] ?? 0,
          )
          applied.push(candidate.alphaId)
        } catch (error) {
          failed.push({ alphaId: candidate.alphaId, message: errorMessage(error) })
        }
      }
      return { applied, failed }
    },
    onSuccess: ({ applied, failed }) => {
      setConfirmOpen(false)
      if (applied.length) {
        const appliedIds = new Set(applied)
        setCandidateCache((current) =>
          Object.fromEntries(
            Object.entries(current).map(([scope, rows]) => [
              scope,
              rows.map((candidate) =>
                appliedIds.has(candidate.alphaId)
                  ? {
                      ...candidate,
                      osmosisPoints: review.draftPoints[candidate.alphaId] ?? 0,
                      pointsReported: true,
                    }
                  : candidate,
              ),
            ]),
          ),
        )
        void client.invalidateQueries({ queryKey: ['osmosis-candidates'] })
        void client.invalidateQueries({ queryKey: ['osmosis-scopes'] })
      }
      if (failed.length) {
        toast.error(`${failed.length} Osmosis updates failed`, {
          description: `${applied.length} saved. First failure: ${failed[0]?.message}`,
        })
      } else {
        toast.success(`Saved ${applied.length} Osmosis point updates`)
      }
    },
  })

  const columns: Column<OsmosisCandidate>[] = [
    {
      key: 'alpha',
      header: 'Alpha',
      width: 'minmax(160px,1.2fr)',
      cell: (candidate) => (
        <a
          className="truncate text-link hover:underline"
          href={BRAIN_ALPHA_URL(candidate.alphaId)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {candidate.name || candidate.alphaId}
        </a>
      ),
    },
    {
      key: 'expression',
      header: 'Expression',
      width: 'minmax(260px,2fr)',
      cell: (candidate) => (
        <code className="num block truncate text-ink-subtle" title={candidate.expression ?? ''}>
          {candidate.expression || '—'}
        </code>
      ),
    },
    { key: 'type', header: 'Type', width: '90px', cell: (candidate) => candidate.type ?? '—' },
    {
      key: 'sharpe',
      header: 'Sharpe',
      align: 'right',
      width: '92px',
      cell: (candidate) => fmt.ratio(candidate.sharpe),
    },
    {
      key: 'constrained',
      header: 'Investability Sharpe',
      align: 'right',
      width: '132px',
      cell: (candidate) => fmt.ratio(candidate.investabilitySharpe),
    },
    {
      key: 'turnover',
      header: 'Turnover',
      align: 'right',
      width: '94px',
      cell: (candidate) => fmt.pct(candidate.turnover),
    },
    {
      key: 'turnoverBucket',
      header: 'Turnover bucket',
      width: '128px',
      cell: (candidate) =>
        candidate.turnover === null
          ? 'Unknown'
          : candidate.turnover < 0.1
            ? '<10%'
            : candidate.turnover <= 0.2
              ? '10–20%'
              : '>20% · cost review',
    },
    {
      key: 'drawdown',
      header: 'Drawdown',
      align: 'right',
      width: '94px',
      cell: (candidate) => fmt.pct(candidate.drawdown),
    },
    {
      key: 'neutralization',
      header: 'Neutralization',
      width: '120px',
      cell: (candidate) => candidate.neutralization ?? '—',
    },
    {
      key: 'correlation',
      header: 'Top Corr.',
      align: 'right',
      width: '88px',
      cell: (candidate) => fmt.ratio(candidate.correlation),
    },
    {
      key: 'reason',
      header: 'Recommendation evidence',
      width: 'minmax(210px,1.3fr)',
      cell: (candidate) =>
        shortlisted.has(candidate.alphaId)
          ? `Candidate · ${recommendationReason(candidate, scopeCandidates)}`
          : recommendationReason(candidate, scopeCandidates),
    },
    {
      key: 'shortlist',
      header: 'Review mark',
      width: '110px',
      cell: (candidate) => (
        <Button
          size="sm"
          variant={shortlisted.has(candidate.alphaId) ? 'secondary' : 'ghost'}
          aria-label={`${shortlisted.has(candidate.alphaId) ? 'Remove' : 'Mark'} ${candidate.alphaId} ${shortlisted.has(candidate.alphaId) ? 'from' : 'for'} Osmosis review`}
          onClick={() =>
            review.setShortlisted(
              selectedScopeKey,
              candidate.alphaId,
              !shortlisted.has(candidate.alphaId),
            )
          }
          disabled={
            !shortlisted.has(candidate.alphaId) && shortlistIds.length >= MAX_RECOMMENDED_CANDIDATES
          }
        >
          {shortlisted.has(candidate.alphaId) ? 'Remove mark' : 'Mark'}
        </Button>
      ),
    },
    {
      key: 'categories',
      header: 'Pyramids / Categories',
      width: 'minmax(160px,1fr)',
      cell: (candidate) => candidate.pyramids.join(', ') || '—',
    },
    {
      key: 'fields',
      header: 'Fields',
      width: 'minmax(140px,1fr)',
      cell: (candidate) => candidate.dataFields.join(', ') || '—',
    },
    {
      key: 'operators',
      header: 'Operators',
      width: 'minmax(160px,1fr)',
      cell: (candidate) => candidate.operators.join(', ') || '—',
    },
    {
      key: 'current',
      header: 'Current',
      align: 'right',
      width: '92px',
      cell: (candidate) =>
        candidate.pointsReported ? fmt.int(candidate.osmosisPoints) : 'Unknown',
    },
    {
      key: 'recommended',
      header: 'Staged Points',
      align: 'right',
      width: '122px',
      cell: (candidate) => (
        <Input
          aria-label={`Staged Osmosis points for ${candidate.alphaId}`}
          type="number"
          min={0}
          max={SCOPE_TARGET}
          step={1}
          disabled={!candidate.pointsReported}
          className="h-7 text-right"
          value={review.draftPoints[candidate.alphaId] ?? 0}
          onChange={(event) =>
            review.setPoints(
              candidate.alphaId,
              event.target.value === '' ? 0 : Number(event.target.value),
            )
          }
        />
      ),
    },
  ]

  const recommend = () => {
    const suggested = recommendAlphas(scopeCandidates)
    review.recommend(
      selectedScopeKey,
      suggested.map((candidate) => candidate.alphaId),
    )
  }

  const stageScope = (split: Record<string, number> | null) => {
    if (!split) return
    for (const candidate of scopeCandidates)
      review.setPoints(candidate.alphaId, split[candidate.alphaId] ?? 0)
  }

  return (
    <Page>
      <PageHeader
        title="Osmosis Allocator"
        description="Build diversified, cost-aware Alpha pools per region and delay. Review point totals before applying changes to BRAIN."
      />
      {scopeSummary.isPending ? (
        <Skeleton className="h-40 w-full" label="Loading Osmosis scope totals" />
      ) : scopeSummary.isError ? (
        <ErrorNotice error={scopeSummary.error} title="Osmosis scope totals could not load" />
      ) : (
        <>
          <Panel
            title="Scope requirements"
            description={`${activeScopes.length} active scopes · ${MIN_SCOPES} required · Exactly ${ALPHAS_PER_SCOPE} alphas and ${fmt.int(SCOPE_TARGET)} total points in each active scope`}
          >
            <DataTable
              rows={scopeStates}
              columns={scopeColumns}
              rowKey={(scope) => keyOf(scope.region, scope.delay)}
              label="Current and staged Osmosis scope allocations"
              maxHeight="36vh"
              rowHeight={34}
            />
          </Panel>

          {(unknownPoints ||
            activeScopes.length < MIN_SCOPES ||
            invalidScopes.length > 0 ||
            invalidPointValues) && (
            <Notice tone="warn" title="Allocation plan needs attention">
              {unknownPoints && 'Some per-alpha point values could not be verified. '}
              {invalidPointValues && 'Point values must be whole numbers from 0 to 100,000. '}
              {activeScopes.length < MIN_SCOPES &&
                `Add scopes until at least ${MIN_SCOPES} are active. `}
              {invalidScopes.length > 0 &&
                `${invalidScopes.length} active scopes need adjustment; see the scope table above.`}
            </Notice>
          )}

          <Panel
            title="Alpha allocation"
            description="Stage 1 finds up to 40 candidates from all submitted Alphas in this scope. It favors positive gross Sharpe, investability Sharpe, lower turnover, drawdown, and pool-level correlation, then penalizes overlap in fields, operators, categories, type, and neutralization. Stage 2 is your manual review of formulas and signal uniqueness: mark and remove candidates, then select exactly 10. After rerunning Alphas elsewhere, return to this saved shortlist and refresh metrics before allocation. Investability-drop and turnover screens, pairwise PnL/correlation review, MaxTradeOn reruns, and SuperAlpha simulations are later steps; none run here."
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  label="Allocation scope"
                  value={selectedScopeKey || null}
                  onChange={review.setActiveScope}
                  items={scopes.map((scope) => ({
                    value: keyOf(scope.region, scope.delay),
                    label: `${labelOf(scope.region, scope.delay)} · ${fmt.int(scope.pointsAllocated)} pts · ${fmt.int(scope.alphas)} alphas`,
                  }))}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!scopeCandidates.length}
                  onClick={recommend}
                >
                  Find diverse candidates
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={allocation.isFetching}
                  onClick={() => void allocation.refetch()}
                >
                  Refresh metrics
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={
                    selectedInScope.length !== ALPHAS_PER_SCOPE ||
                    selectedInScope.some(
                      (candidate) =>
                        !Number.isFinite(recommendationQuality(candidate)) ||
                        recommendationQuality(candidate) <= 0,
                    )
                  }
                  title="Distributes the total 100,000 points using investability Sharpe (gross Sharpe fallback), turnover, and drawdown; every Alpha receives at least one point."
                  onClick={() => stageScope(splitBySharpe(selectedInScope))}
                >
                  Weight by quality
                </Button>
              </div>
            }
            bodyClassName="flex flex-col gap-3"
          >
            {allocation.isPending ? (
              <Skeleton className="h-48 w-full" label={`Loading ${selectedScopeKey} alphas`} />
            ) : allocation.isError ? (
              <ErrorNotice error={allocation.error} title="Scope alphas could not load" />
            ) : scopeCandidates.length ? (
              <>
                {scopeCandidates.length < ALPHAS_PER_SCOPE && (
                  <Notice tone="warn" title="This scope has fewer than 10 submitted alphas">
                    The platform requirement cannot be met in this scope with the currently loaded
                    submitted Alpha pool.
                  </Notice>
                )}
                <Segmented
                  label="Osmosis candidate view"
                  items={CANDIDATE_VIEWS}
                  value={view}
                  onChange={(next) => review.setView(selectedScopeKey, next)}
                />
                {shortlistIds.length > 0 && (
                  <Notice
                    tone="info"
                    title={`${fmt.int(shortlistedCandidates.length)} marked candidates`}
                  >
                    Your shortlist is saved in this browser. Review the marked rows, remove weak
                    candidates, then select exactly {ALPHAS_PER_SCOPE} for allocation.
                  </Notice>
                )}
                <p className="text-body-compact text-ink-subtle">
                  {view === 'shortlist'
                    ? `${fmt.int(shortlistedCandidates.length)} shortlisted`
                    : `${fmt.int(scopeCandidates.length)} submitted Alphas`}
                  {view === 'shortlist' &&
                    ` · ${fmt.int(selectedInScope.length)} of ${ALPHAS_PER_SCOPE} selected for allocation`}
                </p>
                <DataTable
                  rows={visibleCandidates}
                  columns={columns}
                  rowKey={(candidate) => candidate.alphaId}
                  {...(view === 'shortlist'
                    ? {
                        selected: selectedIds,
                        onSelect: (alphaId: string, selected: boolean) => {
                          const selectedCount = selectedInScope.length
                          if (selected && selectedCount >= ALPHAS_PER_SCOPE) {
                            toast.warning(`A scope can contain exactly ${ALPHAS_PER_SCOPE} alphas.`)
                            return
                          }
                          review.setSelected(selectedScopeKey, alphaId, selected)
                        },
                      }
                    : {})}
                  empty={
                    view === 'shortlist'
                      ? 'No candidates marked. Find candidates or mark them from All submitted.'
                      : 'No submitted Alphas in this scope.'
                  }
                  label={`${selectedScopeKey} submitted alphas for Osmosis allocation`}
                  maxHeight="58vh"
                  rowHeight={42}
                />
              </>
            ) : (
              <Empty title="No submitted alphas in this scope" />
            )}
          </Panel>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-body-compact text-ink-subtle">
              {fmt.int(updates.length)} changed alpha allocations staged
            </span>
            <Button
              variant="primary"
              disabled={!planValid || updates.length === 0 || save.isPending}
              loading={save.isPending}
              onClick={() => setConfirmOpen(true)}
            >
              Review and apply changes
            </Button>
          </div>
          <Confirm
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title={`Apply ${fmt.int(updates.length)} Osmosis point changes?`}
            confirmLabel="Apply to BRAIN"
            pending={save.isPending}
            onConfirm={() => save.mutate()}
          >
            This sends individual Osmosis point updates to BRAIN. They can be changed again, but
            only the allocation locked Sunday at 23:59 EST is used for future weekly combos. Scope
            checks pass for the staged plan; review each point value above before confirming.
          </Confirm>
        </>
      )}
    </Page>
  )
}
