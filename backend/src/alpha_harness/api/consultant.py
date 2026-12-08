"""Consultant metrics and Osmosis allocation support for the authenticated account."""

import asyncio
from datetime import date
from typing import Any

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from ..brain.filters import AlphaQuery, Filter
from ..labs.fastexpr import ParseError, data_fields, operator_names, parse
from ..schemas import Out, WIRE
from ..tools import portfolio
from ..vault.store import json_list
from .deps import State, refuse

router = APIRouter(prefix="/api/consultant", tags=["consultant"])


class OsmosisScope(Out):
    region: str
    delay: int
    points_allocated: int
    alphas: int
    scalable: bool


class OsmosisCandidate(Out):
    alpha_id: str
    name: str | None
    expression: str | None
    type: str | None
    status: str | None
    region: str
    delay: int
    date_submitted: str | None
    universe: str | None
    osmosis_points: int
    points_reported: bool
    sharpe: float | None
    investability_sharpe: float | None
    turnover: float | None
    drawdown: float | None
    neutralization: str | None
    pyramids: list[str] = Field(default_factory=list)
    data_fields: list[str] = Field(default_factory=list)
    operators: list[str] = Field(default_factory=list)
    correlation: float | None = None


class OsmosisAllocations(Out):
    candidates: list[OsmosisCandidate]
    scopes: list[OsmosisScope]
    total: int


class OsmosisPointsUpdate(BaseModel):
    model_config = WIRE

    osmosis_points: int = Field(ge=0, le=100_000)


class OsmosisPointsSaved(Out):
    alpha_id: str
    osmosis_points: int


class ThemeDataset(Out):
    id: str
    name: str


class ThemeArticle(Out):
    title: str
    url: str


class ConsultantTheme(Out):
    id: str
    name: str
    description: str | None
    requirements: str | None
    recommended_datasets: list[ThemeDataset] = Field(default_factory=list)
    recommended_articles: list[ThemeArticle] = Field(default_factory=list)


class ConsultantThemes(Out):
    themes: list[ConsultantTheme]


@router.get("/summary")
async def summary(state: State) -> dict[str, Any]:
    """Return BRAIN's consultant summary unchanged; its response schema is undocumented."""
    return await state.endpoints.consultant_summary()


@router.get("/themes")
async def themes(state: State) -> ConsultantThemes:
    """Themes available to this account, with their descriptions."""
    records = await state.endpoints.themes()
    return ConsultantThemes(
        themes=[
            ConsultantTheme(
                id=str(record.get("id") or record.get("name") or index),
                name=str(record.get("name") or record.get("title") or record.get("id") or "Theme"),
                description=_theme_text(record, "multiplierDescription", "description"),
                requirements=_theme_text(record, "requirements"),
                recommended_datasets=_theme_datasets(record),
                recommended_articles=_theme_articles(record),
            )
            for index, record in enumerate(records)
        ]
    )


def _theme_text(record: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = record.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return None


def _theme_datasets(record: dict[str, Any]) -> list[ThemeDataset]:
    datasets = record.get("recommendedDatasets")
    if not isinstance(datasets, list):
        return []
    return [
        ThemeDataset(id=str(dataset["id"]), name=str(dataset["name"]))
        for dataset in datasets
        if isinstance(dataset, dict) and dataset.get("id") and dataset.get("name")
    ]


def _theme_articles(record: dict[str, Any]) -> list[ThemeArticle]:
    articles = record.get("recommendedArticles")
    if not isinstance(articles, list):
        return []
    return [
        ThemeArticle(title=str(article["title"]), url=str(article["url"]))
        for article in articles
        if isinstance(article, dict) and article.get("title") and article.get("url")
    ]


@router.get("/allocations")
async def allocations(
    state: State,
    region: str | None = Query(default=None),
    delay: int | None = Query(default=None, ge=0),
    submitted_after: date | None = Query(default=None),
) -> OsmosisAllocations:
    """Read scope totals, or a single scope's submitted Alpha assignments from BRAIN.

    Quality and expression diversity are enriched from the local vault, which avoids one
    additional platform request per Alpha.
    """
    if (region is None) != (delay is None):
        raise refuse(422, "scope_incomplete", "Provide both region and delay to load a scope.")
    candidates: list[OsmosisCandidate] = []
    local_rows: dict[str, dict[str, Any]] = {}
    offset = 0
    page_size = 500
    total_count: int | None = None
    if region is not None and delay is not None:
        while total_count is None or offset < total_count:
            page = await state.endpoints.list_alphas(
                AlphaQuery(
                    limit=page_size,
                    offset=offset,
                    order="-dateSubmitted",
                    filters=[
                        Filter("status", "!=", "UNSUBMITTED"),
                        Filter("settings.region", "=", region),
                        Filter("settings.delay", "=", delay),
                    ],
                    hidden=None,
                )
            )
            raw_rows = [row for row in page.get("results", []) if isinstance(row, dict)]
            total_count = max(int(page.get("count") or 0), offset + len(raw_rows))
            if not raw_rows:
                break
            alpha_ids = [str(row.get("id")) for row in raw_rows if row.get("id")]
            local_rows.update(await state.alphas.by_ids(alpha_ids))

            for raw in raw_rows:
                alpha_id = raw.get("id")
                if raw.get("type") == "RA_PARENT":
                    continue
                settings = raw.get("settings") if isinstance(raw.get("settings"), dict) else {}
                alpha_region = settings.get("region") or raw.get("region")
                alpha_delay = (
                    settings.get("delay") if settings.get("delay") is not None else raw.get("delay")
                )
                if not isinstance(alpha_id, str) or not isinstance(alpha_region, str) or alpha_delay is None:
                    continue
                sample = raw.get("is") if isinstance(raw.get("is"), dict) else {}
                constrained = sample.get("investabilityConstrained")
                constrained = constrained if isinstance(constrained, dict) else {}
                stored = local_rows.get(alpha_id) or {}
                code_object = raw.get("regular") or raw.get("combo") or raw.get("selection") or {}
                expression = (
                    code_object.get("code") if isinstance(code_object, dict) else None
                ) or stored.get("expression")
                fields: list[str] = []
                operators: list[str] = []
                if isinstance(expression, str):
                    try:
                        tree = parse(expression)
                        fields = data_fields(tree)
                        operators = operator_names(tree)
                    except ParseError:
                        pass
                points_value = raw.get("osmosisPoints")
                points_reported = isinstance(points_value, int | float) and not isinstance(
                    points_value, bool
                )
                candidates.append(
                    OsmosisCandidate(
                        alpha_id=alpha_id,
                        name=raw.get("name"),
                        expression=expression if isinstance(expression, str) else None,
                        type=raw.get("type"),
                        status=raw.get("status"),
                        region=alpha_region,
                        delay=int(alpha_delay),
                        date_submitted=raw.get("dateSubmitted"),
                        universe=settings.get("universe") or raw.get("universe"),
                        neutralization=settings.get("neutralization"),
                        osmosis_points=int(points_value) if points_reported else 0,
                        points_reported=points_reported,
                        sharpe=(
                            sample.get("sharpe")
                            if sample.get("sharpe") is not None
                            else stored.get("sharpe")
                        ),
                        investability_sharpe=constrained.get("sharpe"),
                        turnover=(
                            sample.get("turnover")
                            if sample.get("turnover") is not None
                            else stored.get("turnover")
                        ),
                        drawdown=sample.get("drawdown"),
                        pyramids=json_list(stored.get("pyramids")),
                        data_fields=fields,
                        operators=operators,
                        correlation=None,
                    )
                )
            offset += len(raw_rows)

    correlation_candidates = [
        candidate
        for candidate in candidates
        if submitted_after is None
        or (
            candidate.date_submitted is not None
            and candidate.date_submitted[:10] >= submitted_after.isoformat()
        )
    ]
    correlation_ids = [candidate.alpha_id for candidate in correlation_candidates]
    correlations: dict[str, float | None] = {}
    if correlation_ids:
        series = await state.alphas.series(correlation_ids)
        meta = await state.alphas.by_ids(correlation_ids)
        correlations = await asyncio.to_thread(
            portfolio.highest_correlations,
            series,
            meta,
            correlation_ids,
        )
    candidates = [
        candidate.model_copy(update={"correlation": correlations.get(candidate.alpha_id)})
        for candidate in candidates
    ]
    consultant = await state.endpoints.consultant_summary()
    scopes = [
        OsmosisScope.model_validate(scope)
        for scope in consultant.get("osmosis", [])
        if isinstance(scope, dict)
        and isinstance(scope.get("region"), str)
        and scope.get("delay") is not None
    ]
    totals: dict[str, tuple[int, int]] = {}
    for candidate in candidates:
        scope_key = f"{candidate.region}|{candidate.delay}"
        points, count = totals.get(scope_key, (0, 0))
        if candidate.osmosis_points > 0:
            points += candidate.osmosis_points
            count += 1
        totals[scope_key] = points, count
    confirmed_scopes = {
        f"{scope.region}|{scope.delay}"
        for scope in scopes
        if totals.get(f"{scope.region}|{scope.delay}", (0, 0))
        == (scope.points_allocated, scope.alphas)
    }
    candidates = [
        candidate.model_copy(
            update={
                "points_reported": candidate.points_reported
                or f"{candidate.region}|{candidate.delay}" in confirmed_scopes
            }
        )
        for candidate in candidates
    ]
    return OsmosisAllocations(candidates=candidates, scopes=scopes, total=len(candidates))


@router.patch("/allocations/{alpha_id}")
async def update_osmosis_points(
    alpha_id: str, body: OsmosisPointsUpdate, state: State
) -> OsmosisPointsSaved:
    """Update one submitted Alpha's Osmosis points after client-side review."""
    current = await state.endpoints.alpha_body(alpha_id)
    if not current.get("status") or current.get("status") == "UNSUBMITTED":
        raise refuse(409, "alpha_not_submitted", "Osmosis points can only be set on submitted Alphas.")
    updated = await state.endpoints.update_alpha(
        alpha_id,
        {"osmosisPoints": body.osmosis_points or None},
    )
    if "osmosisPoints" not in updated:
        updated = await state.endpoints.alpha_body(alpha_id)
    if "osmosisPoints" not in updated:
        raise refuse(
            502,
            "osmosis_points_unconfirmed",
            "BRAIN did not confirm the Osmosis point value after the update.",
        )
    applied = updated["osmosisPoints"]
    if applied is None and body.osmosis_points == 0:
        return OsmosisPointsSaved(alpha_id=alpha_id, osmosis_points=0)
    if not isinstance(applied, int | float) or isinstance(applied, bool):
        raise refuse(
            502,
            "osmosis_points_unconfirmed",
            "BRAIN did not confirm the Osmosis point value after the update.",
        )
    if int(applied) != body.osmosis_points:
        raise refuse(502, "osmosis_points_not_applied", "BRAIN returned a different Osmosis point value.")
    return OsmosisPointsSaved(alpha_id=alpha_id, osmosis_points=int(applied))