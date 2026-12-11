"""Knowledge Base in the web: catalog like the desktop tree, pages only for logged-in users, quiz = usage log."""
from __future__ import annotations

from fastapi.testclient import TestClient

from app import auth, kb
from app.main import app

from ui import onboarding_catalog as cat


def _client():
    # any active superuser (dev_local holds invented users since 2026-12-11, no fixed name)
    from db.connection import fetch_all
    rows = fetch_all("SELECT u.UserName FROM tbluser u JOIN tblaccessright a ON a.ID = u.AccessRights "
                     "WHERE u.Active = 1 AND a.AccessLevel >= 4 ORDER BY u.ID LIMIT 1")
    c = TestClient(app)
    c.cookies.set(auth.COOKIE_NAME, auth.make_cookie(rows[0]["UserName"]))
    return c


def test_catalog_has_every_module_once():
    r = _client().get("/api/kb/catalog?lang=de").json()
    keys = [r["start"]["key"]]
    for a in r["areas"]:
        for c in a["categories"]:
            keys += [m["key"] for m in c["modules"]]
            for g in c["groups"]:
                keys += [m["key"] for m in g["modules"]]
    assert sorted(keys) == sorted(m.key for m in cat.MODULES)


def test_module_scenes_and_assets_need_login():
    c = _client()
    m = c.get("/api/kb/module/dty_intermingling?lang=en").json()
    assert m["scenes"][-1] == "Quiz" and m["url"] == "/kb-assets/dty_intermingling.html"
    assert c.get(m["url"]).status_code == 200
    assert c.get("/kb-assets/dty_intermingling_texts.js").status_code == 200
    assert TestClient(app).get(m["url"]).status_code == 401
    assert c.get("/api/kb/module/nope").status_code == 404


def test_quiz_is_logged_and_validated(monkeypatch):
    logged = []
    monkeypatch.setattr(kb, "log_usage_event", lambda *a: logged.append(a))
    c = _client()
    assert c.post("/api/kb/quiz", json={"key": "dty_intermingling", "right": 9, "total": 5}).status_code == 400
    r = c.post("/api/kb/quiz", json={"key": "dty_intermingling", "right": 4, "total": 5, "lang": "de"}).json()
    assert r["passed"] is True
    assert logged == [("feature", "onboarding_quiz", "dty_intermingling 4/5 passed (de)")]


# ---- tutorials only for users who may use the feature (2026-12-01) ----
def _low_user(monkeypatch, level=0, user_rules=None, group_rules=None):
    """A logged-in user with the given access level and feature rules (no database needed)."""
    from app.deps import current_user
    monkeypatch.setattr(kb, "_rules", lambda u: {"user": user_rules or {}, "groups": group_rules or {}})
    user = {"id": 99999, "access_level": level, "username": "test_low"}
    app.dependency_overrides[current_user] = lambda: user
    return user


def test_allowed_keys_follow_feature_access(monkeypatch):
    monkeypatch.setattr(kb, "_rules", lambda u: {"user": {}, "groups": {}})
    low = kb.allowed_keys({"id": 1, "access_level": 0})
    assert "tt_superuser" not in low and "tt_backlog" not in low and "tt_faster_work" not in low
    assert "tt_quick_scan" not in low                       # requirement_hub from level 3
    assert {"tt_show_experiment", "tt_first_steps", "tt_requests", "dty_intermingling"} <= low
    assert "tt_smart_chart" in low                          # dashboards (level 0) is enough
    lab = kb.allowed_keys({"id": 1, "access_level": 2})
    assert {"tt_backlog", "tt_faster_work", "tt_measure_live"} <= lab and "tt_superuser" not in lab
    assert kb.allowed_keys({"id": 1, "access_level": 4}) == {m.key for m in cat.MODULES}
    # a person rule wins: backlog switched on for this person, image compare + canvas off
    monkeypatch.setattr(kb, "_rules", lambda u: {"user": {"backlog": True, "image_compare": False, "canvas": False}, "groups": {}})
    own = kb.allowed_keys({"id": 1, "access_level": 0})
    assert "tt_backlog" in own and "tt_image_canvas" not in own


def test_hidden_tutorials_are_gone_everywhere(monkeypatch):
    _low_user(monkeypatch, level=0)
    try:
        c = TestClient(app)
        r = c.get("/api/kb/catalog?lang=de").json()
        keys = {m["key"] for a in r["areas"] for cc in a["categories"] for m in cc["modules"]}
        assert "tt_superuser" not in keys and "tt_backlog" not in keys and "tt_first_steps" in keys
        assert c.get("/api/kb/module/tt_superuser").status_code == 404
        assert c.get("/api/kb/module/tt_first_steps").status_code == 200
        assert c.get("/kb-assets/tt_superuser.html").status_code == 404
        assert c.get("/kb-assets/tt_superuser_texts.js").status_code == 404
        assert c.get("/kb-assets/tutorial.js").status_code == 200      # shared files stay
        assert c.get("/kb-assets/tt_first_steps.html").status_code == 200
        assert c.get("/api/help/screen/backlog").json()["tutorial"] == ""
        assert c.get("/api/help/screen/experiment_request").json()["tutorial"] == "tt_requests"
    finally:
        app.dependency_overrides.clear()
