"""Tasks: what the labs added, run from one place.

A lab only adds a task. Here a task runs: it waits until its cores fit in the free slots,
runs until its simulations are spent, across days if it has to, and can be paused,
stopped, changed or removed. Search Lab, Template Lab and Evolution Lab add scheduler.
"""

import asyncio
import contextlib
import itertools
import json
import math
import re
import time
import time
from typing import Annotated, Any, Literal

import structlog
from fastapi import APIRouter, Query
from pydantic import BaseModel, Field
from sqlalchemy import String, case, cast, func, or_, select, update

from ..brain.errors import BrainError, BrainRateLimited
from ..db.models import (
    BrainCache,
    SimStatus,
    SimulationRecord,
    Study,
    StudyStatus,
    Trial,
    TrialState,
    utcnow,
)
from ..engine.slots import POSITIONAL_NOTE
from ..labs import scheduler, search
from ..labs.objectives import FAILURE, OBJECTIVES, StudyNotFoundError
from ..labs.params import (
    CORRELATION_BREAKER,
    DECAY_SWEEP,
    GA_SAMPLER,
    SETTINGS_SAMPLER,
    TASK_SAMPLERS,
    TEMPLATE_SAMPLER,
    TRUNCATION_SWEEP,
    task_params,
)
from ..labs.study import ranked
from ..schemas import Out
from ..tasks import Task
from ..tools import power_pool
from ..tools.submission_planner import ESCAPE
from ..vault.yields import checks_of, clean, is_submitted, verdict
from .deps import State, refuse

log = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/lab-tasks", tags=["lab-tasks"])

#: Labs that vary settings around one fixed expression, so ``template_source`` is that
#: expression rather than a skeleton to search.
ONE_EXPRESSION = frozenset({SETTINGS_SAMPLER, CORRELATION_BREAKER, DECAY_SWEEP, TRUNCATION_SWEEP})

#: Where a task can be run from: never started, paused, or failed. A failed task may have
#: sent simulations that finished after it stopped; running it again scores them.
RUNNABLE = (StudyStatus.IDLE, StudyStatus.PAUSED, StudyStatus.FAILED)
FINISHED = (StudyStatus.COMPLETE, StudyStatus.FAILED)


class TaskChange(BaseModel):
    #: Up to the engine's slots, checked in the route: a lab starts at ``search.MAX_CORES``
    #: at most, but an edit may hand it the whole engine.
    cores: int | None = Field(default=None, ge=1)
    simulations: int | None = Field(default=None, ge=1, le=search.MAX_SIMULATIONS)


class TaskName(BaseModel):
    #: Blank clears it, back to the lab and template.
    name: str | None = Field(default=None, max_length=128)


class Failure(Out):
    reason: str
    count: int


#: Reasons a task's detail lists for simulations that returned no Alpha, most frequent first.
MAX_REASONS = 3


def _reason(message: str | None) -> str:
    return (message or "").replace(POSITIONAL_NOTE, "").strip() or "BRAIN gave no reason."


class LabTask(Out):
    id: int
    #: The name the user gave it, if any.
    name: str | None
    lab: str
    lab_name: str
    #: Template Lab only: the template's name and its skeleton.
    template_name: str | None
    template: str | None
    #: IDLE: not started. QUEUED: run, waiting for its cores to fit in the free slots.
    status: StudyStatus
    stopping: bool
    message: str | None
    region: str | None
    delay: int | None
    #: Settings Sampler only: what the sweep holds fixed, and where it came from.
    alpha_id: str | None = None
    markets: int | None = None
    decays: list[int] = Field(default_factory=list)
    truncations: list[float] = Field(default_factory=list)
    truncation: float | None = None
    #: Settings Sampler: truncation set per market by the Truncation Agent.
    truncation_agent: bool = False
    nan_handling: str | None = None
    test_period: str | None = None
    #: The expression every simulation in the task ran, for the tasks that have one: the
    #: Settings Sampler and the Correlation Breaker vary settings around a fixed expression.
    #: Null for a lab that searches expressions, where there is no single answer.
    expression: str | None = None
    #: Evolution and Optimizer Labs: their market, seeds, population and mutation rate.
    universe: str | None
    universes: list[str] = Field(default_factory=list)
    neutralizations: list[str] = Field(default_factory=list)
    seeds: int
    population: int | None
    mutation_rate: float | None
    #: Search Lab and Template Lab only.
    decay: int | None
    cores: int
    dataset_ids: list[str]
    fields: int
    target: int
    simulated: int
    #: Of ``simulated``, how many came back from the dedup cache without spending quota.
    cached: int
    #: Quick Alphas that passed and were simulated again in Full: quota spent on top of
    #: ``target``, which BRAIN needs before it will take them.
    full_runs: int = 0
    queued: int
    running: int
    failed: int
    #: Why simulations returned no Alpha, as BRAIN said it.
    failures: list[Failure]
    #: The best value of what the task searches for: Sharpe, or Train Fitness for Evolution Lab.
    best: float | None
    objective_label: str
    created_at: str | None
    #: When Run was pressed. A task then waits for its cores, which can be a long time and is
    #: not running time -- the two are shown apart rather than added together.
    queued_at: str | None = None
    #: When it first began running, which is where elapsed time is measured from.
    started_at: str | None
    finished_at: str | None


class LabTasks(Out):
    slots: int
    total: int
    offset: int
    tasks: list[LabTask]


class TaskSummary(Out):
    slots: int
    running_cores: int
    assigned_cores: int
    simulations_assigned: int
    simulated: int
    waiting: int
    fresh: int


class TaskRemoved(Out):
    removed: int


class RankedAlpha(Out):
    trial_id: int
    #: Its place in the sweep, as queued.
    number: int
    warning_count: int
    alpha_id: str | None
    color: str | None = None
    expression: str | None
    dataset_ids: list[str] = Field(default_factory=list)
    settings: dict[str, Any] | None
    value: float
    sharpe: float | None
    fitness: float | None
    turnover: float | None
    returns: float | None
    drawdown: float | None
    margin: float | None
    #: From the vault, which holds every simulated Alpha; a trial's own stats may lack them.
    long_count: int | None = None
    short_count: int | None = None
    #: The after-cost t-stat over sqrt(10): the Sharpe once 5 bps is charged against each
    #: day's own turnover, scaled by sqrt(years of data / 10) so fewer years prove less. Null
    #: until the daily PnL *and* turnover are stored.
    after_cost_sharpe: float | None = None
    #: The held-out test years, from the vault: where an Alpha that only fits its train years
    #: shows it. Shown, never searched on, so they stay out of sample. Null without a test period.
    test_sharpe: float | None = None
    test_fitness: float | None = None
    #: The highest correlation with any consultant Alpha in production, which BRAIN wants
    #: below 0.7. Null until BRAIN has been asked: it limits these checks per hour.
    prod_correlation: float | None = None
    #: Whether BRAIN attached its Power Pool correlation check to this Alpha.
    power_pool: bool = False
    feasible: bool | None
    failed_checks: list[str]
    #: Of ``failed_checks``, those that gate submission. A check BRAIN fails for a reason
    #: that is nothing to do with the Alpha is left out, so an empty list means submittable.
    refused_by: list[str]
    #: Already on the platform. It is still a result of this task, so it is listed, but it
    #: is no longer a candidate: its Power Pool correlation is measured against a pool it is
    #: itself in, and self-correlation is excluded, so the figure shown is its *next* closest.
    submitted: bool = False
    #: Nothing BRAIN has reported refuses it: no FAIL and no ERROR.
    submittable: bool
    #: Submittable only because a check has not answered yet. The Submission Planner waits for
    #: these rather than planning a permanent submission on them.
    pending: bool = False
    #: Simulated in Quick mode: the figures stand, but BRAIN submits it only once it is
    #: simulated again in Full. The task does that for every one that passes, and the Full
    #: Alpha replaces it here once it is back.
    quick: bool = False
    #: A check that decides submission came back ERROR: BRAIN could not judge it, which is
    #: told apart from an Alpha a check refused.
    errored: bool = False


class WorkflowStarted(Out):
    task_id: str


class AlphaIds(BaseModel):
    """An explicit set of Alphas, for the panes that are not one task's results."""

    alpha_ids: list[str] = Field(min_length=1, max_length=20_000, alias="alphaIds")
    refresh_existing: bool = Field(default=False, alias="refreshExisting")

    model_config = {"populate_by_name": True}


class PowerPoolRow(Out):
    """One of the task's Alphas, against the submitted Power Pool of its own region."""

    alpha_id: str
    region: str
    universe: str | None
    delay: int | None
    sharpe: float | None
    #: Its highest correlation with a pool member; null when none shared enough days.
    correlation: float | None
    #: Pool members it was compared against.
    against: int
    #: The member it correlates most with, and that member's Sharpe.
    closest: str | None
    closest_sharpe: float | None
    #: The Sharpe it would need to clear *every* collision at or above the ceiling, which is
    #: not always the closest one's. Null below the ceiling, where there is nothing to beat.
    needed: float | None
    #: ``clear`` below the ceiling, ``beats`` above it but past the Sharpe rule, ``blocked``
    #: above it without the Sharpe, ``unmeasured`` when no pair shared enough days.
    verdict: Literal["clear", "beats", "blocked", "unmeasured"]


class PowerPoolScope(Out):
    """One region: the pool its Alphas are measured against."""

    region: str
    #: The submitted Power Pool Alphas of this region, whatever their delay or universe.
    pool: list[str]
    #: Of those, with no stored series, so they could not be measured. A sync downloads them.
    pool_without_pnl: list[str]


class PowerPoolCorrelation(Out):
    """What the Power Pool panel shows for one task."""

    ceiling: float
    sharpe_edge: float
    #: Submitted Power Pool Alphas held locally, across every market.
    pool_size: int
    #: The task's Alphas BRAIN treats as Power Pool eligible, and the rest, which this
    #: measurement has nothing to say about.
    power_pool_alphas: int
    other_alphas: int
    #: Of the Power Pool ones, those with no stored series yet.
    without_pnl: list[str]
    #: One entry per measured Alpha, flat: the table that shows these is a list of Alphas,
    #: not a list of regions, and the region is on the row already.
    rows: list[PowerPoolRow]
    scopes: list[PowerPoolScope]


async def _rows(state: Any) -> list[Study]:
    async with state.db.session() as session:
        return list(
            (
                await session.scalars(
                    select(Study).where(Study.sampler.in_(TASK_SAMPLERS)).order_by(Study.id.desc())
                )
            ).all()
        )


async def _task_page(state: Any, limit: int, offset: int) -> tuple[int, list[Study]]:
    async with state.db.session() as session:
        total = await session.scalar(
            select(func.count()).select_from(Study).where(Study.sampler.in_(TASK_SAMPLERS))
        )
        rows = list(
            (
                await session.scalars(
                    select(Study)
                    .where(Study.sampler.in_(TASK_SAMPLERS))
                    .order_by(Study.id.desc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
    return int(total or 0), rows


async def _one(state: Any, task_id: int) -> Study:
    row = await state.optimizer.get(task_id)
    if row is None or row.sampler not in TASK_SAMPLERS:
        raise StudyNotFoundError(task_id)
    return row


async def _datasets_used(state: Any, expression: str | None, candidates: list[str]) -> list[str]:
    """The datasets an expression actually reads, among the task's chosen datasets."""
    if not expression or not candidates:
        return []
    fields = set(re.findall(r"[A-Za-z0-9_]+", expression))
    placeholders = ", ".join("?" for _ in candidates)
    rows = await state.catalog.query(
        f"SELECT DISTINCT field_id, dataset_id FROM data_field "  # noqa: S608
        f"WHERE dataset_id IN ({placeholders})",
        candidates,
    )
    found = {
        str(row["dataset_id"])
        for row in rows
        if row.get("dataset_id") is not None
        and str(row["field_id"]) in fields
    }
    return sorted(found)


async def _datasets_used_by_pair(
    state: Any,
    pairs: set[tuple[str, tuple[str, ...]]],
) -> dict[tuple[str, tuple[str, ...]], list[str]]:
    """Resolve many expression/dataset pairs with one catalog read."""
    candidates = sorted({dataset for _, datasets in pairs for dataset in datasets})
    if not candidates:
        return {pair: [] for pair in pairs}
    placeholders = ", ".join("?" for _ in candidates)
    rows = await state.catalog.query(
        f"SELECT DISTINCT field_id, dataset_id FROM data_field "  # noqa: S608
        f"WHERE dataset_id IN ({placeholders})",
        candidates,
    )
    field_datasets: dict[str, set[str]] = {}
    for row in rows:
        dataset_id = row.get("dataset_id")
        field_id = row.get("field_id")
        if dataset_id is not None and field_id is not None:
            field_datasets.setdefault(str(field_id), set()).add(str(dataset_id))

    out: dict[tuple[str, tuple[str, ...]], list[str]] = {}
    for expression, datasets in pairs:
        fields = set(re.findall(r"[A-Za-z0-9_]+", expression))
        allowed = set(datasets)
        out[(expression, datasets)] = sorted(
            {
                dataset
                for field in fields
                for dataset in field_datasets.get(field, set())
                if dataset in allowed
            }
        )
    return out


async def _progress(state: Any, ids: list[int]) -> dict[int, dict[str, Any]]:
    """Trials by state, trials answered for free, and the best value per task, counted in SQL.

    A long task holds tens of thousands of trials; reading them all to count them would
    slow the list down with every day the task runs.
    """
    out: dict[int, dict[str, Any]] = {
        i: {"states": {}, "free": 0, "fullRuns": 0, "best": None, "failures": {}} for i in ids
    }
    if not ids:
        return out
    value = func.json_extract(Trial.values, "$[0]")
    async with state.db.session() as session:
        states = await session.execute(
            select(Trial.study_id, Trial.state, func.count())
            .where(Trial.study_id.in_(ids))
            .group_by(Trial.study_id, Trial.state)
        )
        for study_id, trial_state, n in states.all():
            out[study_id]["states"][str(trial_state)] = int(n)
        free = await session.execute(
            select(Trial.study_id, func.count())
            .where(
                Trial.study_id.in_(ids),
                Trial.state.in_([TrialState.COMPLETE, TrialState.FAIL]),
                Trial.message == scheduler.FREE,
            )
            .group_by(Trial.study_id)
        )
        for study_id, n in free.all():
            out[study_id]["free"] = int(n)
        failures = await session.execute(
            select(Trial.study_id, Trial.message, func.count())
            .where(Trial.study_id.in_(ids), Trial.state == TrialState.FAIL)
            .group_by(Trial.study_id, Trial.message)
        )
        for study_id, message, n in failures.all():
            found = out[study_id]["failures"]
            found[_reason(message)] = found.get(_reason(message), 0) + int(n)
        full_runs = await session.execute(
            select(Trial.study_id, func.count())
            .where(
                Trial.study_id.in_(ids),
                Trial.state.in_([TrialState.COMPLETE, TrialState.FAIL]),
                or_(Trial.message.is_(None), Trial.message != scheduler.FREE),
                scheduler.full_run(),
            )
            .group_by(Trial.study_id)
        )
        for study_id, n in full_runs.all():
            out[study_id]["fullRuns"] = int(n)
        # An Alpha that returned no value is scored at the failure value, so it is not a best;
        # nor is a seed, which was scored before the task began.
        best = await session.execute(
            select(Trial.study_id, func.max(value))
            .where(
                Trial.study_id.in_(ids),
                Trial.state == TrialState.COMPLETE,
                value > FAILURE,
                or_(Trial.generation.is_(None), Trial.generation != 0),
            )
            .group_by(Trial.study_id)
        )
        for study_id, value in best.all():
            out[study_id]["best"] = None if value is None else float(value)
    return out


def _fields(space: Any) -> int:
    """Fields a task searches: its pool, or each variable's for a typed Template Lab template."""
    if not isinstance(space, dict):
        return 0
    pooled = len(space.get("fields") or {})
    variables = space.get("variables")
    if pooled or not isinstance(variables, list):
        return pooled
    return sum(len(v.get("fields") or {}) for v in variables if isinstance(v, dict))


def _task(row: Study, progress: dict[str, Any]) -> LabTask:
    # Read raw on purpose: this only displays, and one malformed old row must not take the
    # whole Tasks list down with a validation error.
    params = row.sampler_params or {}
    states = progress["states"]
    told = states.get(TrialState.COMPLETE, 0) + states.get(TrialState.FAIL, 0)
    template = row.sampler == TEMPLATE_SAMPLER
    objective = OBJECTIVES.get((row.objectives or ["sharpe"])[0], OBJECTIVES["sharpe"])
    return LabTask.model_validate(
        {
            "id": row.id,
            "name": row.label,
            "lab": row.sampler,
            "labName": (
                "Optimizer Lab"
                if row.sampler == GA_SAMPLER and params.get("optimizer")
                else TASK_SAMPLERS.get(row.sampler, row.sampler)
            ),
            "templateName": row.template_name if template else None,
            "template": row.template_source if template else None,
            "status": row.status,
            "stopping": bool(params.get("stopping")),
            "message": row.message,
            "region": params.get("region"),
            "delay": params.get("delay"),
            "universe": params.get("universe"),
            "universes": params.get("universes") or [],
            "neutralizations": params.get("neutralizations") or [],
            "seeds": len(params.get("seeds") or []),
            "population": params.get("population"),
            "mutationRate": params.get("mutationRate"),
            "decay": params.get("decay"),
            "alphaId": params.get("alphaId"),
            "markets": params.get("markets"),
            "decays": params.get("decays") or [],
            "truncations": params.get("truncations") or [],
            "truncation": params.get("truncation"),
            "truncationAgent": bool(params.get("truncationAgent")),
            "nanHandling": params.get("nanHandling"),
            "testPeriod": params.get("testPeriod"),
            "expression": row.template_source if row.sampler in ONE_EXPRESSION else None,
            "cores": scheduler.cores_of(row),
            "datasetIds": params.get("datasetIds") or [],
            "fields": _fields(params.get("space")),
            "target": row.max_trials,
            # What spent quota, as the scheduler counts toward the target.
            "simulated": told - progress["free"] - progress["fullRuns"],
            "cached": progress["free"],
            "fullRuns": progress["fullRuns"],
            "queued": states.get(TrialState.QUEUED, 0),
            "running": states.get(TrialState.RUNNING, 0),
            "failed": states.get(TrialState.FAIL, 0),
            "failures": [
                {"reason": reason, "count": n}
                for reason, n in sorted(progress["failures"].items(), key=lambda kv: -kv[1])[
                    :MAX_REASONS
                ]
            ],
            "best": progress["best"],
            "objectiveLabel": objective.label,
            "createdAt": row.created_at.isoformat() if row.created_at else None,
            "queuedAt": params.get("queuedAt"),
            "startedAt": row.started_at.isoformat() if row.started_at else None,
            "finishedAt": row.finished_at.isoformat() if row.finished_at else None,
        }
    )


async def _payload(state: Any, task_id: int) -> LabTask:
    row = await _one(state, task_id)
    return _task(row, (await _progress(state, [row.id]))[row.id])


_task_summary_cache: tuple[float, TaskSummary] | None = None
_task_summary_lock = asyncio.Lock()
_task_page_cache: dict[tuple[int, int], tuple[float, LabTasks]] = {}
_task_page_lock = asyncio.Lock()
TASK_PAGE_CACHE_SECONDS = 2.0


@router.get("/summary")
async def task_summary(state: State) -> TaskSummary:
    global _task_summary_cache
    now = time.monotonic()
    if _task_summary_cache is not None:
        expires_at, summary = _task_summary_cache
        if now < expires_at:
            return summary

    async with _task_summary_lock:
        now = time.monotonic()
        if _task_summary_cache is not None:
            expires_at, summary = _task_summary_cache
            if now < expires_at:
                return summary

        rows = await _rows(state)
        open_rows = [row for row in rows if row.status not in (StudyStatus.COMPLETE, StudyStatus.FAILED)]
        progress = await _progress(state, [row.id for row in open_rows])
        simulated = 0
        simulations_assigned = 0
        for row in open_rows:
            progress_row = progress[row.id]
            states = progress_row["states"]
            told = states.get(TrialState.COMPLETE, 0) + states.get(TrialState.FAIL, 0)
            simulations_assigned += row.max_trials
            simulated += told - progress_row["free"] - progress_row["fullRuns"]

        summary = TaskSummary(
            slots=state.engine.slots,
            running_cores=sum(scheduler.cores_of(row) for row in open_rows if row.status == StudyStatus.RUNNING),
            assigned_cores=sum(scheduler.cores_of(row) for row in open_rows),
            simulations_assigned=simulations_assigned,
            simulated=simulated,
            waiting=sum(row.status == StudyStatus.QUEUED for row in open_rows),
            fresh=sum(row.status == StudyStatus.IDLE for row in rows),
        )
        _task_summary_cache = (time.monotonic() + 30.0, summary)
        return summary


@router.get("")
async def list_tasks(
    state: State,
    limit: Annotated[int, Query(ge=1, le=50)] = 30,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> LabTasks:
    """A newest-first task batch and the slots the tasks share."""
    key = (limit, offset)
    now = time.monotonic()
    cached = _task_page_cache.get(key)
    if cached is not None:
        expires_at, page = cached
        if now < expires_at:
            return page

    async with _task_page_lock:
        now = time.monotonic()
        cached = _task_page_cache.get(key)
        if cached is not None:
            expires_at, page = cached
            if now < expires_at:
                return page

        total, rows = await _task_page(state, limit, offset)
        progress = await _progress(state, [r.id for r in rows])
        page = LabTasks(
            slots=state.engine.slots,
            total=total,
            offset=offset,
            tasks=[_task(r, progress[r.id]) for r in rows],
        )
        _task_page_cache[key] = (time.monotonic() + TASK_PAGE_CACHE_SECONDS, page)
        return page


async def _queue(state: Any, ids: list[int]) -> None:
    """Hand tasks to the scheduler. Each starts as soon as its cores fit."""
    queued_at = utcnow().isoformat()
    # The same lock ``remove`` holds, so a task cannot be queued while it is being deleted.
    async with contextlib.AsyncExitStack() as stack:
        for task_id in sorted(ids):
            await stack.enter_async_context(state.optimizer.lock(task_id))
        async with state.db.session() as session:
            for task_id in ids:
                row = await session.get(Study, task_id)
                if row is not None and row.status in RUNNABLE:
                    if row.status == StudyStatus.FAILED:
                        row.message = None
                        row.finished_at = None
                    row.status = StudyStatus.QUEUED
                    params = task_params(row)
                    params.queued_at = queued_at
                    row.sampler_params = params.dump()
            await session.commit()
    await scheduler.start_waiting(state.optimizer)
    await state.optimizer.notify()


@router.post("/run-all")
async def run_all(state: State) -> LabTasks:
    """Run every task not started yet, oldest first. What does not fit waits its turn."""
    fresh = sorted(r.id for r in await _rows(state) if r.status == StudyStatus.IDLE)
    await _queue(state, fresh)
    return await list_tasks(state)


# Registered before the ``/{task_id}`` routes: that path matches any single segment, so a
# literal one declared after it is never reached and answers 405 instead.
@router.post("/power-pool-workflow", status_code=202)
async def power_pool_workflow(body: AlphaIds, state: State) -> WorkflowStarted:
    """Narrow these Alphas in three steps, each on what the one before kept: unsubmitted, then
    no check FAIL or ERROR, then Power Pool Correlation passed. The survivors get After-Cost
    Sharpe.

    PnL alone decides Power Pool Correlation, so it comes first: two requests per Alpha (BRAIN
    answers the first with a Retry-After while it builds the series), and only in a region
    where a submitted Power Pool Alpha exists to collide with. Turnover and yearly-stats, one
    each, follow only for the Alphas that pass: After-Cost Sharpe on one the Power Pool
    refuses is requests spent on nothing. None of it spends quota.
    """
    alpha_ids = list(dict.fromkeys(body.alpha_ids))

    async def work(task: Task) -> str:
        stored = await state.alphas.by_ids(alpha_ids)
        unsubmitted = [a for a in alpha_ids if a in stored and not is_submitted(stored[a])]
        survivors = [a for a in unsubmitted if clean(checks_of(stored[a].get("checks")))]
        # Only an Alpha BRAIN judges as Power Pool is measured, so only its PnL is fetched.
        judged = [a for a in survivors if power_pool.is_power_pool(stored[a])]
        pool = await _pool_members(state)
        wanted = {power_pool.scope_of(stored[a]) for a in judged}
        contested = ({power_pool.scope_of(r) for r in pool.values()} & wanted) - {None}
        need = [a for a in judged if power_pool.scope_of(stored[a]) in contested] + [
            a for a, r in pool.items() if power_pool.scope_of(r) in contested
        ]
        failed = await state.backfill.fetch_each(
            task, await state.alphas.lacking_pnl(need), state.backfill.fetch_pnl, what="PnL"
        )
        found = await _power_pool(state, judged)
        passed = [r.alpha_id for r in found.rows if r.verdict in SATISFIED]
        failed += await state.backfill.fetch_each(
            task,
            await state.alphas.lacking_series(passed),
            state.backfill.fetch_returns,
            what="Turnover",
        )
        detail = (
            f"{len(unsubmitted)} Unsubmitted Alphas → {len(survivors)} with no Checks FAIL or "
            f"ERROR → {len(passed)} Pass Power Pool Correlation"
        )
        return detail + (f". {len(failed)} could not be downloaded" if failed else "")

    try:
        started = await state.backfill.start_job("power-pool-workflow", "Power Pool Workflow", work)
    except RuntimeError as exc:
        raise refuse(409, "already_running", str(exc)) from exc
    return WorkflowStarted(task_id=started)


#: The least to wait once BRAIN still refuses a correlation check after the client's own
#: retries: its limit is per hour, so asking again a minute later only spends another refusal.
PROD_WAIT = 300.0


def _prod_key(alpha_id: str) -> str:
    # The key the Alpha page keeps BRAIN's answer under, so either one fills the other.
    return f"correlation:prod:{alpha_id}"


async def _prod_correlations(
    state: State, alpha_ids: list[str], checks: dict[str, list[dict[str, Any]]]
) -> dict[str, float]:
    """Production Correlation where BRAIN has given one: a kept answer from its correlation
    check, else the PROD_CORRELATION submission check."""
    known: dict[str, float] = {}
    for alpha_id, rows in checks.items():
        for check in rows:
            value = check.get("value")
            if check.get("name") == "PROD_CORRELATION" and isinstance(value, int | float):
                known[alpha_id] = float(value)
    async with state.db.session() as session:
        for chunk in itertools.batched(alpha_ids, TRIAL_CHUNK, strict=False):
            kept = await session.execute(
                select(BrainCache.key, func.json_extract(BrainCache.body, "$.max")).where(
                    BrainCache.key.in_([_prod_key(a) for a in chunk])
                )
            )
            for key, value in kept.tuples():
                if isinstance(value, int | float):
                    known[key.removeprefix(_prod_key(""))] = float(value)
    return known


@router.post("/prod-correlation", status_code=202)
async def check_prod_correlation(body: AlphaIds, state: State) -> WorkflowStarted:
    """Ask BRAIN for the Production Correlation of each unsubmitted Alpha here it has not given
    one for, in the order sent. With ``refresh_existing``, refresh every requested unsubmitted
    Alpha instead. BRAIN limits these checks per hour, so a long list waits that out and takes
    hours. No simulation quota."""
    alpha_ids = list(dict.fromkeys(body.alpha_ids))
    refresh_existing = body.refresh_existing

    async def work(task: Task) -> str:
        stored = await state.alphas.by_ids(alpha_ids)
        checks = {a: checks_of(r.get("checks")) for a, r in stored.items()}
        known = await _prod_correlations(state, list(stored), checks)
        eligible = [a for a in alpha_ids if a in stored and not is_submitted(stored[a])]
        wanted = eligible if refresh_existing else [a for a in eligible if a not in known]
        failed = 0
        for done, alpha_id in enumerate(wanted):
            progress = f"{done} of {len(wanted)}"
            await state.tasks.update(task, progress=done / len(wanted), detail=progress)
            while True:
                try:
                    answer = await state.endpoints.correlations(alpha_id, "prod")
                except BrainRateLimited as exc:
                    if not exc.retryable:
                        raise
                    wait = min(max(exc.retry_after or 0.0, PROD_WAIT), 3600.0)
                    minutes = math.ceil(wait / 60)
                    await state.tasks.update(
                        task, detail=f"{progress} · BRAIN's hourly limit, next in {minutes} min"
                    )
                    await asyncio.sleep(wait)
                    continue
                # One Alpha BRAIN cannot check must not abandon the rest.
                except BrainError as exc:
                    log.warning("prod_correlation.failed", alpha_id=alpha_id, error=exc.message)
                    failed += 1
                    break
                async with state.db.session() as session:
                    await session.merge(
                        BrainCache(key=_prod_key(alpha_id), body=answer, fetched_at=utcnow())
                    )
                break
        detail = f"Production Correlation for {len(wanted) - failed} Alphas"
        return detail + (f". BRAIN could not check {failed}" if failed else "")

    try:
        started = await state.backfill.start_job("prod-correlation", "Production Correlation", work)
    except RuntimeError as exc:
        raise refuse(409, "already_running", str(exc)) from exc
    return WorkflowStarted(task_id=started)


@router.post("/prod-correlation/stop", status_code=204)
async def stop_prod_correlation(state: State) -> None:
    """Stop asking BRAIN. Every answer already back is kept."""
    state.backfill.cancel_job("prod-correlation")


@router.post("/power-pool-correlation")
async def power_pool_correlation_for(body: AlphaIds, state: State) -> PowerPoolCorrelation:
    """The same measurement over an explicit set of Alphas, for the panes that span tasks."""
    return await _power_pool(state, body.alpha_ids)


@router.get("/position/{task_id}")
async def task_position(
    task_id: int,
    state: State,
    limit: Annotated[int, Query(ge=1, le=50)] = 30,
) -> dict[str, int]:
    """The newest-first page offset containing one task."""
    async with state.db.session() as session:
        newer = await session.scalar(
            select(func.count())
            .select_from(Study)
            .where(Study.sampler.in_(TASK_SAMPLERS), Study.id > task_id)
        )
    return {"offset": (int(newer or 0) // limit) * limit}


@router.get("/{task_id}")
async def get_task(task_id: int, state: State) -> LabTask:
    """Read one task directly, outside the paginated list."""
    return await _payload(state, task_id)


@router.post("/{task_id}/run")
async def run(task_id: int, state: State) -> LabTask:
    """Run a task, resume a paused one, or retry a failed one. It starts once its cores fit."""
    row = await _one(state, task_id)
    if row.status not in RUNNABLE:
        raise refuse(409, "not_runnable", "Only a task not started, paused or failed can run.")
    await _queue(state, [task_id])
    return await _payload(state, task_id)


@router.post("/{task_id}/pause")
async def pause(task_id: int, state: State) -> LabTask:
    """Queue nothing more for now. Simulations already sent finish; the rest come off."""
    # Read under the lock: checked outside it, a task that finished its last trial in the
    # meantime was written back to PAUSED, and a finished task holds no cores.
    async with state.optimizer.lock(task_id):
        row = await _one(state, task_id)
        stopping = task_params(row).stopping
        if row.status not in (StudyStatus.RUNNING, StudyStatus.QUEUED) or stopping:
            raise refuse(409, "not_running", "Only a running or waiting task can pause.")
        await state.optimizer.set_status(task_id, StudyStatus.PAUSED)
        await state.engine.drop_queued(row.task)
        await scheduler.prune_unsent(state.optimizer, task_id)
    await scheduler.start_waiting(state.optimizer)
    return await _payload(state, task_id)


@router.post("/{task_id}/stop")
async def stop(task_id: int, state: State) -> LabTask:
    """Finish a task early. Simulations already sent still finish and are scored.

    Pressed on a task that is *already* stopping, it forces: what is out on BRAIN is
    cancelled where it can be, the trials close whatever their simulations are doing, and
    the cores come back. There is no separate button because there is no separate
    intention — the second press means the first one did not work.
    """
    row = await _one(state, task_id)
    if row.status not in (StudyStatus.RUNNING, StudyStatus.PAUSED, StudyStatus.QUEUED):
        raise refuse(409, "not_started", "Only a task that has been run can stop.")
    await scheduler.stop_task(state.optimizer, row, force=task_params(row).stopping)
    return await _payload(state, task_id)


@router.patch("/{task_id}")
async def change(task_id: int, body: TaskChange, state: State) -> LabTask:
    """Change a task's cores or simulations. Completed Template tasks can be extended."""
    row = await _one(state, task_id)
    extending_template = (
        row.status == StudyStatus.COMPLETE
        and row.sampler == TEMPLATE_SAMPLER
        and body.simulations is not None
        and body.simulations > row.max_trials
    )
    if row.status in FINISHED and not extending_template:
        raise refuse(409, "finished", "A finished task can't change.")
    if body.cores and body.cores > state.engine.slots:
        raise refuse(
            422,
            "too_many_cores",
            f"The engine has {state.engine.slots} slots, so a task cannot hold {body.cores}.",
        )
    cores = body.cores or scheduler.cores_of(row)
    free = await scheduler.resize_task(state.optimizer, row, cores, body.simulations)
    if free is not None:
        raise refuse(409, "no_cores", f"Only {free} more cores are free right now.")
    return await _payload(state, task_id)


@router.put("/{task_id}/name")
async def rename(task_id: int, body: TaskName, state: State) -> LabTask:
    """Name a task, whatever its state. Nothing it runs changes."""
    await _one(state, task_id)  # 404 for an unknown task
    async with state.db.session() as session:
        await session.execute(
            update(Study).where(Study.id == task_id).values(label=(body.name or "").strip() or None)
        )
    return await _payload(state, task_id)


@router.delete("/{task_id}")
async def remove(task_id: int, state: State) -> TaskRemoved:
    """Remove a task that is not running. The Alphas it found stay in Alphas."""
    # Held across the check and the delete: a ``run`` landing between them queued work for a
    # task whose rows were then deleted under it, leaving simulations nothing would score.
    async with state.optimizer.lock(task_id):
        row = await _one(state, task_id)
        # Asks the simulation rows, not the trials: a task that failed mid-round never scores
        # its last trials, so they read RUNNING forever after their simulations finished.
        async with state.db.session() as session:
            out = await session.scalar(
                select(func.count())
                .select_from(SimulationRecord)
                .where(
                    SimulationRecord.task == row.task,
                    SimulationRecord.status.in_([SimStatus.PENDING, SimStatus.RUNNING]),
                )
            )
        if row.status in (StudyStatus.RUNNING, StudyStatus.QUEUED) or out:
            raise refuse(409, "running", "Pause or stop the task first: simulations are still out.")
        await state.engine.drop_queued(row.task)
        await state.optimizer.delete(task_id)
        await state.engine.set_quota(row.task, 0, enabled=False)
    await state.optimizer.notify()
    return TaskRemoved(removed=task_id)


@router.get("/{task_id}/top")
async def top(
    task_id: int,
    state: State,
    # A sweep's whole result set is worth scrolling, so the ceiling is a day's
    # simulations rather than a page; the caller asks for what it means to show.
    limit: Annotated[int, Query(ge=1, le=5000)] = 20,
) -> list[RankedAlpha]:
    """The task's best Alphas on what it searches for. Seeds are not among them."""
    await _one(state, task_id)  # 404 for an unknown task
    value = func.json_extract(Trial.values, "$[0]")
    # A task can have many free cache hits for the same Alpha. Rank each Alpha's trials
    # before applying the result limit, keeping its best one; trials without an Alpha remain
    # separate so failed/missing results are not collapsed together.
    identity = case(
        (Trial.alpha_id.is_(None), cast(Trial.id, String)),
        else_=Trial.alpha_id,
    )
    ranked_trials = (
        select(
            Trial.id.label("id"),
            value.label("value"),
            func.row_number()
            .over(
                partition_by=(Trial.alpha_id.is_(None), identity),
                order_by=(value.desc(), Trial.number.asc()),
            )
            .label("alpha_rank"),
        )
        .where(
            Trial.study_id == task_id,
            Trial.state == TrialState.COMPLETE,
            or_(Trial.generation.is_(None), Trial.generation != 0),
        )
        .subquery()
    )
    async with state.db.session() as session:
        best = list(
            (
                await session.scalars(
                    select(Trial)
                    .join(ranked_trials, ranked_trials.c.id == Trial.id)
                    .where(ranked_trials.c.alpha_rank == 1)
                    .order_by(ranked_trials.c.value.desc(), Trial.number.asc())
                    .limit(limit)
                )
            ).all()
        )
    stored = await state.alphas.by_ids([t.alpha_id for t in best if t.alpha_id])
    colors = await state.alphas.colors_by_ids([t.alpha_id for t in best if t.alpha_id])
    current = {a: checks_of(r.get("checks")) for a, r in stored.items() if r.get("checks")}
    prod = await _prod_correlations(state, list(stored), current)
    # No download is started from here. Reading a page is not asking for one, and these are
    # three BRAIN requests per Alpha: enough of them earns a 429, which pauses *every* caller
    # of the shared client -- the simulation engine's dispatch and polling included. Calculate
    # After-Cost Sharpe is the way to ask, and it says how many it will fetch before it does.
    return [
        RankedAlpha.model_validate(
            r
            | {
                "longCount": (stored.get(r["alphaId"]) or {}).get("long_count"),
                "shortCount": (stored.get(r["alphaId"]) or {}).get("short_count"),
                "color": colors.get(r["alphaId"]),
                "afterCostSharpe": (stored.get(r["alphaId"]) or {}).get("after_cost_t10"),
                "testSharpe": (stored.get(r["alphaId"]) or {}).get("test_sharpe"),
                "testFitness": (stored.get(r["alphaId"]) or {}).get("test_fitness"),
                "prodCorrelation": prod.get(r["alphaId"]),
                "powerPool": power_pool.is_power_pool(stored.get(r["alphaId"])),
                "submitted": is_submitted(stored.get(r["alphaId"])),
            }
        )
        for r in ranked(best, current)
    ]


@router.get("/{task_id}/dataset-trials")
async def dataset_trials(
    task_id: int,
    state: State,
    dataset_id: Annotated[str, Query(min_length=1)],
) -> list[int]:
    """Trial IDs in this task whose expressions use a field in the selected dataset."""
    task = await _one(state, task_id)
    if dataset_id not in (task.sampler_params or {}).get("datasetIds", []):
        raise refuse(400, "dataset_not_selected", "That dataset was not selected for this task.")
    field_rows = await state.catalog.query(
        "SELECT DISTINCT field_id FROM data_field WHERE dataset_id = ?", [dataset_id]
    )
    field_ids = {str(row["field_id"]) for row in field_rows}
    if not field_ids:
        return []

    async with state.db.session() as session:
        trials = (
            await session.execute(
                select(Trial.id, Trial.expression).where(
                    Trial.study_id == task_id,
                    Trial.state == TrialState.COMPLETE,
                    or_(Trial.generation.is_(None), Trial.generation != 0),
                )
            )
        ).tuples()
    return [
        trial_id
        for trial_id, expression in trials
        if expression and field_ids.intersection(re.findall(r"[A-Za-z0-9_]+", expression))
    ]


#: Verdicts that let an Alpha into the Power Pool on correlation.
SATISFIED = frozenset({"clear", "beats"})


async def _pool_members(state: State) -> dict[str, dict[str, Any]]:
    """Your submitted Power Pool Alphas, by id."""
    submitted = await state.alphas.by_ids(
        [str(r["alpha_id"]) for r in await state.alphas.submitted_members()]
    )
    return {a: r for a, r in submitted.items() if power_pool.is_power_pool(r)}


async def _power_pool(state: State, alpha_ids: list[str]) -> PowerPoolCorrelation:
    """Correlate these Alphas against the submitted Power Pool, region by region."""
    pool_meta = await _pool_members(state)
    stored = await state.alphas.by_ids(list(dict.fromkeys(alpha_ids)))
    # BRAIN attaches POWER_POOL_CORRELATION only to Alphas it would judge this way, so the
    # rest of the sweep is nothing to do with the Power Pool and is counted, not measured.
    candidates = {a: r for a, r in stored.items() if power_pool.is_power_pool(r)}
    grid = await state.alphas.pnl_grid([*candidates, *pool_meta])
    has_pnl = set(grid[0])

    by_region: dict[str, list[str]] = {}
    for alpha_id, r in pool_meta.items():
        region = power_pool.scope_of(r)
        if region is not None:
            by_region.setdefault(region, []).append(alpha_id)

    meta = candidates | pool_meta
    without_pnl: list[str] = []
    wanted: dict[str, list[str]] = {}
    # A region with nothing submitted in it needs no series and no arithmetic: there is
    # nothing for its Alphas to be correlated against, so each one is the first of its region
    # and clear on this rule. Leaving them out read as a refusal, which is the opposite.
    unopposed: dict[str, list[str]] = {}
    for alpha_id in dict.fromkeys(alpha_ids):
        row = candidates.get(alpha_id)
        region = power_pool.scope_of(row) if row else None
        if region is None:
            continue
        if region not in by_region:
            unopposed.setdefault(region, []).append(alpha_id)
            continue
        # The region is listed even when none of its Alphas can be measured yet, so its
        # scope still names the pool members a Portfolio sync has not downloaded.
        measurable = wanted.setdefault(region, [])
        if alpha_id in has_pnl:
            measurable.append(alpha_id)
        else:
            without_pnl.append(alpha_id)

    # Nothing is downloaded here: an Alpha with no series is reported in ``without_pnl`` and
    # left out, and the Power Pool Workflow fetches it when the reader wants it.

    scopes: list[PowerPoolScope] = []
    measured: list[PowerPoolRow] = [
        PowerPoolRow.model_validate(r | {"region": region})
        for region, ids in unopposed.items()
        for r in power_pool.correlate(grid, meta, ids, [])
    ]
    scopes.extend(
        PowerPoolScope(region=region, pool=[], pool_without_pnl=[]) for region in unopposed
    )
    for region in sorted(wanted, key=lambda r: (-len(wanted[r]), r)):
        members = by_region[region]
        # Every member, synced or not: a member without PnL is a collision nobody measured,
        # and an unsynced pool must read as unmeasured, not as an empty one.
        found = await asyncio.to_thread(power_pool.correlate, grid, meta, wanted[region], members)
        measured.extend(PowerPoolRow.model_validate(r | {"region": region}) for r in found)
        scopes.append(
            PowerPoolScope(
                region=region,
                pool=members,
                pool_without_pnl=[m for m in members if m not in has_pnl],
            )
        )

    return PowerPoolCorrelation(
        ceiling=power_pool.CEILING,
        sharpe_edge=ESCAPE,
        pool_size=len(pool_meta),
        power_pool_alphas=len(candidates),
        other_alphas=len(stored) - len(candidates),
        without_pnl=without_pnl,
        rows=measured,
        scopes=scopes,
    )


class TaskAlpha(RankedAlpha):
    """A submittable Alpha, with the task that found it."""

    task_id: int
    task_name: str


#: Ids per ``IN`` list, under SQLite's cap on bound variables.
TRIAL_CHUNK = 900
SUBMITTABLE_CACHE_SECONDS = 30.0
_submittable_cache: tuple[float, list[TaskAlpha]] | None = None
_submittable_lock = asyncio.Lock()

#: (Trial id, its Alpha) -> refused when it was simulated. A finished trial's own checks never
#: change, and judging every one again on each refresh decoded tens of thousands of check
#: lists. The Alpha is in the key because SQLite can give a deleted trial's id to a new one.
_REFUSED: dict[tuple[int, str | None], bool] = {}


async def _not_refused(session: Any, ids: list[tuple[int, str | None]]) -> list[int]:
    """The trials of ``ids`` BRAIN did not refuse when they ran, judged once per trial."""
    unknown = [i for i, alpha_id in ids if (i, alpha_id) not in _REFUSED]
    raw: list[tuple[int, str | None, str | None]] = []
    for chunk in itertools.batched(unknown, TRIAL_CHUNK, strict=False):
        raw += (
            await session.execute(
                select(Trial.id, Trial.alpha_id, func.json_extract(Trial.result, "$.checks")).where(
                    Trial.id.in_(chunk)
                )
            )
        ).tuples()

    def judge() -> None:
        for trial_id, alpha_id, checks in raw:
            refused = verdict(json.loads(checks) if checks else []) == "refused"
            _REFUSED[trial_id, alpha_id] = refused

    # Off the event loop: the first refresh after a start judges every finished trial.
    await asyncio.to_thread(judge)
    return [i for i, alpha_id in ids if not _REFUSED.get((i, alpha_id), False)]


async def _submittable_alphas_uncached(state: State) -> list[TaskAlpha]:
    """Every Alpha from every task that nothing BRAIN reports refuses: each check PASS, WARNING
    or PENDING, apart from the ones that never gate (``vault.yields.IGNORED_CHECKS``).

    Judged on the vault's checks where it has them, as a task's own list is. Each Alpha once,
    from the task that found it first.
    """
    started = time.perf_counter()
    stages: dict[str, float] = {}
    tasks = {row.id: row for row in await _rows(state)}
    stages["rows"] = time.perf_counter() - started
    async with state.db.session() as session:
        ids = list(
            (
                await session.execute(
                    select(Trial.id, Trial.alpha_id)
                    .where(
                        Trial.study_id.in_(list(tasks)),
                        Trial.state == TrialState.COMPLETE,
                        Trial.alpha_id.is_not(None),
                        or_(Trial.generation.is_(None), Trial.generation != 0),
                    )
                    .order_by(Trial.study_id, Trial.number)
                )
            ).tuples()
        )
        # A check that FAILed at simulation time stays failed: BRAIN's later checks only
        # settle what was PENDING. Only the rest are read whole, about one in ten measured.
        kept = await _not_refused(session, ids)
        trials: list[Trial] = []
        for chunk in itertools.batched(kept, TRIAL_CHUNK, strict=False):
            trials += (await session.scalars(select(Trial).where(Trial.id.in_(chunk)))).all()
    stages["trials"] = time.perf_counter() - started - stages["rows"]
    trials.sort(key=lambda t: (t.study_id, t.number))
    stored = await state.alphas.by_ids(list({str(t.alpha_id) for t in trials}))
    stages["vault"] = time.perf_counter() - started - stages["rows"] - stages["trials"]
    current = {a: checks_of(r.get("checks")) for a, r in stored.items() if r.get("checks")}
    prod_started = time.perf_counter()
    prod = await _prod_correlations(state, list(stored), current)
    stages["prod"] = time.perf_counter() - prod_started
    by_trial = {t.id: t.study_id for t in trials}
    ranked_rows = ranked(trials, current)
    seen: set[str] = set()
    pairs: set[tuple[str, tuple[str, ...]]] = set()
    for r in ranked_rows:
        if not r["submittable"]:
            continue
        alpha_id = str(r["alphaId"])
        if alpha_id in seen:
            continue
        task = tasks[by_trial[r["trialId"]]]
        candidates = tuple(sorted(set((task.sampler_params or {}).get("datasetIds") or [])))
        pairs.add((str(r.get("expression") or ""), candidates))
        seen.add(alpha_id)
    dataset_cache = await _datasets_used_by_pair(state, pairs)
    out: list[TaskAlpha] = []
    seen = set()
    for r in ranked_rows:
        alpha_id = str(r["alphaId"])
        if not r["submittable"] or alpha_id in seen:
            continue
        seen.add(alpha_id)
        task = tasks[by_trial[r["trialId"]]]
        vault = stored.get(alpha_id) or {}
        expression = r.get("expression")
        candidates = tuple(sorted(set((task.sampler_params or {}).get("datasetIds") or [])))
        dataset_key = (str(expression or ""), candidates)
        out.append(
            TaskAlpha.model_validate(
                r
                | {
                    "longCount": vault.get("long_count"),
                    "shortCount": vault.get("short_count"),
                    "afterCostSharpe": vault.get("after_cost_t10"),
                    "testSharpe": vault.get("test_sharpe"),
                    "testFitness": vault.get("test_fitness"),
                    "prodCorrelation": prod.get(alpha_id),
                    "submitted": is_submitted(vault),
                    "datasetIds": dataset_cache[dataset_key],
                    "taskId": task.id,
                    "taskName": task.label
                    or task.template_name
                    or TASK_SAMPLERS.get(task.sampler, task.sampler),
                }
            )
        )
    stages["ranking_datasets"] = time.perf_counter() - started - sum(
        value for name, value in stages.items() if name != "ranking_datasets"
    )
    log.info("submittable.stage", duration=time.perf_counter() - started, stages=stages, rows=len(out))
    return out


@router.get("/submittable")
async def submittable_alphas(state: State) -> list[TaskAlpha]:
    global _submittable_cache
    now = time.monotonic()
    if _submittable_cache is not None:
        expires_at, rows = _submittable_cache
        if now < expires_at:
            log.info("submittable.cache_hit", rows=len(rows))
            return rows

    async with _submittable_lock:
        now = time.monotonic()
        if _submittable_cache is not None:
            expires_at, rows = _submittable_cache
            if now < expires_at:
                log.info("submittable.cache_hit", rows=len(rows))
                return rows
        rows = await _submittable_alphas_uncached(state)
        _submittable_cache = (time.monotonic() + SUBMITTABLE_CACHE_SECONDS, rows)
        return rows
