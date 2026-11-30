"""Series Requests below an Experiment Request (app/series_requests_api.py on db/series_requests.py, 2026-11-30).
Writes a test request (bracket) and removes it again; the link test changes the link of one real series and restores
it. Notifications are replaced (nobody gets a bell)."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import auth
from app.main import app

from db import experiment_requests as er
from db import series_requests as sr
from db.connection import execute, fetch_all

pytestmark = pytest.mark.skipif(not sr.tables_ready(), reason="series request tables missing (migration)")


def _superuser():
    rows = fetch_all("SELECT u.ID, u.Username FROM tblUser u JOIN tblAccessRight ar ON u.AccessRights = ar.ID "
                     "WHERE ar.AccessLevel >= 4 AND COALESCE(u.Active, 1) <> 0 ORDER BY u.ID")
    if not rows:
        pytest.skip("no superuser on dev_local")
    return int(rows[0]["ID"]), rows[0]["Username"]


class _Env(tuple):
    lab: list


@pytest.fixture()
def env(monkeypatch):
    monkeypatch.setattr(sr, "_notify", lambda *a, **k: None)
    lab = []
    monkeypatch.setattr(sr, "_notify_lab", lambda user, ids, msg: lab.append((list(ids), msg)) or 0)
    uid, uname = _superuser()
    c = TestClient(app)
    c.cookies.set(auth.COOKIE_NAME, auth.make_cookie(uname))
    e = _Env((c, uid))
    e.lab = lab
    return e


@pytest.fixture()
def bracket(env):
    c, uid = env
    su = {"id": uid, "access_level": 5}
    values = {f["name"]: None for f in er.form_schema()}
    for name in ("Titel", "FVersuchsgrund", "Versuchsgrund", "Aufgabe", "Beurteilungsparameter", "Versuchsbedingungen"):
        if name in values:
            values[name] = "qqzz series request test"
    res = er.save_request(su, None, values)
    assert res.kind == "inserted", res.message
    rid = int(res.request_id)
    yield rid
    sr.delete_all_for_request(rid)
    execute("DELETE FROM tblExperimentRequests WHERE ID = ? OR ChangeOfRequestID = ? OR PriorVersionOfID = ?",
            [rid, rid, rid])


def test_bracket_flow(env, bracket):
    c, uid = env
    rid = bracket
    requester = {"id": uid, "access_level": 1}         # creator of the bracket, not a superuser
    d = c.get(f"/api/requests/{rid}/series-requests").json()
    assert d["ready"] and d["items"] == [] and d["can_edit"] and d["is_superuser"]
    assert any(f["name"] == "Aufgabe" for f in d["fields"]) and not any(f["name"] == "Projekt" for f in d["fields"])

    # three rows at once, B with its own task; bad field / missing title are refused before anything is written
    assert c.post(f"/api/requests/{rid}/series-requests",
                  json={"items": [{"title": "Garn A"}, {"title": ""}]}).json()["code"] == "no_title"
    assert c.post(f"/api/requests/{rid}/series-requests",
                  json={"items": [{"title": "x", "overrides": {"Nope": "1"}}]}).json()["code"] == "bad_field"
    assert c.post(f"/api/requests/{rid}/series-requests", json={"items": [{"title": "x", "yarn_id": 99999999}]}).json()["code"] == "bad_yarn"
    assert c.get(f"/api/requests/{rid}/series-requests").json()["items"] == []
    ids = c.post(f"/api/requests/{rid}/series-requests", json={"items": [
        {"title": "Garn A"}, {"title": "Garn B", "overrides": {"Aufgabe": "own task"}}, {"title": "Garn C"}]}).json()["ids"]
    a, b, cc = ids
    items = {i["id"]: i for i in c.get(f"/api/requests/{rid}/series-requests").json()["items"]}
    assert [items[i]["code"] for i in ids] == ["A", "B", "C"] and items[b]["overrides"] == {"Aufgabe": "own task"}
    assert all(items[i]["phase"] == "open" for i in ids)

    # approve only A and B -> the old status of the bracket goes to Approved (3)
    assert c.post(f"/api/requests/{rid}/series-requests/approve", json={"ids": [a, b]}).json()["approved"] == ["A", "B"]
    items = {i["id"]: i for i in c.get(f"/api/requests/{rid}/series-requests").json()["items"]}
    assert items[a]["version"] == "A v1" and items[a]["phase"] == "approved" and items[cc]["phase"] == "open"
    assert int(fetch_all("SELECT RequestStatus FROM tblExperimentRequests WHERE ID = ?", [rid])[0]["RequestStatus"]) == 3

    # the requester's change of an approved one is a proposal; refine needs a reason
    assert sr.update(requester, a, {"title": "Garn A", "notes": "typo fixed"})["kind"] == "proposal"
    with pytest.raises(sr.SeriesRequestError) as e:
        sr.refine_many(requester, [a, b], {"notes": "jet SK-P1"}, kind="refine", reason="")
    assert e.value.code == "no_reason"
    res = sr.refine_many(requester, [a, b], {"notes": "jet SK-P1"}, kind="refine", reason="result 1 not reached")
    assert res["kind"] == "proposal" and len(res["version_ids"]) == 2      # replaces A's correction
    items = {i["id"]: i for i in c.get(f"/api/requests/{rid}/series-requests").json()["items"]}
    assert items[a]["pending"]["label"] == "A v2" and items[a]["notes"] == ""          # still the approved values
    for v in res["version_ids"]:
        assert c.post(f"/api/series-requests/versions/{v}/approve").status_code == 200
    items = {i["id"]: i for i in c.get(f"/api/requests/{rid}/series-requests").json()["items"]}
    assert items[a]["version"] == "A v2" and items[b]["version"] == "B v2" and items[b]["notes"] == "jet SK-P1"
    assert items[b]["overrides"] == {"Aufgabe": "own task"} and items[a]["pending"] is None
    # a superuser's own correction is approved at once
    r = c.put(f"/api/series-requests/{a}", json={"values": {"title": "Garn A", "notes": "jet SK-P1 ok"}, "kind": "correction"})
    assert r.json()["kind"] == "approved"
    assert [v["label"] for v in c.get(f"/api/series-requests/{a}/versions").json()["versions"]] == ["A v2.1", "A v2", "A v1"]

    # deny C (reason), editing brings it back to open, then it can be deleted
    assert c.post(f"/api/series-requests/{cc}/deny", json={"reason": ""}).json()["code"] == "no_reason"
    assert c.post(f"/api/series-requests/{cc}/deny", json={"reason": "not now"}).status_code == 200
    assert c.put(f"/api/series-requests/{cc}", json={"values": {"title": "Garn C2"}}).json()["kind"] == "updated"
    assert c.delete(f"/api/series-requests/{cc}").status_code == 200
    assert c.delete(f"/api/series-requests/{a}").json()["code"] == "in_use"            # approved: close instead

    # close by the requester; the bracket is done when all are closed
    sr.close(requester, a, "achieved")
    d = c.get(f"/api/requests/{rid}/series-requests").json()
    assert d["summary"]["closed"] == 1 and not d["summary"]["done"]
    assert c.post(f"/api/series-requests/{b}/close", json={"outcome": "not_achieved"}).status_code == 200
    d = c.get(f"/api/requests/{rid}/series-requests").json()
    assert d["summary"]["done"] and d["summary"]["achieved"] == 1
    row = [r for r in c.get("/api/requests").json()["rows"] if r["id"] == rid][0]       # My Requests
    assert row["sr"]["closed"] == 2 and row["sr"]["done"] == 1 and row["sr"]["open"] == 0
    assert any(b in ids for b2 in env.lab for b in b2[0])                                 # the lab heard of v2 / closing
    assert c.post(f"/api/series-requests/{b}/reopen").status_code == 200
    with pytest.raises(sr.SeriesRequestError):
        sr.update({"id": -1, "access_level": 1}, b, {"title": "x"})   # neither requester nor superuser


def test_link_series(env, monkeypatch):
    c, uid = env
    su = {"id": uid, "access_level": 5}
    rows = fetch_all("SELECT ts.ID, e.ExperimentRequestID AS R FROM tblTrialSeries ts JOIN tblExperimente e "
                     "ON e.ID = ts.ExperimentID JOIN tblExperimentRequests r ON r.ID = e.ExperimentRequestID "
                     "ORDER BY ts.ID DESC LIMIT 1")
    if not rows:
        pytest.skip("no series with a request on dev_local")
    sid, rid = int(rows[0]["ID"]), int(rows[0]["R"])
    old = fetch_all(f"SELECT * FROM {sr.T_LINK} WHERE TrialSeriesID = ?", [sid])
    new_id = sr.create_many(su, rid, [{"title": "qqzz link test"}])[0]
    try:
        d = c.get(f"/api/series/{sid}/series-request").json()
        assert d["ready"] and d["request_id"] == rid and new_id not in {o["id"] for o in d["options"]}
        assert c.put(f"/api/series/{sid}/series-request", json={"sr_id": new_id}).json()["code"] == "not_approved"
        sr.approve(su, rid, [new_id])
        code = [i for i in sr.list_for_request(rid) if i["id"] == new_id][0]["code"]
        r = c.put(f"/api/series/{sid}/series-request", json={"sr_id": new_id}).json()
        assert r["current"]["stamp"] == f"{code} v1" and not r["current"]["outdated"]
        assert sr.stamps_for_series([sid]) == {sid: f"{code} v1"} and sr.stamp_map()[sid] == f"{code} v1"
        assert any(x.get("series_id") == sid and x.get("sr_stamp") == f"{code} v1"
                   for x in c.get("/api/experiments").json()["rows"])
        sr.update(su, new_id, {"title": "qqzz link test", "notes": "v2"}, kind="refine", reason="test")
        assert c.get(f"/api/series/{sid}/series-request").json()["current"]["outdated"]
        assert c.get(f"/api/series-requests/options?request_id={rid}").json()["options"]
        # other bracket -> refused; unlink works
        other = fetch_all(f"SELECT ID FROM {sr.T_SR} WHERE ExperimentRequestID <> ? AND Status = 'approved' LIMIT 1", [rid])
        if other:
            assert c.put(f"/api/series/{sid}/series-request", json={"sr_id": int(other[0]["ID"])}).json()["code"] == "other_request"
        assert c.put(f"/api/series/{sid}/series-request", json={"sr_id": None}).json()["current"] is None
    finally:
        execute(f"DELETE FROM {sr.T_LINK} WHERE TrialSeriesID = ?", [sid])
        for o in old:
            execute(f"INSERT INTO {sr.T_LINK} (TrialSeriesID, SeriesRequestID, VersionID, LinkedBy, LinkedAt) VALUES (?,?,?,?,?)",
                    [o["TrialSeriesID"], o["SeriesRequestID"], o["VersionID"], o["LinkedBy"], o["LinkedAt"]])
        execute(f"DELETE FROM {sr.T_VER} WHERE SeriesRequestID = ?", [new_id])
        execute(f"DELETE FROM {sr.T_SR} WHERE ID = ?", [new_id])
