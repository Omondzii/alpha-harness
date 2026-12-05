import { http, qs } from '@/api/http'

export interface OsmosisScope {
  region: string
  delay: number
  pointsAllocated: number
  alphas: number
  scalable: boolean
}

export interface OsmosisCandidate {
  alphaId: string
  name: string | null
  expression: string | null
  type: string | null
  status: string | null
  region: string
  delay: number
  dateSubmitted: string | null
  universe: string | null
  osmosisPoints: number
  pointsReported: boolean
  sharpe: number | null
  investabilitySharpe: number | null
  turnover: number | null
  drawdown: number | null
  neutralization: string | null
  pyramids: string[]
  dataFields: string[]
  operators: string[]
  correlation: number | null
}

export interface OsmosisAllocations {
  candidates: OsmosisCandidate[]
  scopes: OsmosisScope[]
  total: number
}

export const osmosisAllocator = {
  allocations: (region?: string, delay?: number, submittedAfter?: string) =>
    http.get<OsmosisAllocations>(
      `/api/consultant/allocations${qs({ region, delay, submitted_after: submittedAfter })}`,
    ),
  setPoints: (alphaId: string, points: number) =>
    http.patch<{ alphaId: string; osmosisPoints: number }>(
      `/api/consultant/allocations/${encodeURIComponent(alphaId)}`,
      { osmosisPoints: points },
    ),
}
