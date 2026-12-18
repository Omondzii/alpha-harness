import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { DnaIcon, ExternalLinkIcon, RefreshCwIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { fmt } from '@/lib/format'
import { useCores } from '@/lib/preferences'
import { alpha as alphaApi, notApplicable } from '@/screens/alpha/api'
import { BRAIN_ALPHA_URL } from '@/screens/pool/api'
import { AddTaskButtons, useAddTask } from '@/screens/research-labs/add-task'
import { type EvolutionRequest, evolutionLab } from '@/screens/research-labs/evolution/api'
import {
  Button,
  Empty,
  ErrorNotice,
  Field,
  Input,
  Metric,
  Notice,
  Page,
  PageHeader,
  Panel,
  Skeleton,
} from '@/ui/kit'

const MAX_OPERATORS = 8
const DEFAULT_SIMULATIONS = 500
const MUTATION_RATES = ['0.03', '0.05', '0.08'] as const

function textSetting(settings: Record<string, unknown>, key: string) {
  return typeof settings[key] === 'string' ? String(settings[key]) : ''
}

function numberSetting(settings: Record<string, unknown>, key: string) {
  const value = Number(settings[key])
  return Number.isInteger(value) ? value : null
}

export function OptimizerLabScreen() {
  const search = useSearch({ from: '/labs/optimizer' })
  const navigate = useNavigate()
  const alphaId = search.alpha ?? ''
  const [draft, setDraft] = useState(alphaId)
  const [simulations, setSimulations] = useState(String(DEFAULT_SIMULATIONS))
  const [mutationRate, setMutationRate] = useState<(typeof MUTATION_RATES)[number]>('0.05')
  const [acceptUnavailableCorrelation, setAcceptUnavailableCorrelation] = useState(false)
  const cores = useCores(null)

  useEffect(() => {
    setDraft(alphaId)
    setAcceptUnavailableCorrelation(false)
  }, [alphaId])

  const source = useQuery({
    queryKey: ['optimizer-lab', 'source', alphaId],
    queryFn: () => alphaApi.preview(alphaId),
    enabled: alphaId.length > 0,
    retry: false,
  })
  const production = useQuery({
    queryKey: ['optimizer-lab', 'production-correlation', alphaId],
    queryFn: () => alphaApi.correlation(alphaId, 'prod', 'refresh'),
    enabled: alphaId.length > 0,
    retry: false,
  })

  const settings = source.data?.settings ?? {}
  const region = textSetting(settings, 'region')
  const delay = numberSetting(settings, 'delay')
  const universe = textSetting(settings, 'universe')
  const neutralization = textSetting(settings, 'neutralization')
  const plannedSimulations = Number(simulations)
  const sourceSettingsValid = Boolean(region && universe && delay !== null && neutralization)
  const body: EvolutionRequest = {
    region,
    delay: delay ?? 0,
    universe,
    alpha_ids: alphaId ? [alphaId] : [],
    neutralizations: neutralization ? [neutralization] : [],
    cores,
    population: 50,
    mutation_rate: Number(mutationRate),
    simulations: plannedSimulations,
    optimizer: true,
  }
  const preview = useQuery({
    queryKey: ['optimizer-lab', 'preview', body],
    queryFn: () => evolutionLab.preview(body),
    enabled: Boolean(source.data && sourceSettingsValid),
    retry: false,
  })

  const correlationUnavailable = notApplicable(production.error)
  const freshCorrelation =
    Boolean(production.data?.cached) && !production.isFetching && !production.isError
  const correlationChecked =
    freshCorrelation ||
    (correlationUnavailable && acceptUnavailableCorrelation && !production.isFetching)
  const operatorCount = source.data?.powerPoolOperators ?? null
  const withinOperatorLimit = operatorCount !== null && operatorCount <= MAX_OPERATORS
  const ready =
    Boolean(preview.data) &&
    (preview.data?.problems.length ?? 1) === 0 &&
    correlationChecked &&
    withinOperatorLimit &&
    Number.isInteger(plannedSimulations) &&
    plannedSimulations > 0
  const add = useAddTask(() => evolutionLab.addTask({ ...body, simulations: plannedSimulations }))

  const analyse = (event: React.FormEvent) => {
    event.preventDefault()
    void navigate({
      to: '/labs/optimizer',
      search: { alpha: draft.trim() || undefined },
      replace: true,
    })
  }

  return (
    <Page>
      <PageHeader
        title="Optimizer Lab"
        description="Improve one promising Alpha, keep the final two years out of the search, then review BRAIN's checks before planning submissions."
        actions={<AddTaskButtons add={add} disabled={!ready} />}
      />

      <Panel
        title="Fast path to a submission candidate"
        description="The optimizer finds candidates; BRAIN's checks and the Submission Planner decide what is ready and worth submitting."
      >
        <ol className="grid gap-3 text-body-compact text-ink-muted sm:grid-cols-2 lg:grid-cols-4">
          <li>
            <span className="font-semibold text-ink">1. Choose a seed.</span> Start with an Alpha
            whose idea is worth keeping. Its market and settings are reused.
          </li>
          <li>
            <span className="font-semibold text-ink">2. Search with a budget.</span> The default
            budget is bounded; training Fitness guides the search, not a submission verdict.
          </li>
          <li>
            <span className="font-semibold text-ink">3. Review every gate.</span> Task results show
            BRAIN refusals, pending checks, held-out metrics and production correlation.
          </li>
          <li>
            <span className="font-semibold text-ink">4. Plan, then confirm.</span> Send the task to
            Submission Planner and submit only after reviewing the shortlist.
          </li>
        </ol>
      </Panel>

      <Panel
        title="Seed Alpha"
        description="Start with one Alpha ID. You can continue from a candidate in its task results."
      >
        <form onSubmit={analyse} className="flex flex-wrap items-end gap-3">
          <Field label="Alpha ID" className="min-w-48 flex-1">
            <Input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              spellCheck={false}
              className="num"
            />
          </Field>
          <Button type="submit" variant="primary" disabled={!draft.trim()}>
            Analyse
          </Button>
          <Link
            to="/pool/$tab"
            params={{ tab: 'stored' }}
            search={{ pyramids: undefined }}
            className="h-9 rounded-sm border border-hairline px-3 py-2 text-body-compact text-link underline-offset-2 hover:underline"
          >
            Browse Alphas
          </Link>
        </form>
        {source.isError && <ErrorNotice error={source.error} title="Could not read this Alpha" />}
        {alphaId && (source.isPending || production.isPending) && (
          <Skeleton className="mt-4 h-24" label="Reading Alpha and production correlation" />
        )}
        {source.data && (
          <div className="mt-4 flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              <Metric
                boxed
                size="sm"
                label="Market"
                value={`${region} · D${delay} · ${universe}`}
              />
              <Metric boxed size="sm" label="Operators" value={operatorCount ?? 'Unreadable'} />
              <Metric
                boxed
                size="sm"
                label="Fields"
                value={source.data.dataFields?.length ?? 'Unreadable'}
              />
              <Metric
                boxed
                size="sm"
                label="Sharpe"
                value={fmt.ratio(source.data.inSample?.sharpe)}
              />
              <Metric
                boxed
                size="sm"
                label="Fitness"
                value={fmt.ratio(source.data.inSample?.fitness)}
              />
            </div>
            {operatorCount !== null && !withinOperatorLimit && (
              <Notice tone="error" title={`This Alpha has ${operatorCount} operators`}>
                The optimizer caps every child at {MAX_OPERATORS} operators. Simplify the seed
                before starting this loop.
              </Notice>
            )}
            {source.data.code && (
              <pre className="num overflow-x-auto rounded-sm border border-hairline bg-canvas p-3 text-body-compact whitespace-pre text-ink-muted">
                {source.data.code}
              </pre>
            )}
            <a
              href={BRAIN_ALPHA_URL(alphaId)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex w-fit items-center gap-1.5 text-body-compact text-link underline underline-offset-2"
            >
              Open in BRAIN <ExternalLinkIcon className="size-3.5" />
            </a>
          </div>
        )}
      </Panel>

      {alphaId && production.isError && !correlationUnavailable && (
        <ErrorNotice
          error={production.error}
          title="Production correlation must be checked first"
        />
      )}
      {source.data && (
        <Panel
          title="Production Correlation"
          description="A fresh BRAIN check is required for every seed, including each new Alpha used to continue the loop."
          actions={
            <Button
              size="sm"
              variant="ghost"
              loading={production.isFetching}
              onClick={() => void production.refetch()}
            >
              <RefreshCwIcon />
              Recheck
            </Button>
          }
        >
          {production.data?.cached && !production.isFetching && !production.isError ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Metric
                size="sm"
                label="BRAIN maximum"
                value={
                  typeof production.data.max === 'number'
                    ? fmt.ratio(production.data.max)
                    : 'No value returned'
                }
              />
              <span className="text-body-compact text-ink-subtle">
                Checked {fmt.dateTime(production.data.fetchedAt)} · limit 0.70
              </span>
              {typeof production.data.max === 'number' && production.data.max >= 0.7 && (
                <Notice tone="warn" title="High production correlation">
                  Do not promote a high-Sharpe child on Sharpe alone. Check this value again on the
                  candidate before using it as the next seed.
                </Notice>
              )}
            </div>
          ) : correlationUnavailable ? (
            <div className="flex flex-col gap-3">
              <Notice tone="warn" title="BRAIN says production correlation is not applicable">
                The check was attempted, but no correlation result is available for this Alpha.
              </Notice>
              <label className="flex items-start gap-2 text-body-compact text-ink-muted">
                <input
                  type="checkbox"
                  checked={acceptUnavailableCorrelation}
                  onChange={(event) => setAcceptUnavailableCorrelation(event.target.checked)}
                />
                Continue without a production-correlation value
              </label>
            </div>
          ) : production.isPending ? (
            <p className="text-body text-ink-subtle">
              Waiting for BRAIN’s production-correlation check.
            </p>
          ) : (
            <Empty title="No production-correlation result" />
          )}
        </Panel>
      )}

      {source.data && (
        <Panel
          title="Feedback Search"
          description="Each generation is scored on train-period Fitness; the top diverse candidates breed the next generation. The held-out years do not guide the search."
          actions={<DnaIcon className="size-5 text-ink-subtle" aria-hidden />}
        >
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Simulation budget">
              <Input
                type="number"
                min={1}
                step={1}
                value={simulations}
                onChange={(event) => setSimulations(event.target.value)}
                className="num"
              />
            </Field>
            <Field label="Mutation rate">
              <select
                value={mutationRate}
                onChange={(event) =>
                  setMutationRate(event.target.value as (typeof MUTATION_RATES)[number])
                }
                className="h-9 w-full rounded-sm border border-hairline bg-surface-1 px-2 text-body text-ink"
              >
                {MUTATION_RATES.map((rate) => (
                  <option key={rate} value={rate}>
                    {rate}
                  </option>
                ))}
              </select>
            </Field>
            <Metric boxed size="sm" label="Concurrent cores" value={cores} />
          </div>
          <ul className="mt-4 grid gap-2 text-body-compact text-ink-muted sm:grid-cols-2">
            <li>Lookbacks mutate to neighboring time windows.</li>
            <li>Operators mutate among compatible signatures.</li>
            <li>Data fields may move across datasets in this market.</li>
            <li>Children are kept at or below {MAX_OPERATORS} operators.</li>
          </ul>
          {preview.isError && (
            <ErrorNotice error={preview.error} title="Could not plan this search" />
          )}
          {preview.data && (
            <div className="mt-4 flex flex-col gap-3">
              {preview.data.problems.map((problem) => (
                <Notice key={problem} tone="error" title={problem} />
              ))}
              {!preview.data.problems.length && (
                <Notice tone="info" title="Search plan ready">
                  {fmt.int(preview.data.population)} candidates per generation ·{' '}
                  {fmt.int(preview.data.generations)} generations planned. The task is added to
                  Tasks and only starts when you run it there.
                </Notice>
              )}
            </div>
          )}
        </Panel>
      )}

      {source.data && (
        <Panel title="After the search">
          <p className="text-body text-ink-muted">
            Run the task in Tasks. Its results separate passing, pending and refused candidates,
            show why checks failed, and include held-out performance. Open a candidate from the
            results to continue the search here; each new seed gets a fresh production-correlation
            check.
          </p>
          <div className="mt-3 flex flex-wrap gap-3 text-body-compact">
            <Link className="text-link underline underline-offset-2" to="/labs/template">
              Refine variables in Template Lab
            </Link>
            <Link className="text-link underline underline-offset-2" to="/data">
              Review available datasets
            </Link>
          </div>
        </Panel>
      )}
    </Page>
  )
}
