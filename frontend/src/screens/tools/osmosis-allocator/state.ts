/** Osmosis review shortlist and allocation draft, retained when leaving the page. */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type OsmosisCandidateView = 'all' | 'shortlist'

interface OsmosisReview {
  activeScopeKey: string
  shortlistedByScope: Record<string, string[]>
  selectedByScope: Record<string, string[]>
  viewByScope: Record<string, OsmosisCandidateView>
  draftPoints: Record<string, number>
  setActiveScope: (scope: string) => void
  initializeScope: (
    scope: string,
    alphaIds: string[],
    initialPoints: Record<string, number>,
  ) => void
  recommend: (scope: string, alphaIds: string[]) => void
  setShortlisted: (scope: string, alphaId: string, marked: boolean) => void
  setSelected: (scope: string, alphaId: string, selected: boolean) => void
  setView: (scope: string, view: OsmosisCandidateView) => void
  setPoints: (alphaId: string, points: number) => void
}

export const useOsmosisReview = create<OsmosisReview>()(
  persist(
    (set) => ({
      activeScopeKey: '',
      shortlistedByScope: {},
      selectedByScope: {},
      viewByScope: {},
      draftPoints: {},
      setActiveScope: (activeScopeKey) => set({ activeScopeKey }),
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
      recommend: (scope, alphaIds) =>
        set((state) => ({
          shortlistedByScope: { ...state.shortlistedByScope, [scope]: alphaIds },
          selectedByScope: { ...state.selectedByScope, [scope]: [] },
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
      setPoints: (alphaId, points) =>
        set((state) => ({ draftPoints: { ...state.draftPoints, [alphaId]: points } })),
    }),
    {
      name: 'alpha-harness-osmosis-review',
      version: 1,
    },
  ),
)
