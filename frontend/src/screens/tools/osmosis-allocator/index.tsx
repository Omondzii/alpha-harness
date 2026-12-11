/** Review scope coverage, stage quality-weighted point allocations, then apply them to BRAIN. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ExternalLinkIcon,
  EyeIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RotateCwIcon,
  XIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { auth } from '@/api/core'
import { ApiError, errorMessage } from '@/api/http'
import { fmt } from '@/lib/format'
import { alpha as alphaApi } from '@/screens/alpha/api'
import { payments } from '@/screens/payments/api'
import { BRAIN_ALPHA_URL } from '@/screens/pool/api'
import { portfolio } from '@/screens/portfolio/api'
import {
  Button,
  Empty,
  ErrorNotice,
  Input,
  Metric,
  Notice,
  Page,
  PageHeader,
  Panel,
  Segmented,
  Skeleton,
} from '@/ui/kit'
import { Confirm, Dialog, Select, Tooltip } from '@/ui/overlay'
import { type Column, DataTable } from '@/ui/table'
import { type OsmosisCandidate, type OsmosisScope, osmosisAllocator } from './api'
import { type OsmosisCandidateView, type OsmosisStage2Run, useOsmosisReview } from './state'

const SCOPE_TARGET = 100_000
const ALPHAS_PER_SCOPE = 10
const MAX_RECOMMENDED_CANDIDATES = 40
const MIN_SCOPES = 3
const SIMULATION_POLL_MS = 3_000
const ACTIVE_SIMULATION_STATUSES = new Set(['QUEUED', 'PENDING', 'RUNNING'])
const ACTIVE_STAGE2_JOBS = new Set<string>()
const CANDIDATE_VIEWS: { value: OsmosisCandidateView; label: string }[] = [
  { value: 'shortlist', label: 'Shortlist' },
  { value: 'all', label: 'All eligible' },
]

type ScopePlanRow = OsmosisScope & {
  activeCount: number
  draftPoints: number
  valid: boolean
}

const keyOf = (region: string, delay: number) => `${region}|${delay}`
const labelOf = (region: string, delay: number) => `${region} / D${delay}`
const allocationDateLabel = (iso: string) =>
  `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`
const scoreOf = (candidate: OsmosisCandidate) =>
  candidate.investabilitySharpe ?? candidate.sharpe ?? Number.NEGATIVE_INFINITY

function allocationErrorMessage(error: unknown) {
  const message = errorMessage(error)
  if (!(error instanceof ApiError)) return message
  const fields = error.body['fields']
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return message
  const details = Object.entries(fields)
    .map(([field, value]) => {
      const detail =
        typeof value === 'string'
          ? value
          : (() => {
              try {
                return JSON.stringify(value)
              } catch {
                return String(value)
              }
            })()
      return `${field}: ${detail}`
    })
    .join('; ')
  return details ? `${message} (${details.slice(0, 700)})` : message
}

function uniqueFields(candidate: OsmosisCandidate, rows: OsmosisCandidate[]) {
  return candidate.dataFields.some(
    (field) => rows.filter((other) => other.dataFields.includes(field)).length === 1,
  )
}

function uniqueDataset(candidate: OsmosisCandidate, rows: OsmosisCandidate[]) {
  return candidate.pyramids.some(
    (pyramid) => rows.filter((other) => other.pyramids.includes(pyramid)).length === 1,
  )
}

function uniqueSignal(candidate: OsmosisCandidate, rows: OsmosisCandidate[]) {
  return uniqueFields(candidate, rows) || uniqueDataset(candidate, rows)
}

function recommendationReason(candidate: OsmosisCandidate, rows: OsmosisCandidate[]) {
  const unique = uniqueSignal(candidate, rows)
  if (hasSevereDrop(candidate) && !unique) return 'Investability Sharpe drops by at least 60%'
  if ((candidate.turnover ?? 0) > 0.2)
    return isRobustHighTurnover(candidate)
      ? 'Robust constrained Sharpe; review >20% turnover costs'
      : 'Over 20% turnover without robust constrained Sharpe; manual review'
  if (scoreOf(candidate) <= 0) return 'No positive available Sharpe'
  if (candidate.investabilitySharpe === null)
    return 'Ranked by gross Sharpe; constrained Sharpe unavailable'
  return unique ? 'Unique dataset or field in this scope' : 'Ranked by investability Sharpe'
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
    const positiveSharpe = grossSharpe !== null ? grossSharpe > 0 : scoreOf(candidate) > 0
    return (
      positiveSharpe &&
      (!hasSevereDrop(candidate) || uniqueSignal(candidate, rows)) &&
      ((candidate.turnover ?? 0) <= 0.2 || isRobustHighTurnover(candidate))
    )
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

function splitByWeights(
  alphas: { alphaId: string; weight: number }[],
): Record<string, number> | null {
  const ordered = [...alphas].sort((a, b) => a.alphaId.localeCompare(b.alphaId))
  if (
    ordered.length !== ALPHAS_PER_SCOPE ||
    ordered.some((alpha) => !Number.isFinite(alpha.weight) || alpha.weight <= 0)
  )
    return null
  const totalWeight = ordered.reduce((sum, alpha) => sum + alpha.weight, 0)
  const raw = ordered.map((alpha) => ((SCOPE_TARGET - ordered.length) * alpha.weight) / totalWeight)
  const allocations = raw.map((points) => Math.floor(points) + 1)
  const remainder = SCOPE_TARGET - allocations.reduce((sum, points) => sum + points, 0)
  const priority = raw
    .map((points, index) => ({ index, fraction: points - Math.floor(points) }))
    .toSorted(
      (a, b) =>
        b.fraction - a.fraction ||
        (ordered[a.index]?.alphaId ?? '').localeCompare(ordered[b.index]?.alphaId ?? ''),
    )
  for (let index = 0; index < remainder; index++) {
    const target = priority[index]
    if (target) allocations[target.index] = (allocations[target.index] ?? 0) + 1
  }
  return Object.fromEntries(ordered.map((alpha, index) => [alpha.alphaId, allocations[index] ?? 1]))
}

function chooseBestTen(
  candidates: OsmosisCandidate[],
  runsByAlpha: Record<string, OsmosisStage2Run[]>,
  correlations: Record<string, Record<string, number | null>>,
) {
  const eligible = candidates
    .map((candidate) => {
      const run = runsByAlpha[candidate.alphaId]?.at(-1)
      const sharpe =
        run?.afterCostSharpe ?? run?.investabilitySharpe ?? run?.sharpe ?? Number.NEGATIVE_INFINITY
      return { candidate, run, sharpe }
    })
    .filter(
      (item) =>
        item.run?.status === 'complete' &&
        item.run.resultAlphaId !== null &&
        Number.isFinite(item.sharpe),
    )
  const selected: (typeof eligible)[number][] = []
  while (selected.length < ALPHAS_PER_SCOPE && eligible.length) {
    eligible.sort((left, right) => {
      const quality = (item: (typeof eligible)[number]) => {
        const run = item.run
        if (!run) return Number.NEGATIVE_INFINITY
        const unique = uniqueSignal(item.candidate, candidates)
        const severeInvestabilityDrop =
          run.sharpe !== null &&
          run.sharpe > 0 &&
          run.investabilitySharpe !== null &&
          run.investabilitySharpe <= run.sharpe * 0.4
        const constrainedScore = run.investabilitySharpe ?? run.sharpe ?? 0
        const turnoverPenalty =
          (run.turnover ?? 0) > 0.2 && constrainedScore <= 0
            ? 0.5
            : (run.turnover ?? 0) > 0.2
              ? 0.8
              : 1
        const investabilityPenalty = severeInvestabilityDrop && !unique ? 0.4 : 1
        const drawdownPenalty = 1 / (1 + Math.max(0, run.drawdown ?? 0) * 0.1)
        const resultAlphaId = run.resultAlphaId ?? ''
        const bestKnownCorrelation = selected
          .map((other) => correlations[resultAlphaId]?.[other.run?.resultAlphaId ?? ''])
          .filter((value): value is number => value !== null && value !== undefined)
        const unknownCorrelationPenalty =
          selected.length > 0 && bestKnownCorrelation.length === 0
            ? 1 - (item.candidate.correlation ?? 0) * 0.25
            : 1
        const correlationPenalty = selected.length
          ? 1 -
            Math.max(
              0,
              ...selected.map(
                (other) =>
                  correlations[item.run?.resultAlphaId ?? '']?.[other.run?.resultAlphaId ?? ''] ??
                  0,
              ),
            ) *
              0.5
          : 1
        return (
          Math.max(item.sharpe, 0.01) *
          turnoverPenalty *
          investabilityPenalty *
          drawdownPenalty *
          correlationPenalty *
          unknownCorrelationPenalty
        )
      }
      return (
        quality(right) - quality(left) ||
        right.sharpe - left.sharpe ||
        left.candidate.alphaId.localeCompare(right.candidate.alphaId)
      )
    })
    const next = eligible.shift()
    if (next && !selected.some((other) => other.run?.resultAlphaId === next.run?.resultAlphaId))
      selected.push(next)
  }
  return selected
}

function allocationWeights(
  selected: ReturnType<typeof chooseBestTen>,
  correlations: Record<string, Record<string, number | null>>,
) {
  return selected.map(({ candidate, run }, index) => {
    const score = Math.max(
      run?.afterCostSharpe ?? run?.investabilitySharpe ?? run?.sharpe ?? 0,
      0.01,
    )
    const turnoverPenalty = 1 - Math.min(Math.max(run?.turnover ?? 0, 0), 0.5) * 0.4
    const drawdownPenalty = 1 / (1 + Math.max(0, run?.drawdown ?? 0) * 0.1)
    const correlationPenalty =
      index === 0
        ? 1
        : 1 -
          Math.max(
            0,
            ...selected
              .slice(0, index)
              .map(
                (other) =>
                  correlations[run?.resultAlphaId ?? '']?.[other.run?.resultAlphaId ?? ''] ?? 0,
              ),
          ) *
            0.5
    return {
      alphaId: candidate.alphaId,
      weight: Math.max(score * turnoverPenalty * drawdownPenalty * correlationPenalty, 0.01),
    }
  })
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
  const [previewAlphaId, setPreviewAlphaId] = useState<string | null>(null)
  const [stage2Cores, setStage2Cores] = useState(2)
  const scopes = scopeSummary.data?.scopes ?? []
  const paymentHistory = useQuery({
    queryKey: ['payments'],
    queryFn: payments.overview,
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
  const paymentStartDate = useMemo(() => {
    const records = paymentHistory.data?.base.records ?? []
    return records
      .filter(
        (record) =>
          /^\d{4}-\d{2}-\d{2}$/.test(record.date) &&
          (record.regularAlpha ?? 0) + (record.superAlpha ?? 0) > 0,
      )
      .map((record) => record.date)
      .sort()[0]
  }, [paymentHistory.data?.base.records])
  const defaultScope = scopes.toSorted((left, right) => right.alphas - left.alphas)[0]
  const selectedScopeKey = scopes.some(
    (scope) => keyOf(scope.region, scope.delay) === review.activeScopeKey,
  )
    ? review.activeScopeKey
    : keyOf(defaultScope?.region ?? 'USA', defaultScope?.delay ?? 1)
  const [selectedRegion, selectedDelay] = selectedScopeKey.split('|')
  const selectedScopeLabel = labelOf(selectedRegion ?? 'USA', Number(selectedDelay ?? 1))
  const glbScope = selectedRegion === 'GLB'
  const allocation = useQuery({
    queryKey: ['osmosis-candidates', selectedScopeKey, paymentStartDate],
    queryFn: () =>
      osmosisAllocator.allocations(selectedRegion, Number(selectedDelay), paymentStartDate),
    enabled: scopes.length > 0 && Boolean(selectedRegion && selectedDelay && paymentStartDate),
    staleTime: 60_000,
    retry: false,
  })
  const scopeCandidates = candidateCache[selectedScopeKey] ?? []
  const eligibleScopeCandidates = scopeCandidates.filter(
    (candidate) =>
      paymentStartDate &&
      candidate.dateSubmitted &&
      candidate.dateSubmitted.slice(0, 10) >= paymentStartDate,
  )
  const shortlistIds = review.shortlistedByScope[selectedScopeKey] ?? []
  const recommendedIds = review.recommendedByScope[selectedScopeKey] ?? []
  const shortlisted = new Set(shortlistIds)
  const selectedIds = new Set(review.selectedByScope[selectedScopeKey] ?? [])
  const selectedInScope = eligibleScopeCandidates.filter((candidate) =>
    selectedIds.has(candidate.alphaId),
  )
  const shortlistOrder = new Map(recommendedIds.map((alphaId, index) => [alphaId, index]))
  const shortlistedCandidates = eligibleScopeCandidates
    .filter((candidate) => shortlisted.has(candidate.alphaId))
    .toSorted(
      (left, right) =>
        (shortlistOrder.get(left.alphaId) ?? Number.MAX_SAFE_INTEGER) -
        (shortlistOrder.get(right.alphaId) ?? Number.MAX_SAFE_INTEGER),
    )
  const stage2Selection = selectedInScope.filter((candidate) => shortlisted.has(candidate.alphaId))
  const selectedShortlistedCount = stage2Selection.length
  const stage2Job = review.stage2JobsByScope[selectedScopeKey]
  const stage2Runs = review.stage2RunsByScope[selectedScopeKey] ?? {}
  const stage2Correlations = review.stage2CorrelationsByScope[selectedScopeKey] ?? {}
  const stage2ComboSharpe = review.stage2ComboSharpeByScope[selectedScopeKey] ?? null
  const [runConfirmOpen, setRunConfirmOpen] = useState(false)
  const view = review.viewByScope[selectedScopeKey] ?? (shortlistIds.length ? 'shortlist' : 'all')
  const stage = review.stageByScope[selectedScopeKey] ?? 'review'
  const visibleCandidates = view === 'shortlist' ? shortlistedCandidates : eligibleScopeCandidates
  const previewCandidate = eligibleScopeCandidates.find(
    (candidate) => candidate.alphaId === previewAlphaId,
  )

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

  useEffect(() => {
    if (!eligibleScopeCandidates.length) return
    const currentShortlist = useOsmosisReview.getState().shortlistedByScope[selectedScopeKey]
    if (currentShortlist !== undefined) return
    const recommended = recommendAlphas(eligibleScopeCandidates).map(
      (candidate) => candidate.alphaId,
    )
    review.includeCandidates(selectedScopeKey, recommended)
  }, [eligibleScopeCandidates, selectedScopeKey, review])

  useEffect(() => {
    if (
      stage !== 'robustness' ||
      stage2Job?.status !== 'running' ||
      !stage2Job ||
      !paymentStartDate ||
      !scopeCandidates.length
    )
      return
    const runId = stage2Job.runId
    const jobKey = `${selectedScopeKey}:${runId}`
    if (ACTIVE_STAGE2_JOBS.has(jobKey)) return
    ACTIVE_STAGE2_JOBS.add(jobKey)
    const savedRuns = useOsmosisReview.getState().stage2RunsByScope[selectedScopeKey] ?? {}
    let completedCount = stage2Job.alphaIds.filter((alphaId) => {
      const saved = savedRuns[alphaId]?.findLast((run) => run.runId === runId)
      return saved?.status === 'complete' || saved?.status === 'failed'
    }).length
    let taskId = stage2Job.simulationTask

    const updateRun = (alphaId: string, update: Partial<OsmosisStage2Run>) =>
      review.updateStage2Run(selectedScopeKey, alphaId, runId, update)
    const updateJob = (update: Partial<NonNullable<typeof stage2Job>>) =>
      review.updateStage2Job(selectedScopeKey, update)
    const advance = (message: string | null = null) => {
      const current = useOsmosisReview.getState().stage2JobsByScope[selectedScopeKey]
      if (!current || current.runId !== runId) return
      completedCount += 1
      review.updateStage2Job(selectedScopeKey, {
        currentIndex: completedCount,
        message: message ?? current.message,
      })
    }

    const processStep = async (index: number) => {
      try {
        if (index >= stage2Job.alphaIds.length) {
          if (taskId) await alphaApi.releaseStage2Task(taskId)
          const currentRuns = useOsmosisReview.getState().stage2RunsByScope[selectedScopeKey] ?? {}
          const successful = stage2Job.alphaIds.flatMap((alphaId) => {
            const attempt = currentRuns[alphaId]?.findLast((run) => run.runId === runId)
            return attempt?.status === 'complete' && attempt.resultAlphaId
              ? [{ alphaId, resultAlphaId: attempt.resultAlphaId, attempt }]
              : []
          })
          if (successful.length < ALPHAS_PER_SCOPE) {
            updateJob({
              status: 'complete',
              message: `Only ${successful.length} simulations completed successfully; at least ${ALPHAS_PER_SCOPE} are needed to select the final allocation.`,
            })
            return
          }

          const portfolioResult = await portfolio.compute(
            successful.map((item) => item.resultAlphaId),
            5,
          )
          if (portfolioResult.missing.length) {
            updateJob({
              status: 'complete',
              message: `Pairwise correlation analysis is incomplete because PnL is missing for: ${portfolioResult.missing.join(', ')}. Sync or rerun those results before an automatic allocation can be prepared.`,
            })
            return
          }
          const correlations: Record<string, Record<string, number | null>> = {}
          for (const [rowIndex, alphaId] of portfolioResult.ids.entries()) {
            correlations[alphaId] = Object.fromEntries(
              portfolioResult.ids.map((otherId, columnIndex) => [
                otherId,
                portfolioResult.correlation[rowIndex]?.[columnIndex] ?? null,
              ]),
            )
          }
          const runBySourceId = Object.fromEntries(
            successful.map((item) => [item.alphaId, [item.attempt]]),
          )
          const sourceCandidates = stage2Job.alphaIds.flatMap((alphaId) => {
            const candidate = scopeCandidates.find((row) => row.alphaId === alphaId)
            return candidate ? [candidate] : []
          })
          const best = chooseBestTen(sourceCandidates, runBySourceId, correlations)
          if (best.length < ALPHAS_PER_SCOPE) {
            review.setStage2Analysis(selectedScopeKey, correlations, null)
            updateJob({
              status: 'complete',
              message: `Only ${best.length} completed Alpha results could be ranked for allocation; run more Stage 2 Alphas before approving points.`,
            })
            return
          }
          const recommended = best.map(({ candidate }) => candidate.alphaId)
          review.setRecommendedAlphas(selectedScopeKey, recommended)
          const pointSplit = splitByWeights(allocationWeights(best, correlations))
          if (!pointSplit) {
            updateJob({
              status: 'complete',
              message:
                'The best 10 were selected, but a valid 100,000-point split could not be calculated.',
            })
            return
          }
          review.setPointsMany(
            Object.fromEntries(
              scopeCandidates.map((candidate) => [
                candidate.alphaId,
                pointSplit[candidate.alphaId] ?? 0,
              ]),
            ),
          )
          const bestTenCombo = await portfolio.compute(
            best.flatMap(({ run }) => (run?.resultAlphaId ? [run.resultAlphaId] : [])),
            5,
          )
          review.setStage2Analysis(
            selectedScopeKey,
            correlations,
            bestTenCombo.afterCost?.inSample?.sharpe ?? null,
          )
          updateJob({
            status: 'complete',
            message: `Best 10 selected. The ${fmt.int(SCOPE_TARGET)}-point allocation is staged for your review; nothing has been submitted.`,
          })
          toast.success('Stage 2 finished. Review the best-10 allocation before submitting.')
          return
        }

        const alphaId = stage2Job.alphaIds[index]
        if (!alphaId) {
          updateJob({
            status: 'paused',
            message: 'The Stage 2 queue contains an invalid Alpha ID.',
          })
          return
        }
        const currentRuns = useOsmosisReview.getState().stage2RunsByScope[selectedScopeKey] ?? {}
        let attempt = currentRuns[alphaId]?.findLast((run) => run.runId === runId)
        if (!attempt) {
          updateJob({
            status: 'paused',
            message: `No saved simulation record exists for ${alphaId}.`,
          })
          return
        }
        if (attempt.status === 'submitting' && attempt.recordId === null) {
          updateRun(alphaId, {
            status: 'failed',
            message:
              'The browser was interrupted before the simulation record ID was saved. Start a fresh Stage 2 run to avoid a duplicate.',
          })
          advance()
          return
        }
        if (attempt.status === 'queued') {
          updateRun(alphaId, { status: 'submitting' })
          const source = await alphaApi.page(alphaId)
          const baseSettings = {
            ...source.alpha.settings,
            maxTrade: 'OFF',
            maxPosition: 'OFF',
          }
          const options = await auth.settingsOptions(baseSettings)
          const available = (name: string, value: string) =>
            options.fields[name]?.choices?.some((choice) => String(choice.value) === value) ?? false
          if (!available('maxTrade', 'ON')) {
            throw new Error('MaxTradeOn is not available for this Alpha scope.')
          }
          if (!available('maxPosition', 'OFF')) {
            throw new Error('MaxPosition cannot be disabled to run the MaxTradeOn comparison.')
          }
          const settings = { ...baseSettings, maxTrade: 'ON' }
          const validation = await auth.settingsOptions(settings)
          if (validation.missing.length || validation.problems.length) {
            throw new Error(
              [...validation.missing, ...validation.problems].join(' ') ||
                'BRAIN rejected the MaxTradeOn settings.',
            )
          }
          const currentJob = useOsmosisReview.getState().stage2JobsByScope[selectedScopeKey]
          if (!currentJob || currentJob.runId !== runId || currentJob.status !== 'running') {
            updateRun(alphaId, { status: 'queued' })
            return
          }
          const accepted =
            source.alpha.type === 'SUPER'
              ? await alphaApi.simulate(alphaId, {
                  mode: 'FULL',
                  reserveCore: false,
                  ...(taskId ? { task: taskId } : {}),
                  settings,
                  selection: source.alpha.selectionExpression ?? '',
                  combo: source.alpha.code ?? '',
                })
              : await alphaApi.simulate(alphaId, {
                  mode: 'FULL',
                  reserveCore: false,
                  ...(taskId ? { task: taskId } : {}),
                  settings,
                  regular: source.alpha.code ?? '',
                })
          updateRun(alphaId, { status: 'running', recordId: accepted.recordId })
          attempt = {
            ...attempt,
            status: 'running',
            recordId: accepted.recordId,
          }
        }

        if (attempt.status !== 'running' || attempt.recordId === null) {
          advance()
          return
        }
        let record = await alphaApi.simulation(attempt.recordId)
        while (ACTIVE_SIMULATION_STATUSES.has(record.status)) {
          const currentJob = useOsmosisReview.getState().stage2JobsByScope[selectedScopeKey]
          if (!currentJob || currentJob.runId !== runId || currentJob.status !== 'running') return
          await new Promise((resolve) => window.setTimeout(resolve, SIMULATION_POLL_MS))
          record = await alphaApi.simulation(attempt.recordId)
        }
        if (!['COMPLETE', 'WARNING', 'SKIPPED'].includes(record.status) || !record.alphaId) {
          updateRun(alphaId, {
            status: 'failed',
            resultAlphaId: record.alphaId,
            message: record.message || `Simulation ended with status ${record.status}.`,
          })
          advance()
          return
        }

        const result = await alphaApi.page(record.alphaId)
        let afterCostSharpe: number | null = null
        let resultMessage: string | null = record.message
        try {
          const afterCost = await alphaApi.afterCost(record.alphaId, 5)
          afterCostSharpe = afterCost.afterCost?.inSample?.sharpe ?? null
        } catch (error) {
          resultMessage = `After-cost metrics unavailable: ${errorMessage(error)}`
        }
        updateRun(alphaId, {
          status: 'complete',
          resultAlphaId: record.alphaId,
          message: resultMessage,
          sharpe: result.alpha.inSample?.sharpe ?? null,
          investabilitySharpe: result.alpha.investability?.sharpe ?? null,
          afterCostSharpe,
          turnover: result.alpha.inSample?.turnover ?? null,
          drawdown: result.alpha.inSample?.drawdown ?? null,
        })
        advance()
      } catch (error) {
        const alphaId = stage2Job.alphaIds[index]
        if (alphaId) {
          updateRun(alphaId, { status: 'failed', message: errorMessage(error) })
          advance(errorMessage(error))
        } else {
          updateJob({ status: 'paused', message: errorMessage(error) })
        }
      }
    }

    const runBulk = async () => {
      if (!taskId) {
        taskId = (await alphaApi.createStage2Task(stage2Job.cores || 2)).task
        updateJob({ simulationTask: taskId })
      }

      const savedRuns = useOsmosisReview.getState().stage2RunsByScope[selectedScopeKey] ?? {}
      const queueIds = stage2Job.alphaIds.filter((alphaId) => {
        const attempt = savedRuns[alphaId]?.findLast((run) => run.runId === runId)
        return attempt?.status === 'queued' || attempt?.status === 'submitting'
      })
      const existingRunning = stage2Job.alphaIds.flatMap((alphaId) => {
        const attempt = savedRuns[alphaId]?.findLast((run) => run.runId === runId)
        return attempt?.status === 'running' && attempt.recordId !== null
          ? [{ alphaId, recordId: attempt.recordId }]
          : []
      })

      const accepted = queueIds.length
        ? await alphaApi.simulateStage2Bulk(taskId, queueIds)
        : { outcomes: [] }
      const watch = async (alphaId: string, recordId: number) => {
        const currentJob = useOsmosisReview.getState().stage2JobsByScope[selectedScopeKey]
        if (!currentJob || currentJob.runId !== runId || currentJob.status !== 'running') return

        let record = await alphaApi.simulation(recordId)
        while (ACTIVE_SIMULATION_STATUSES.has(record.status)) {
          const current = useOsmosisReview.getState().stage2JobsByScope[selectedScopeKey]
          if (!current || current.runId !== runId || current.status !== 'running') return
          await new Promise((resolve) => window.setTimeout(resolve, SIMULATION_POLL_MS))
          record = await alphaApi.simulation(recordId)
        }
        if (!['COMPLETE', 'WARNING', 'SKIPPED'].includes(record.status) || !record.alphaId) {
          updateRun(alphaId, {
            status: 'failed',
            resultAlphaId: record.alphaId,
            message: record.message || `Simulation ended with status ${record.status}.`,
          })
          advance(record.message || `Simulation ended with status ${record.status}.`)
          return
        }

        const result = await alphaApi.page(record.alphaId)
        let afterCostSharpe: number | null = null
        let resultMessage: string | null = record.message
        try {
          const afterCost = await alphaApi.afterCost(record.alphaId, 5)
          afterCostSharpe = afterCost.afterCost?.inSample?.sharpe ?? null
        } catch (error) {
          resultMessage = `After-cost metrics unavailable: ${errorMessage(error)}`
        }
        updateRun(alphaId, {
          status: 'complete',
          resultAlphaId: record.alphaId,
          message: resultMessage,
          sharpe: result.alpha.inSample?.sharpe ?? null,
          investabilitySharpe: result.alpha.investability?.sharpe ?? null,
          afterCostSharpe,
          turnover: result.alpha.inSample?.turnover ?? null,
          drawdown: result.alpha.inSample?.drawdown ?? null,
        })
        advance()
      }

      await Promise.all([
        ...existingRunning.map(({ alphaId, recordId }) => watch(alphaId, recordId)),
        ...accepted.outcomes.map((outcome) => {
          updateRun(outcome.alphaId, {
            status: 'running',
            recordId: outcome.recordId,
            resultAlphaId: outcome.alphaIdResult,
          })
          return watch(outcome.alphaId, outcome.recordId)
        }),
      ])

      const current = useOsmosisReview.getState().stage2JobsByScope[selectedScopeKey]
      if (current?.runId === runId && current.status === 'running') {
        await processStep(stage2Job.alphaIds.length)
      }
    }
    void runBulk()
      .catch((error) =>
        updateJob({
          status: 'paused',
          message: `Could not prepare the bounded Stage 2 simulation task: ${errorMessage(error)}`,
        }),
      )
      .finally(() => ACTIVE_STAGE2_JOBS.delete(jobKey))
  }, [
    stage,
    stage2Job,
    selectedScopeKey,
    scopeCandidates,
    paymentStartDate,
    review.setPointsMany,
    review.setRecommendedAlphas,
    review.setStage2Analysis,
    review.updateStage2Job,
    review.updateStage2Run,
  ])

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
  const selectedScopeState = scopeStates.find(
    (scope) => keyOf(scope.region, scope.delay) === selectedScopeKey,
  )
  const selectedScopeUpdates = scopeCandidates.filter(
    (candidate) => (review.draftPoints[candidate.alphaId] ?? 0) !== candidate.osmosisPoints,
  )
  const selectedScopeUnknownPoints = scopeCandidates.some((candidate) => !candidate.pointsReported)
  const selectedScopeInvalidPointValues = scopeCandidates.some((candidate) => {
    const value = review.draftPoints[candidate.alphaId] ?? 0
    return !Number.isInteger(value) || value < 0 || value > SCOPE_TARGET
  })
  const selectedScopePlanValid =
    selectedScopeState?.activeCount === ALPHAS_PER_SCOPE &&
    selectedScopeState.draftPoints === SCOPE_TARGET &&
    !selectedScopeUnknownPoints &&
    !selectedScopeInvalidPointValues
  const existingScopeAllocationCount = scopeCandidates.filter(
    (candidate) => candidate.osmosisPoints > 0,
  ).length
  const submitBlockers = [
    ...(!scopeCandidates.length ? ['Load this scope’s Alpha allocation before submitting.'] : []),
    ...(selectedScopeUnknownPoints
      ? ['Some current Alpha point values in this scope could not be verified.']
      : []),
    ...(selectedScopeInvalidPointValues
      ? ['Point values in this scope must be whole numbers from 0 to 100,000.']
      : []),
    ...(selectedScopeState?.activeCount !== ALPHAS_PER_SCOPE
      ? [`${selectedScopeLabel} needs exactly ${ALPHAS_PER_SCOPE} allocated Alphas.`]
      : []),
    ...(selectedScopeState?.draftPoints !== SCOPE_TARGET
      ? [`${selectedScopeLabel} needs exactly ${fmt.int(SCOPE_TARGET)} points.`]
      : []),
    ...(selectedScopeUpdates.length === 0
      ? ['There are no point changes in this scope to submit.']
      : []),
  ]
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
    {
      key: 'lastAllocated',
      header: 'Last allocated (harness)',
      width: 'minmax(180px,1fr)',
      cell: (scope) => {
        const date = review.allocatedAtByScope[keyOf(scope.region, scope.delay)]
        return date ? allocationDateLabel(date) : 'Not recorded here'
      },
    },
  ]

  const save = useMutation({
    mutationFn: async () => {
      const applied: Record<string, number> = {}
      const failed: { alphaId: string; message: string }[] = []
      const setPoints = async (candidate: OsmosisCandidate, points: number) => {
        try {
          await osmosisAllocator.setPoints(candidate.alphaId, points)
          applied[candidate.alphaId] = points
        } catch (error) {
          failed.push({ alphaId: candidate.alphaId, message: allocationErrorMessage(error) })
        }
      }
      for (const candidate of scopeCandidates.filter((row) => row.osmosisPoints > 0)) {
        await setPoints(candidate, 0)
      }
      if (failed.length) return { applied, failed }

      for (const candidate of scopeCandidates) {
        const points = review.draftPoints[candidate.alphaId] ?? 0
        if (points > 0) await setPoints(candidate, points)
      }
      return { applied, failed }
    },
    onSuccess: ({ applied, failed }) => {
      setConfirmOpen(false)
      const appliedIds = new Set(Object.keys(applied))
      if (appliedIds.size) {
        setCandidateCache((current) =>
          Object.fromEntries(
            Object.entries(current).map(([scope, rows]) => [
              scope,
              rows.map((candidate) =>
                appliedIds.has(candidate.alphaId)
                  ? {
                      ...candidate,
                      osmosisPoints: applied[candidate.alphaId] ?? candidate.osmosisPoints,
                      pointsReported: true,
                    }
                  : candidate,
              ),
            ]),
          ),
        )
        if (!failed.length) {
          const now = new Date()
          const localDate = [
            now.getFullYear(),
            String(now.getMonth() + 1).padStart(2, '0'),
            String(now.getDate()).padStart(2, '0'),
          ].join('-')
          review.setScopeAllocatedAt(selectedScopeKey, localDate)
        }
        void client.invalidateQueries({ queryKey: ['osmosis-candidates'] })
        void client.invalidateQueries({ queryKey: ['osmosis-scopes'] })
      }
      if (failed.length) {
        toast.error(`${failed.length} Osmosis updates failed`, {
          description: `${appliedIds.size} updates were confirmed. First failure: ${failed[0]?.message}`,
        })
      } else {
        toast.success(`Saved ${appliedIds.size} Osmosis point updates`)
      }
    },
  })

  const columns: Column<OsmosisCandidate>[] = [
    {
      key: 'alpha',
      header: 'Alpha',
      width: 'minmax(160px,1.2fr)',
      cell: (candidate) => (
        <Tooltip
          content={
            <div className="flex max-w-sm flex-col gap-1">
              <span className="font-medium">{candidate.name || candidate.alphaId}</span>
              <code className="num line-clamp-3 break-all text-ink-subtle">
                {candidate.expression || 'Expression unavailable'}
              </code>
              <span className="num">
                Sharpe {fmt.ratio(candidate.sharpe)} · Investability{' '}
                {fmt.ratio(candidate.investabilitySharpe)} · Turnover {fmt.pct(candidate.turnover)}
              </span>
              <span>Click to preview; use the preview to eliminate or keep this Alpha.</span>
            </div>
          }
        >
          <button
            type="button"
            className="truncate text-left text-link hover:underline"
            onClick={() => setPreviewAlphaId(candidate.alphaId)}
            aria-label={`Preview Alpha ${candidate.name || candidate.alphaId}`}
          >
            {candidate.name || candidate.alphaId}
          </button>
        </Tooltip>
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
          ? `Candidate · ${recommendationReason(candidate, eligibleScopeCandidates)}`
          : recommendationReason(candidate, eligibleScopeCandidates),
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

  const includeCandidates = () => {
    const recommended = recommendAlphas(eligibleScopeCandidates).map(
      (candidate) => candidate.alphaId,
    )
    review.includeCandidates(selectedScopeKey, recommended)
  }

  const stageScope = (split: Record<string, number> | null) => {
    if (!split) return
    for (const candidate of scopeCandidates)
      review.setPoints(candidate.alphaId, split[candidate.alphaId] ?? 0)
  }

  const eliminate = (candidate: OsmosisCandidate) => {
    if (shortlisted.has(candidate.alphaId)) {
      review.setShortlisted(selectedScopeKey, candidate.alphaId, false)
      toast.success(`Eliminated ${candidate.alphaId} from the review shortlist`)
    } else {
      review.setShortlisted(selectedScopeKey, candidate.alphaId, true)
      toast.success(`Marked ${candidate.alphaId} for Osmosis review`)
    }
    setPreviewAlphaId(null)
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
            description={`Scopes are submitted independently: exactly ${ALPHAS_PER_SCOPE} Alphas and ${fmt.int(SCOPE_TARGET)} points per scope. Overall Osmosis eligibility requires ${MIN_SCOPES} valid scopes.`}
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

          {activeScopes.length < MIN_SCOPES && (
            <Notice tone="info" title="Overall Osmosis eligibility">
              {`You currently have ${activeScopes.length} active scopes. The platform requires ${MIN_SCOPES} valid scopes overall, but this does not block submitting the selected scope.`}
            </Notice>
          )}
          {stage === 'review' && scopeCandidates.length > 0 && !selectedScopePlanValid && (
            <Notice tone="warn" title={`${selectedScopeLabel} allocation is not ready`}>
              {submitBlockers.join(' ')} Complete this scope, then submit it independently; other
              scopes do not need to be ready first.
            </Notice>
          )}

          {stage === 'review' ? (
            <>
              <Panel
                title="Alpha allocation"
                description="Stage 1 includes every submitted Alpha from your first positive base-payment date onward. Preview candidates, eliminate the ones you do not want, and run Stage 2 on the remaining pool."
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
                      disabled={!eligibleScopeCandidates.length}
                      onClick={includeCandidates}
                    >
                      Re-select top 40 diverse Alphas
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
                {paymentStartDate && (
                  <Notice tone="info" title={`Eligible from ${fmt.date(paymentStartDate)}`}>
                    Only Alphas submitted on or after your first day with a positive base payment
                    are included. The diversified top 40 are selected by default; remove any
                    unwanted candidates manually before Stage 2.
                  </Notice>
                )}
                {paymentHistory.isPending ? (
                  <Skeleton className="h-48 w-full" label="Finding the first base-payment date" />
                ) : paymentHistory.isError ? (
                  <ErrorNotice
                    error={paymentHistory.error}
                    title="Base-payment history could not load"
                  />
                ) : !paymentStartDate ? (
                  <Notice tone="warn" title="No positive base payment found">
                    Stage 1 needs a first base-payment date to determine which submitted Alphas are
                    eligible. No candidates are included until BRAIN returns a positive base-payment
                    record.
                  </Notice>
                ) : allocation.isPending ? (
                  <Skeleton className="h-48 w-full" label={`Loading ${selectedScopeKey} alphas`} />
                ) : allocation.isError ? (
                  <ErrorNotice error={allocation.error} title="Scope alphas could not load" />
                ) : eligibleScopeCandidates.length ? (
                  <>
                    {eligibleScopeCandidates.length < ALPHAS_PER_SCOPE && (
                      <Notice tone="warn" title="This scope has fewer than 10 submitted alphas">
                        The platform requirement cannot be met in this scope with the currently
                        loaded submitted Alpha pool.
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
                        candidates, then keep at least {ALPHAS_PER_SCOPE} selected for Stage 2.
                      </Notice>
                    )}
                    <p className="text-body-compact text-ink-subtle">
                      {view === 'shortlist'
                        ? `${fmt.int(shortlistedCandidates.length)} shortlisted`
                        : `${fmt.int(eligibleScopeCandidates.length)} eligible Alphas`}
                      {view === 'shortlist' &&
                        ` · ${fmt.int(selectedInScope.length)} selected for Stage 2`}
                    </p>
                    <DataTable
                      rows={visibleCandidates}
                      columns={columns}
                      rowKey={(candidate) => candidate.alphaId}
                      {...(view === 'shortlist'
                        ? {
                            selected: selectedIds,
                            onSelect: (alphaId: string, selected: boolean) => {
                              const selectedCount = stage2Selection.length
                              if (
                                selected &&
                                !shortlisted.has(alphaId) &&
                                selectedCount >= shortlistIds.length
                              ) {
                                toast.warning('Only shortlisted Alphas can enter Stage 2.')
                                return
                              }
                              review.setSelected(selectedScopeKey, alphaId, selected)
                            },
                          }
                        : {})}
                      empty={
                        view === 'shortlist'
                          ? 'No candidates are marked. Re-select the diverse top 40 or mark candidates from All eligible.'
                          : 'No Alphas in this scope were submitted on or after the first base-payment date.'
                      }
                      label={`${selectedScopeKey} submitted alphas for Osmosis allocation`}
                      maxHeight="58vh"
                      rowHeight={42}
                    />
                  </>
                ) : (
                  <Empty title="No eligible Alphas in this scope" />
                )}
              </Panel>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-body-compact text-ink-subtle">
                  {fmt.int(selectedShortlistedCount)} shortlisted Alphas selected · at least{' '}
                  {ALPHAS_PER_SCOPE} required for Stage 2
                </span>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    disabled={
                      !selectedScopePlanValid || selectedScopeUpdates.length === 0 || save.isPending
                    }
                    loading={save.isPending}
                    onClick={() => setConfirmOpen(true)}
                  >
                    Review {selectedScopeLabel} allocation
                  </Button>
                  <Button
                    variant="primary"
                    disabled={selectedShortlistedCount < ALPHAS_PER_SCOPE}
                    title={
                      selectedShortlistedCount < ALPHAS_PER_SCOPE
                        ? `Select at least ${ALPHAS_PER_SCOPE} Alphas from the shortlist before continuing.`
                        : undefined
                    }
                    onClick={() => review.setStage(selectedScopeKey, 'robustness')}
                  >
                    Proceed to Stage 2
                    <ArrowRightIcon />
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <Panel
              title="Stage 2: Robustness simulations"
              description={`Run ${stage2Selection.length} or more selected Alphas using a ${stage2Job?.cores || stage2Cores}-core task allocation, compare full MaxTradeOn results, then review the automatically selected best 10 and point split.`}
              actions={
                <div className="flex flex-wrap gap-2">
                  {stage2Job?.status === 'running' ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => review.updateStage2Job(selectedScopeKey, { status: 'paused' })}
                    >
                      <PauseIcon />
                      Pause after current
                    </Button>
                  ) : stage2Job?.status === 'paused' ? (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() =>
                        review.updateStage2Job(selectedScopeKey, { status: 'running' })
                      }
                    >
                      <PlayIcon />
                      Resume Stage 2
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={stage2Selection.length < ALPHAS_PER_SCOPE}
                      onClick={() => setRunConfirmOpen(true)}
                    >
                      {stage2Job?.status === 'complete' ? <RotateCwIcon /> : <PlayIcon />}
                      {stage2Job?.status === 'complete' ? 'Run Stage 2 again' : 'Run Stage 2'}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => review.setStage(selectedScopeKey, 'review')}
                  >
                    <ArrowLeftIcon />
                    Back to Stage 1
                  </Button>
                </div>
              }
              bodyClassName="flex flex-col gap-4"
            >
              <Select
                label="Stage 2 core allocation"
                value={String(
                  stage2Job?.status === 'running' || stage2Job?.status === 'paused'
                    ? stage2Job.cores || 2
                    : stage2Cores,
                )}
                disabled={stage2Job?.status === 'running' || stage2Job?.status === 'paused'}
                onChange={(value) => {
                  if (value) setStage2Cores(Number(value))
                }}
                items={(glbScope ? [2, 3] : [1, 2, 3]).map((cores) => ({
                  value: String(cores),
                  label: `${cores} ${cores === 1 ? 'core' : 'cores'}`,
                }))}
              />
              <Notice
                tone={
                  stage2Job?.status === 'paused' ||
                  (stage2Job?.status === 'complete' && recommendedIds.length !== ALPHAS_PER_SCOPE)
                    ? 'warn'
                    : 'info'
                }
                title="Automatic simulation settings"
              >
                Runs use a {stage2Job?.cores || stage2Cores}-core task allocation in Full mode with
                MaxTradeOn enabled. Compatible regular Alpha requests can be packed into BRAIN
                multi-simulation batches when your account has that permission. If Lend idle cores
                is enabled in Settings, the scheduler may also lend Stage 2 spare cores. Results,
                record IDs, constrained metrics, after-cost Sharpe at 5 bps, and run status are
                saved in this browser. Original BRAIN Alpha settings are not changed. After the runs
                finish, the harness calculates pairwise PnL correlations and an equal-weight
                after-cost combo Sharpe, then stages a diversified best-10 allocation for approval.
                {stage2Job?.message && ` ${stage2Job.message}`}
              </Notice>
              {stage2Job && (
                <p className="text-body-compact text-ink-subtle" aria-live="polite">
                  {stage2Job.status === 'running'
                    ? `${fmt.int(stage2Job.currentIndex)} of ${fmt.int(stage2Job.alphaIds.length)} finished · ${stage2Job.cores}-core task allocation`
                    : stage2Job.status === 'paused'
                      ? `Paused after ${fmt.int(stage2Job.currentIndex)} of ${fmt.int(stage2Job.alphaIds.length)} finished`
                      : `Run complete · ${fmt.int(stage2Job.alphaIds.length)} Alphas attempted`}
                </p>
              )}
              <Panel title="Stage 2 Alpha runs" bodyClassName="p-0">
                <DataTable
                  rows={
                    stage2Job
                      ? stage2Job.alphaIds.flatMap((alphaId) => {
                          const candidate = scopeCandidates.find((row) => row.alphaId === alphaId)
                          return candidate ? [candidate] : []
                        })
                      : stage2Selection
                  }
                  columns={[
                    {
                      key: 'alpha',
                      header: 'Alpha',
                      width: 'minmax(160px,1fr)',
                      cell: (candidate) => candidate.name || candidate.alphaId,
                    },
                    {
                      key: 'status',
                      header: 'Run status',
                      width: '130px',
                      cell: (candidate) => {
                        const run = stage2Runs[candidate.alphaId]?.findLast(
                          (item) => item.runId === stage2Job?.runId,
                        )
                        return run?.status ?? 'Not run'
                      },
                    },
                    {
                      key: 'sharpe',
                      header: 'Run Sharpe',
                      align: 'right',
                      width: '100px',
                      cell: (candidate) => {
                        const run = stage2Runs[candidate.alphaId]?.findLast(
                          (item) => item.runId === stage2Job?.runId,
                        )
                        return fmt.ratio(run?.sharpe ?? null)
                      },
                    },
                    {
                      key: 'investability',
                      header: 'MaxTrade Sharpe',
                      align: 'right',
                      width: '140px',
                      cell: (candidate) => {
                        const run = stage2Runs[candidate.alphaId]?.findLast(
                          (item) => item.runId === stage2Job?.runId,
                        )
                        return fmt.ratio(run?.investabilitySharpe ?? null)
                      },
                    },
                    {
                      key: 'afterCost',
                      header: 'After-cost Sharpe',
                      align: 'right',
                      width: '140px',
                      cell: (candidate) => {
                        const run = stage2Runs[candidate.alphaId]?.findLast(
                          (item) => item.runId === stage2Job?.runId,
                        )
                        return fmt.ratio(run?.afterCostSharpe ?? null)
                      },
                    },
                    {
                      key: 'turnover',
                      header: 'Turnover',
                      align: 'right',
                      width: '100px',
                      cell: (candidate) => {
                        const run = stage2Runs[candidate.alphaId]?.findLast(
                          (item) => item.runId === stage2Job?.runId,
                        )
                        return fmt.pct(run?.turnover ?? null)
                      },
                    },
                    {
                      key: 'correlation',
                      header: 'Highest rerun corr.',
                      align: 'right',
                      width: '135px',
                      cell: (candidate) => {
                        const run = stage2Runs[candidate.alphaId]?.findLast(
                          (item) => item.runId === stage2Job?.runId,
                        )
                        const alphaId = run?.resultAlphaId
                        const values = alphaId
                          ? Object.entries(stage2Correlations[alphaId] ?? {})
                              .filter(([otherId]) => otherId !== alphaId)
                              .map(([, value]) => value)
                              .filter((value): value is number => value !== null)
                          : []
                        return values.length ? fmt.ratio(Math.max(...values)) : '—'
                      },
                    },
                    {
                      key: 'attempts',
                      header: 'Runs',
                      align: 'right',
                      width: '70px',
                      cell: (candidate) => fmt.int(stage2Runs[candidate.alphaId]?.length ?? 0),
                    },
                    {
                      key: 'result',
                      header: 'Simulation record',
                      width: '150px',
                      cell: (candidate) => {
                        const run = stage2Runs[candidate.alphaId]?.findLast(
                          (item) => item.runId === stage2Job?.runId,
                        )
                        return run?.recordId ? (
                          <div className="flex items-center gap-2">
                            <span className="num">Record #{run.recordId}</span>
                            {run.resultAlphaId && (
                              <Link
                                to="/alpha/$alphaId"
                                params={{ alphaId: run.resultAlphaId }}
                                className="text-link underline-offset-2 hover:underline"
                              >
                                Result
                              </Link>
                            )}
                          </div>
                        ) : run?.message ? (
                          <span title={run.message}>{run.message}</span>
                        ) : (
                          'Queued'
                        )
                      },
                    },
                  ]}
                  rowKey={(candidate) => candidate.alphaId}
                  label={`${selectedScopeKey} automatic robustness simulations`}
                  maxHeight="42vh"
                  rowHeight={42}
                />
              </Panel>
              {stage2Job?.status === 'complete' && recommendedIds.length === ALPHAS_PER_SCOPE && (
                <Panel
                  title={`Best 10 · proposed allocation · ${selectedScopeLabel}`}
                  description="The harness ranks after-cost Sharpe first (falling back to MaxTrade Sharpe, then gross Sharpe when unavailable), applies robustness and turnover penalties, and greedily reduces overlap using rerun PnL correlations. Points are staged only; approve before anything is sent to BRAIN."
                  bodyClassName="flex flex-col gap-3"
                >
                  <Notice tone="info" title={`${selectedScopeLabel} scope impact`}>
                    On approval, all {fmt.int(existingScopeAllocationCount)} currently allocated
                    Alpha{existingScopeAllocationCount === 1 ? '' : 's'} in this exact
                    region-and-delay scope will first be set to zero, then the proposed ten will be
                    assigned their points. Other scopes are unchanged unless you separately staged
                    changes there.
                  </Notice>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Metric
                      label="Equal-weight combo after-cost Sharpe · 5 bps"
                      value={fmt.ratio(stage2ComboSharpe)}
                    />
                    <Metric
                      label="Proposed allocation"
                      value={`${fmt.int(recommendedIds.reduce((sum, alphaId) => sum + (review.draftPoints[alphaId] ?? 0), 0))} / ${fmt.int(SCOPE_TARGET)} points`}
                    />
                  </div>
                  <DataTable
                    rows={recommendedIds.flatMap((alphaId) => {
                      const candidate = scopeCandidates.find((row) => row.alphaId === alphaId)
                      return candidate ? [candidate] : []
                    })}
                    columns={[
                      {
                        key: 'alpha',
                        header: 'Alpha',
                        width: 'minmax(190px,1fr)',
                        cell: (candidate) => (
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="num truncate" title={candidate.alphaId}>
                              {candidate.alphaId}
                            </span>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="shrink-0"
                              aria-label={`Preview Alpha ${candidate.alphaId}`}
                              title={`Preview ${candidate.alphaId}`}
                              onClick={() => setPreviewAlphaId(candidate.alphaId)}
                            >
                              <EyeIcon />
                              Preview
                            </Button>
                          </div>
                        ),
                      },
                      {
                        key: 'afterCost',
                        header: 'After-cost Sharpe',
                        align: 'right',
                        width: '140px',
                        cell: (candidate) =>
                          fmt.ratio(
                            stage2Runs[candidate.alphaId]?.findLast(
                              (item) => item.runId === stage2Job.runId,
                            )?.afterCostSharpe ?? null,
                          ),
                      },
                      {
                        key: 'maxCorrelation',
                        header: 'Highest pair correlation',
                        align: 'right',
                        width: '150px',
                        cell: (candidate) => {
                          const run = stage2Runs[candidate.alphaId]?.findLast(
                            (item) => item.runId === stage2Job.runId,
                          )
                          const resultId = run?.resultAlphaId
                          const correlations = resultId
                            ? Object.entries(stage2Correlations[resultId] ?? {})
                                .filter(([otherId]) => otherId !== resultId)
                                .map(([, value]) => value)
                                .filter((value): value is number => value !== null)
                            : []
                          return correlations.length ? fmt.ratio(Math.max(...correlations)) : '—'
                        },
                      },
                      {
                        key: 'points',
                        header: 'Proposed points',
                        align: 'right',
                        width: '140px',
                        cell: (candidate) => fmt.int(review.draftPoints[candidate.alphaId] ?? 0),
                      },
                    ]}
                    rowKey={(candidate) => candidate.alphaId}
                    label={`${selectedScopeKey} proposed Osmosis allocation`}
                    rowHeight={42}
                  />
                  {submitBlockers.length > 0 && (
                    <Notice tone="warn" title="Review cannot be submitted yet">
                      {submitBlockers.join(' ')}
                    </Notice>
                  )}
                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      disabled={
                        !selectedScopePlanValid ||
                        selectedScopeUpdates.length === 0 ||
                        save.isPending
                      }
                      loading={save.isPending}
                      onClick={() => setConfirmOpen(true)}
                    >
                      Review and submit point allocation
                    </Button>
                  </div>
                </Panel>
              )}
              {stage2Job?.status === 'complete' &&
                stage2Job.alphaIds.length >= ALPHAS_PER_SCOPE &&
                recommendedIds.length !== ALPHAS_PER_SCOPE && (
                  <Notice tone="warn" title="Not enough successful simulation results">
                    The allocator needs at least {ALPHAS_PER_SCOPE} successful results before it can
                    prepare a best-10 allocation. Start Stage 2 again after resolving the failed
                    runs.
                  </Notice>
                )}
            </Panel>
          )}
          <Confirm
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title={`Apply ${fmt.int(selectedScopeUpdates.length)} ${selectedScopeLabel} point changes?`}
            confirmLabel="Apply to BRAIN"
            pending={save.isPending}
            onConfirm={() => save.mutate()}
          >
            This sends individual Osmosis point updates to BRAIN. They can be changed again, but
            only the allocation locked Sunday at 23:59 EST is used for future weekly combos.
            {` ${selectedScopeLabel}`} is validated and submitted independently. For this scope,
            {` ${fmt.int(existingScopeAllocationCount)} currently allocated Alpha`}
            {existingScopeAllocationCount === 1 ? ' will' : 's will'} first be assigned zero, then
            the proposed ten-Alpha mix will be applied to this scope. Other scopes are not cleared
            unless they were separately changed in the staged plan. BRAIN receives these as
            individual updates; if any zeroing update fails, the new points will not be applied.
            Other failures may still leave a partial change, which the page will report.
          </Confirm>
          <Confirm
            open={runConfirmOpen}
            onOpenChange={setRunConfirmOpen}
            title={`Run ${fmt.int(stage2Selection.length)} Stage 2 simulations?`}
            confirmLabel={`Run with ${stage2Cores} cores`}
            onConfirm={() => {
              review.startStage2(
                selectedScopeKey,
                stage2Selection.map((candidate) => candidate.alphaId),
                stage2Cores,
              )
              setRunConfirmOpen(false)
            }}
          >
            This queues Full simulations with MaxTradeOn enabled and MaxPosition disabled for a fair
            investability comparison. Up to {stage2Cores} simulations run concurrently; compatible
            requests may be batched. Simulation quota may be used for every selected Alpha. Results
            and record IDs will be saved here; no Osmosis points are submitted until you review and
            approve the final allocation.
          </Confirm>
          <Dialog
            open={previewCandidate !== undefined}
            onOpenChange={(open) => {
              if (!open) setPreviewAlphaId(null)
            }}
            title={previewCandidate?.name || previewCandidate?.alphaId || 'Alpha preview'}
            description={
              previewCandidate
                ? `${labelOf(previewCandidate.region, previewCandidate.delay)} · ${previewCandidate.type ?? 'Unknown type'} · ${previewCandidate.status ?? 'Unknown status'}`
                : undefined
            }
            className="max-w-3xl"
            footer={
              previewCandidate && (
                <>
                  <Button
                    variant={shortlisted.has(previewCandidate.alphaId) ? 'danger' : 'primary'}
                    size="sm"
                    onClick={() => eliminate(previewCandidate)}
                  >
                    {shortlisted.has(previewCandidate.alphaId) ? <XIcon /> : <PlusIcon />}
                    {shortlisted.has(previewCandidate.alphaId)
                      ? 'Eliminate from shortlist'
                      : 'Mark for shortlist'}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    render={
                      <a
                        href={BRAIN_ALPHA_URL(previewCandidate.alphaId)}
                        target="_blank"
                        rel="noopener noreferrer"
                      />
                    }
                  >
                    <ExternalLinkIcon />
                    Open in BRAIN
                  </Button>
                </>
              )
            }
          >
            {previewCandidate && (
              <div className="flex flex-col gap-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <Metric label="Sharpe" value={fmt.ratio(previewCandidate.sharpe)} />
                  <Metric
                    label="Investability Sharpe"
                    value={fmt.ratio(previewCandidate.investabilitySharpe)}
                  />
                  <Metric label="Turnover" value={fmt.pct(previewCandidate.turnover)} />
                  <Metric label="Drawdown" value={fmt.pct(previewCandidate.drawdown)} />
                </div>
                <div className="flex flex-col gap-1">
                  <h3 className="text-caption font-medium text-ink-subtle">Expression</h3>
                  <pre className="max-h-48 overflow-auto rounded-md border border-hairline bg-surface-1 p-3 text-body-compact text-ink">
                    {previewCandidate.expression || 'Expression unavailable'}
                  </pre>
                </div>
                <p className="text-body-compact text-ink-subtle">
                  {recommendationReason(previewCandidate, eligibleScopeCandidates)}
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <PreviewList label="Datasets / categories" values={previewCandidate.pyramids} />
                  <PreviewList label="Fields" values={previewCandidate.dataFields} />
                  <PreviewList label="Operators" values={previewCandidate.operators} />
                  <PreviewList
                    label="Neutralization / pool correlation"
                    values={[
                      previewCandidate.neutralization ?? 'Unknown neutralization',
                      `Top correlation: ${fmt.ratio(previewCandidate.correlation)}`,
                    ]}
                  />
                </div>
              </div>
            )}
          </Dialog>
        </>
      )}
    </Page>
  )
}

function PreviewList({ label, values }: { label: string; values: string[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="text-caption font-medium text-ink-subtle">{label}</h3>
      <p className="break-words text-body-compact text-ink">
        {values.filter(Boolean).join(', ') || 'Unavailable'}
      </p>
    </div>
  )
}
