/** Review scope coverage, stage equal point allocations, then explicitly apply them to BRAIN. */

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
  Skeleton,
} from '@/ui/kit'
import { Confirm, Select } from '@/ui/overlay'
import { type Column, DataTable } from '@/ui/table'
import { osmosisAllocator, type OsmosisCandidate, type OsmosisScope } from './api'

const SCOPE_TARGET = 100_000
const ALPHAS_PER_SCOPE = 10
const MIN_SCOPES = 3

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
  const raw = candidate.sharpe
  const constrained = candidate.investabilitySharpe
  const unique = uniqueFields(candidate, rows)
  if (
    raw !== null &&
    raw > 0 &&
    constrained !== null &&
    constrained <= raw * 0.4 &&
    !unique
  )
    return 'Investability Sharpe drops by at least 60%'
  if ((candidate.turnover ?? 0) > 0.2)
    return constrained === null
      ? 'Over 20% turnover; constrained Sharpe unavailable for manual review'
      : 'Over 20% turnover; manually review constrained Sharpe robustness'
  if (scoreOf(candidate) <= 0) return 'No positive available Sharpe'
  if (candidate.investabilitySharpe === null) return 'Ranked by gross Sharpe; constrained Sharpe unavailable'
  return unique ? 'Unique data field in this scope' : 'Ranked by investability Sharpe'
}

function shortlist(rows: OsmosisCandidate[]) {
  return rows
    .filter((candidate) => {
      const raw = candidate.sharpe
      const constrained = candidate.investabilitySharpe
      const unique = uniqueFields(candidate, rows)
      const severeDrop =
        raw !== null && raw > 0 && constrained !== null && constrained <= raw * 0.4 && !unique
      const highTurnover = (candidate.turnover ?? 0) > 0.2
      return scoreOf(candidate) > 0 && !severeDrop && !highTurnover
    })
    .toSorted((a, b) => scoreOf(b) - scoreOf(a))
    .slice(0, ALPHAS_PER_SCOPE)
}

function splitEvenly(alphaIds: string[]) {
  const ordered = [...alphaIds].sort()
  const base = Math.floor(SCOPE_TARGET / ordered.length)
  const remainder = SCOPE_TARGET % ordered.length
  return Object.fromEntries(
    ordered.map((alphaId, index) => [alphaId, base + (index < remainder ? 1 : 0)]),
  )
}

function splitBySharpe(selected: OsmosisCandidate[]) {
  const ordered = [...selected].sort((a, b) => a.alphaId.localeCompare(b.alphaId))
  const weights = ordered.map((candidate) => scoreOf(candidate))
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
  return Object.fromEntries(ordered.map((candidate, index) => [candidate.alphaId, allocations[index] ?? 1]))
}

export function OsmosisAllocatorScreen() {
  const client = useQueryClient()
  const scopeSummary = useQuery({
    queryKey: ['osmosis-scopes'],
    queryFn: () => osmosisAllocator.allocations(),
    staleTime: 60_000,
    retry: false,
  })
  const [scopeKey, setScopeKey] = useState('')
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  const [draft, setDraft] = useState<Record<string, number>>({})
  const [candidateCache, setCandidateCache] = useState<Record<string, OsmosisCandidate[]>>({})
  const [loadedScopes, setLoadedScopes] = useState<ReadonlySet<string>>(new Set())
  const [confirmOpen, setConfirmOpen] = useState(false)
  const scopes = scopeSummary.data?.scopes ?? []
  const selectedScopeKey = scopes.some((scope) => keyOf(scope.region, scope.delay) === scopeKey)
    ? scopeKey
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
  const selectedInScope = scopeCandidates.filter((candidate) => selectedIds.has(candidate.alphaId))

  useEffect(() => {
    if (!allocation.data) return
    setCandidateCache((current) => ({
      ...current,
      [selectedScopeKey]: allocation.data.candidates,
    }))
    setLoadedScopes((current) => new Set(current).add(selectedScopeKey))
    setDraft((current) => {
      const next = { ...current }
      for (const candidate of allocation.data.candidates) {
        if (!(candidate.alphaId in next)) next[candidate.alphaId] = candidate.osmosisPoints
      }
      return next
    })
    setSelectedIds((current) => {
      const next = new Set(current)
      for (const candidate of allocation.data.candidates) {
        if (candidate.osmosisPoints > 0) next.add(candidate.alphaId)
      }
      return next
    })
  }, [allocation.data, selectedScopeKey])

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
      const active = rows.filter((candidate) => (draft[candidate.alphaId] ?? 0) > 0)
      const points = active.reduce((sum, candidate) => sum + (draft[candidate.alphaId] ?? 0), 0)
      const valid = active.length === 0 || (active.length === ALPHAS_PER_SCOPE && points === SCOPE_TARGET)
      return { ...scope, activeCount: active.length, draftPoints: points, valid }
    })
  }, [candidateCache, draft, loadedScopes, scopes])
  const activeScopes = scopeStates.filter((scope) => scope.activeCount > 0)
  const invalidScopes = activeScopes.filter((scope) => !scope.valid)
  const unknownPoints = candidates.some((candidate) => !candidate.pointsReported)
  const invalidPointValues = candidates.some((candidate) => {
    const value = draft[candidate.alphaId] ?? 0
    return !Number.isInteger(value) || value < 0 || value > SCOPE_TARGET
  })
  const updates = candidates.filter(
    (candidate) => (draft[candidate.alphaId] ?? 0) !== candidate.osmosisPoints,
  )
  const planValid =
    activeScopes.length >= MIN_SCOPES &&
    invalidScopes.length === 0 &&
    !unknownPoints &&
    !invalidPointValues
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
          await osmosisAllocator.setPoints(candidate.alphaId, draft[candidate.alphaId] ?? 0)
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
                      osmosisPoints: draft[candidate.alphaId] ?? 0,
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
      cell: (candidate) => recommendationReason(candidate, scopeCandidates),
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
      cell: (candidate) => (candidate.pointsReported ? fmt.int(candidate.osmosisPoints) : 'Unknown'),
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
          value={draft[candidate.alphaId] ?? 0}
          onChange={(event) =>
            setDraft((current) => ({
              ...current,
              [candidate.alphaId]: event.target.value === '' ? 0 : Number(event.target.value),
            }))
          }
        />
      ),
    },
  ]

  const recommend = () => {
    const suggested = shortlist(scopeCandidates)
    const replaceIds = new Set(scopeCandidates.map((candidate) => candidate.alphaId))
    setSelectedIds(
      (current) =>
        new Set([
          ...[...current].filter((id) => !replaceIds.has(id)),
          ...suggested.map((candidate) => candidate.alphaId),
        ]),
    )
  }

  const stageScope = (split: Record<string, number> | null) => {
    if (!split) return
    setDraft((current) => ({
      ...current,
      ...Object.fromEntries(
        scopeCandidates.map((candidate) => [candidate.alphaId, split[candidate.alphaId] ?? 0]),
      ),
    }))
  }

  return (
    <Page>
      <PageHeader
        title="Osmosis Allocator"
        description="Review scope coverage, compare alpha quality, stage a diversified allocation, and explicitly apply changes to BRAIN."
      />
      {scopeSummary.isPending ? (
        <Skeleton className="h-40 w-full" label="Loading Osmosis scope totals" />
      ) : scopeSummary.isError ? (
        <ErrorNotice error={scopeSummary.error} title="Osmosis scope totals could not load" />
      ) : (
        <>
          <Panel
            title="Scope requirements"
            description={`${activeScopes.length} active scopes · ${MIN_SCOPES} required · Exactly ${ALPHAS_PER_SCOPE} alphas and ${fmt.int(SCOPE_TARGET)} points in each active scope`}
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

          {(unknownPoints || activeScopes.length < MIN_SCOPES || invalidScopes.length > 0 || invalidPointValues) && (
            <Notice tone="warn" title="Allocation plan needs attention">
              {unknownPoints && 'Some per-alpha point values could not be verified. '}
              {invalidPointValues && 'Point values must be whole numbers from 0 to 100,000. '}
              {activeScopes.length < MIN_SCOPES && `Add scopes until at least ${MIN_SCOPES} are active. `}
              {invalidScopes.length > 0 && `${invalidScopes.length} active scopes need adjustment; see the scope table above.`}
            </Notice>
          )}

          <Panel
            title="Alpha allocation"
            description="Recommendations rank positive investability-constrained Sharpe first, fall back to gross Sharpe when unavailable, and flag 60% Sharpe drops and >20% turnover for manual review. Review field/operator variety and correlation before applying."
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  label="Allocation scope"
                  value={selectedScopeKey || null}
                  onChange={setScopeKey}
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
                  Recommend top 10
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={selectedInScope.length !== ALPHAS_PER_SCOPE}
                  onClick={() =>
                    stageScope(
                      splitEvenly(selectedInScope.map((candidate) => candidate.alphaId)),
                    )
                  }
                >
                  Equal split
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={
                    selectedInScope.length !== ALPHAS_PER_SCOPE ||
                    selectedInScope.some((candidate) => !Number.isFinite(scoreOf(candidate)) || scoreOf(candidate) <= 0)
                  }
                  title="Weights points by investability Sharpe, falling back to gross Sharpe when unavailable; reserves one point per alpha."
                  onClick={() => stageScope(splitBySharpe(selectedInScope))}
                >
                  Weight by Sharpe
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
                <p className="text-body-compact text-ink-subtle">
                  {fmt.int(selectedInScope.length)} of {ALPHAS_PER_SCOPE} selected · Investability Sharpe is the primary
                  ranking signal; correlation and diversity remain visible for your review.
                </p>
                <DataTable
                  rows={scopeCandidates}
                  columns={columns}
                  rowKey={(candidate) => candidate.alphaId}
                  selected={selectedIds}
                  onSelect={(alphaId, selected) =>
                    setSelectedIds((current) => {
                      const next = new Set(current)
                      if (selected) {
                        const selectedCount = scopeCandidates.filter((candidate) =>
                          next.has(candidate.alphaId),
                        ).length
                        if (selectedCount >= ALPHAS_PER_SCOPE) {
                          toast.warning(`A scope can contain at most ${ALPHAS_PER_SCOPE} alphas.`)
                          return current
                        }
                        next.add(alphaId)
                      }
                      else next.delete(alphaId)
                      return next
                    })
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