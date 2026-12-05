/** Osmosis review shortlist and allocation draft, retained when leaving the page. */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type OsmosisCandidateView = 'all' | 'shortlist'
export type OsmosisReviewStage = 'review' | 'robustness'
export type OsmosisStage2RunStatus = 'queued' | 'submitting' | 'running' | 'complete' | 'failed'
export type OsmosisStage2JobStatus = 'running' | 'paused' | 'complete'

export interface OsmosisStage2Run {
  runId: string
  status: OsmosisStage2RunStatus
  recordId: number | null
  resultAlphaId: string | null
  message: string | null
  sharpe: number | null
  investabilitySharpe: number | null
  afterCostSharpe: number | null
  turnover: number | null
  drawdown: number | null
}

export interface OsmosisStage2Job {
  runId: string
  status: OsmosisStage2JobStatus
  alphaIds: string[]
  cores: number
  simulationTask: string | null
  currentIndex: number
  message: string | null
}

interface OsmosisReview {
  activeScopeKey: string
  stageByScope: Record<string, OsmosisReviewStage>
  stage2JobsByScope: Record<string, OsmosisStage2Job>
  stage2RunsByScope: Record<string, Record<string, OsmosisStage2Run[]>>
  stage2CorrelationsByScope: Record<string, Record<string, Record<string, number | null>>>
  stage2ComboSharpeByScope: Record<string, number | null>
  recommendedByScope: Record<string, string[]>
  shortlistedByScope: Record<string, string[]>
  selectedByScope: Record<string, string[]>
  viewByScope: Record<string, OsmosisCandidateView>
  allocatedAtByScope: Record<string, string>
  draftPoints: Record<string, number>
  setActiveScope: (scope: string) => void
  setStage: (scope: string, stage: OsmosisReviewStage) => void
  startStage2: (scope: string, alphaIds: string[], cores: number) => void
  updateStage2Job: (scope: string, update: Partial<OsmosisStage2Job>) => void
  updateStage2Run: (
    scope: string,
    alphaId: string,
    runId: string,
    update: Partial<OsmosisStage2Run>,
  ) => void
  setStage2Analysis: (
    scope: string,
    correlations: Record<string, Record<string, number | null>>,
    comboSharpe: number | null,
  ) => void
  setRecommendedAlphas: (scope: string, alphaIds: string[]) => void
  initializeScope: (
    scope: string,
    alphaIds: string[],
    initialPoints: Record<string, number>,
  ) => void
  includeCandidates: (scope: string, alphaIds: string[]) => void
  setShortlisted: (scope: string, alphaId: string, marked: boolean) => void
  setSelected: (scope: string, alphaId: string, selected: boolean) => void
  setView: (scope: string, view: OsmosisCandidateView) => void
  setScopeAllocatedAt: (scope: string, date: string) => void
  setPoints: (alphaId: string, points: number) => void
  setPointsMany: (points: Record<string, number>) => void
}

export const useOsmosisReview = create<OsmosisReview>()(
  persist(
    (set) => ({
      activeScopeKey: '',
      stageByScope: {},
      stage2JobsByScope: {},
      stage2RunsByScope: {},
      stage2CorrelationsByScope: {},
      stage2ComboSharpeByScope: {},
      recommendedByScope: {},
      shortlistedByScope: {},
      selectedByScope: {},
      viewByScope: {},
      allocatedAtByScope: {},
      draftPoints: {},
      setActiveScope: (activeScopeKey) => set({ activeScopeKey }),
      setStage: (scope, stage) =>
        set((state) => ({
          stageByScope: { ...state.stageByScope, [scope]: stage },
        })),
      startStage2: (scope, alphaIds, cores) =>
        set((state) => {
          const runId = crypto.randomUUID()
          const scopeRuns = { ...(state.stage2RunsByScope[scope] ?? {}) }
          for (const alphaId of alphaIds) {
            const attempt: OsmosisStage2Run = {
              runId,
              status: 'queued',
              recordId: null,
              resultAlphaId: null,
              message: null,
              sharpe: null,
              investabilitySharpe: null,
              afterCostSharpe: null,
              turnover: null,
              drawdown: null,
            }
            scopeRuns[alphaId] = [...(scopeRuns[alphaId] ?? []), attempt]
          }
          return {
            stage2RunsByScope: { ...state.stage2RunsByScope, [scope]: scopeRuns },
            stage2JobsByScope: {
              ...state.stage2JobsByScope,
              [scope]: {
                runId,
                status: 'running',
                alphaIds,
                cores,
                simulationTask: null,
                currentIndex: 0,
                message: null,
              },
            },
            recommendedByScope: { ...state.recommendedByScope, [scope]: [] },
          }
        }),
      updateStage2Job: (scope, update) =>
        set((state) => {
          const job = state.stage2JobsByScope[scope]
          if (!job) return state
          return {
            stage2JobsByScope: {
              ...state.stage2JobsByScope,
              [scope]: { ...job, ...update },
            },
          }
        }),
      updateStage2Run: (scope, alphaId, runId, update) =>
        set((state) => {
          const scopeRuns = state.stage2RunsByScope[scope] ?? {}
          const runs = scopeRuns[alphaId] ?? []
          return {
            stage2RunsByScope: {
              ...state.stage2RunsByScope,
              [scope]: {
                ...scopeRuns,
                [alphaId]: runs.map((run) => (run.runId === runId ? { ...run, ...update } : run)),
              },
            },
          }
        }),
      setStage2Analysis: (scope, correlations, comboSharpe) =>
        set((state) => ({
          stage2CorrelationsByScope: {
            ...state.stage2CorrelationsByScope,
            [scope]: correlations,
          },
          stage2ComboSharpeByScope: {
            ...state.stage2ComboSharpeByScope,
            [scope]: comboSharpe,
          },
        })),
      setRecommendedAlphas: (scope, alphaIds) =>
        set((state) => ({
          recommendedByScope: { ...state.recommendedByScope, [scope]: alphaIds },
        })),
      initializeScope: (scope, alphaIds, initialPoints) =>
        set((state) => {
          const initializeSelection = !(scope in state.selectedByScope)
          let initializeDraft = false
          const draftPoints = { ...state.draftPoints }
          for (const [alphaId, points] of Object.entries(initialPoints)) {
            if (!(alphaId in draftPoints)) {
              draftPoints[alphaId] = points
              initializeDraft = true
            }
          }
          if (!initializeSelection && !initializeDraft) return state
          return {
            selectedByScope: initializeSelection
              ? { ...state.selectedByScope, [scope]: alphaIds }
              : state.selectedByScope,
            draftPoints: initializeDraft ? draftPoints : state.draftPoints,
          }
        }),
      includeCandidates: (scope, alphaIds) =>
        set((state) => ({
          shortlistedByScope: { ...state.shortlistedByScope, [scope]: alphaIds },
          selectedByScope: { ...state.selectedByScope, [scope]: alphaIds },
          recommendedByScope: { ...state.recommendedByScope, [scope]: alphaIds },
          viewByScope: { ...state.viewByScope, [scope]: 'shortlist' },
        })),
      setShortlisted: (scope, alphaId, marked) =>
        set((state) => {
          const current = state.shortlistedByScope[scope] ?? []
          const shortlistedByScope = {
            ...state.shortlistedByScope,
            [scope]: marked
              ? current.includes(alphaId)
                ? current
                : [...current, alphaId]
              : current.filter((id) => id !== alphaId),
          }
          const selectedByScope = marked
            ? state.selectedByScope
            : {
                ...state.selectedByScope,
                [scope]: (state.selectedByScope[scope] ?? []).filter((id) => id !== alphaId),
              }
          return { shortlistedByScope, selectedByScope }
        }),
      setSelected: (scope, alphaId, selected) =>
        set((state) => {
          const current = state.selectedByScope[scope] ?? []
          const selectedByScope = {
            ...state.selectedByScope,
            [scope]: selected
              ? current.includes(alphaId)
                ? current
                : [...current, alphaId]
              : current.filter((id) => id !== alphaId),
          }
          return { selectedByScope }
        }),
      setView: (scope, view) =>
        set((state) => ({ viewByScope: { ...state.viewByScope, [scope]: view } })),
      setScopeAllocatedAt: (scope, date) =>
        set((state) => ({
          allocatedAtByScope: { ...state.allocatedAtByScope, [scope]: date },
        })),
      setPoints: (alphaId, points) =>
        set((state) => ({ draftPoints: { ...state.draftPoints, [alphaId]: points } })),
      setPointsMany: (points) =>
        set((state) => ({ draftPoints: { ...state.draftPoints, ...points } })),
    }),
    {
      name: 'alpha-harness-osmosis-review',
      version: 1,
    },
  ),
)
