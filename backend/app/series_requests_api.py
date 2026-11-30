"""series_requests_api.py - Series Requests below an Experiment Request (user decision 2026-11-30).

All rules live in db/series_requests.py (tripplet_project); this module maps them to HTTP. The browser sends only
IDs and values - yarn and jet IDs are checked against the same master lists Create Experiment uses.

GET    /api/requests/{rid}/series-requests            list + summary + inheritable fields + bracket values + rights
POST   /api/requests/{rid}/series-requests            {items:[{title, yarn_id, jet_id, notes, overrides}]} -> new rows
POST   /api/requests/{rid}/series-requests/approve    {ids: null | [..]}   superuser: whole bracket or parts
POST   /api/requests/{rid}/series-requests/refine     {ids, change, kind, reason}   multi-select proposal
POST   /api/requests/{rid}/series-requests/order      {ids}
PUT    /api/series-requests/{id}                      {values, kind, reason}
GET    /api/series-requests/{id}/versions
POST   /api/series-requests/{id}/deny|close|reopen    DELETE /api/series-requests/{id}
POST   /api/series-requests/versions/{vid}/approve|reject
GET    /api/series-requests/masters                   yarns + jets to choose from
GET    /api/series/{sid}/series-request               stamp of the series + options + can_edit
PUT    /api/series/{sid}/series-request               {sr_id | null}
GET    /api/series-requests/options?request_id=|experiment_id=   approved series requests (Create Experiment)
"""
from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from . import core  # noqa: F401
from .deps import current_user

from db import experiment_create as ec  # noqa: E402
from db import experiment_requests as er  # noqa: E402
from db import series_requests as sr  # noqa: E402
from db import trial_actions as ta  # noqa: E402

router = APIRouter()


def _json(obj: Any, status: int = 200) -> Response:
    return Response(json.dumps(obj, default=str), media_type="application/json", status_code=status)


def _err(status: int, code: str, detail: str, **vars: Any) -> JSONResponse:
    body: Dict[str, Any] = {"code": code, "detail": detail}
    if vars:
        body["vars"] = vars
    return JSONResponse(status_code=status, content=body)


_STATUS = {"no_table": 409, "no_right": 403, "not_found": 404, "in_use": 409, "closed": 409}


def _run(fn, *a, **k):
    try:
        return fn(*a, **k), None
    except sr.SeriesRequestError as e:
        return None, _err(_STATUS.get(e.code, 400), e.code, str(e), **e.vars)


def _masters() -> Dict[str, Any]:
    yarns = [{"id": y["id"], "name": y["name"], "group": g.get("label") or ""}
             for g in ec.yarn_tree()["groups"] for y in g["yarns"]]
    jets = [{"id": j["id"], "name": j["name"], "group": g.get("label") or ""} for g in ec.jet_tree() for j in g["jets"]]
    return {"yarns": yarns, "jets": jets}


def _check_ids(items: List[Dict[str, Any]]) -> Optional[JSONResponse]:
    want_y = {int(i["yarn_id"]) for i in items if i.get("yarn_id") not in (None, "", 0)}
    want_j = {int(i["jet_id"]) for i in items if i.get("jet_id") not in (None, "", 0)}
    if not want_y and not want_j:
        return None
    m = _masters()
    if want_y - {y["id"] for y in m["yarns"]}:
        return _err(400, "bad_yarn", "Unknown yarn.")
    if want_j - {j["id"] for j in m["jets"]}:
        return _err(400, "bad_jet", "Unknown jet.")
    return None


def _viewable(request_id: int, user) -> Any:
    row = sr.bracket(request_id)
    if row is None:
        return None, _err(404, "not_found", "This request does not exist.")
    if not er.can_view(user, row):
        return None, _err(403, "forbidden", "You are not allowed to open this request.")
    return row, None


def _bracket_values(row: Dict[str, Any]) -> Dict[str, str]:
    return {f["name"]: er.display_text(f["name"], row.get(f["name"])) for f in sr.inheritable_fields()}


# --------------------------------------------------------------------------- bracket
@router.get("/api/requests/{request_id}/series-requests")
def list_items(request_id: int, user: Dict[str, Any] = Depends(current_user)):
    row, err = _viewable(request_id, user)
    if err:
        return err
    ready = sr.tables_ready()
    items = sr.list_for_request(request_id) if ready else []
    own = str(row.get("CreatedBy") or "") == str(user.get("id") or "-")
    return _json({
        "ready": ready, "items": items, "summary": sr.summary(items),
        "fields": sr.inheritable_fields(), "bracket": _bracket_values(row),
        "title": str(row.get("Titel") or ""), "status_id": row.get("RequestStatus"),
        "can_edit": ready and sr.can_edit_bracket(user, row), "is_superuser": sr.is_superuser(user),
        "is_requester": own,
    })


class ItemsBody(BaseModel):
    items: List[Dict[str, Any]]


@router.post("/api/requests/{request_id}/series-requests")
def create_items(request_id: int, body: ItemsBody, user: Dict[str, Any] = Depends(current_user)):
    bad = _check_ids(body.items)
    if bad:
        return bad
    ids, err = _run(sr.create_many, user, request_id, body.items)
    return err or _json({"ids": ids})


class IdsBody(BaseModel):
    ids: Optional[List[int]] = None


@router.post("/api/requests/{request_id}/series-requests/approve")
def approve(request_id: int, body: IdsBody, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.approve, user, request_id, body.ids)
    return err or _json(res)


class RefineBody(BaseModel):
    ids: List[int]
    change: Dict[str, Any]
    kind: str = "refine"
    reason: str = ""


@router.post("/api/requests/{request_id}/series-requests/refine")
def refine(request_id: int, body: RefineBody, user: Dict[str, Any] = Depends(current_user)):
    own = {i["id"] for i in sr.list_for_request(request_id)}
    if not body.ids or set(body.ids) - own:
        return _err(400, "invalid", "A series request does not belong to this request.")
    bad = _check_ids([body.change])
    if bad:
        return bad
    res, err = _run(sr.refine_many, user, body.ids, body.change, kind=body.kind, reason=body.reason)
    return err or _json(res)


@router.post("/api/requests/{request_id}/series-requests/order")
def order(request_id: int, body: IdsBody, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.reorder, user, request_id, body.ids or [])
    return err or _json({"ok": True})


# --------------------------------------------------------------------------- one series request
@router.get("/api/series-requests/masters")
def masters(_user: Dict[str, Any] = Depends(current_user)):
    return _json(_masters())


@router.get("/api/series-requests/options")
def options(request_id: Optional[int] = None, experiment_id: Optional[int] = None,
            _user: Dict[str, Any] = Depends(current_user)):
    rid = request_id
    if rid is None and experiment_id is not None:
        rid = sr.bracket_of_experiment(experiment_id)
    return _json({"request_id": rid, "options": sr.options_for_request(rid)})


class UpdateBody(BaseModel):
    values: Dict[str, Any]
    kind: str = "correction"
    reason: str = ""


@router.put("/api/series-requests/{sr_id}")
def update(sr_id: int, body: UpdateBody, user: Dict[str, Any] = Depends(current_user)):
    bad = _check_ids([body.values])
    if bad:
        return bad
    res, err = _run(sr.update, user, sr_id, body.values, kind=body.kind, reason=body.reason)
    return err or _json(res)


def _sr_viewable(sr_id: int, user):
    rows = sr._fetch(f"SELECT ExperimentRequestID FROM {sr.T_SR} WHERE ID = ?", [int(sr_id)]) if sr.tables_ready() else []
    if not rows:
        return _err(404, "not_found", "The series request does not exist.")
    _row, err = _viewable(int(rows[0]["ExperimentRequestID"]), user)
    return err


@router.get("/api/series-requests/{sr_id}/versions")
def versions(sr_id: int, user: Dict[str, Any] = Depends(current_user)):
    err = _sr_viewable(sr_id, user)
    return err or _json({"versions": sr.versions(sr_id)})


class ReasonBody(BaseModel):
    reason: str = ""


@router.post("/api/series-requests/{sr_id}/deny")
def deny(sr_id: int, body: ReasonBody, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.deny, user, sr_id, body.reason)
    return err or _json({"ok": True})


class CloseBody(BaseModel):
    outcome: str
    note: str = ""


@router.post("/api/series-requests/{sr_id}/close")
def close(sr_id: int, body: CloseBody, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.close, user, sr_id, body.outcome, body.note)
    return err or _json({"ok": True})


@router.post("/api/series-requests/{sr_id}/reopen")
def reopen(sr_id: int, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.reopen, user, sr_id)
    return err or _json({"ok": True})


@router.delete("/api/series-requests/{sr_id}")
def delete(sr_id: int, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.delete, user, sr_id)
    return err or _json({"ok": True})


@router.post("/api/series-requests/versions/{version_id}/approve")
def approve_version(version_id: int, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.approve_versions, user, [version_id])
    return err or _json({"approved": res})


@router.post("/api/series-requests/versions/{version_id}/reject")
def reject_version(version_id: int, body: ReasonBody, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.reject_version, user, version_id, body.reason)
    return err or _json({"ok": True})


# --------------------------------------------------------------------------- series
@router.get("/api/series/{series_id}/series-request")
def series_link(series_id: int, user: Dict[str, Any] = Depends(current_user)):
    if not sr.tables_ready():
        return _json({"ready": False, "current": None, "options": [], "can_edit": False, "request_id": None})
    return _json({"ready": True, "current": sr.for_series(series_id), "options": sr.options_for_series(series_id),
                  "request_id": sr.bracket_of_series(series_id), "can_edit": ta.can_edit_trials(user)})


class LinkBody(BaseModel):
    sr_id: Optional[int] = None


@router.put("/api/series/{series_id}/series-request")
def set_series_link(series_id: int, body: LinkBody, user: Dict[str, Any] = Depends(current_user)):
    res, err = _run(sr.link_series, user, series_id, body.sr_id)
    return err or _json({"current": res})
