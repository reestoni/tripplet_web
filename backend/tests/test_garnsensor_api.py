"""Garnsensor P1 from Show Experiment (app/garnsensor_api.py) with the simulated device (mock_device.MockSerial):
rights, connect / tara / start order, the file goes into a tmp DTY folder (never H:), auto stop at the length, the run
is evaluated and analysed; database writes (tbllabordtyomat, tblGarnsensorMeasurement) are replaced - nothing is saved.
A "real" device = MockSerial behind a fake serial module (ports found by VID): existing file -> 409 exists, replace
moves it to _replaced."""
from __future__ import annotations

import time
import types

import pytest
from fastapi.testclient import TestClient

from app import auth, garnsensor_api
from app.main import app

from db.connection import fetch_all
from ui.yarnscope import dty_service
from ui.yarnscope.garnsensor import device as dev_mod
from ui.yarnscope.garnsensor import session as sess_mod
from ui.yarnscope.garnsensor.mock_device import MockSerial


def _client(min_level=2, max_level=9):
    rows = fetch_all("SELECT u.Username FROM tblUser u JOIN tblAccessRight ar ON u.AccessRights = ar.ID "
                     "WHERE ar.AccessLevel BETWEEN ? AND ? AND COALESCE(u.Active, 1) <> 0 ORDER BY ar.AccessLevel DESC, u.ID",
                     [min_level, max_level])
    if not rows:
        pytest.skip("no matching user on dev_local")
    c = TestClient(app)
    c.cookies.set(auth.COOKIE_NAME, auth.make_cookie(rows[0]["Username"]))
    return c


@pytest.fixture
def env(tmp_path, monkeypatch):
    (tmp_path / "dty").mkdir()
    monkeypatch.setenv(dty_service.ENV_TDMS_DIR, str(tmp_path / "dty"))
    monkeypatch.setenv(garnsensor_api.SIM_ENV, str(tmp_path / "sim"))
    saved = {"analysis": [], "measurement": []}
    monkeypatch.setattr(dty_service, "save_analysis", lambda tid, vals, user: saved["analysis"].append((tid, vals)) or True)
    monkeypatch.setattr(garnsensor_api.gdb, "save_measurement", lambda **kw: saved["measurement"].append(kw) or 4711)
    monkeypatch.setattr(garnsensor_api.gdb, "ensure_device", lambda *a, **k: None)
    sess_mod.reset_session()
    rows = fetch_all("SELECT s.ID FROM tblTrialSeries s WHERE (SELECT COUNT(*) FROM tblTrial t WHERE "
                     "t.TrialSeriesID = s.ID) BETWEEN 2 AND 6 ORDER BY s.ID DESC LIMIT 1")
    if not rows:
        pytest.skip("no small series")
    yield types.SimpleNamespace(sid=int(rows[0]["ID"]), dty=tmp_path / "dty", saved=saved)
    sess_mod.reset_session()


def _wait_done(c, sid, timeout=90):
    t0 = time.time()
    while time.time() - t0 < timeout:
        s = c.get(f"/api/garnsensor/status?series_id={sid}").json()
        if s["state"] not in ("measuring", "stopping", "evaluating"):
            return s
        time.sleep(0.2)
    raise AssertionError("measurement did not finish")


def test_rights_and_order(env):
    ro = _client(0, 1)
    assert ro.post("/api/garnsensor/connect", json={"simulate": True}).status_code == 403
    c = _client()
    s = c.get(f"/api/garnsensor/status?series_id={env.sid}").json()
    assert s["state"] == "disconnected" and s["simulation"] is True and "ports" in s and s["trials"]
    tid = s["trials"][0]["trial_id"]
    assert c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": tid}).json()["code"] == "not_connected"
    assert c.post("/api/garnsensor/tara").json()["code"] == "not_connected"
    v = c.post("/api/garnsensor/connect", json={"simulate": True, "sim_speed": 600}).json()
    assert v["state"] == "connected" and v["device"]["model"] == "P1" and v["simulated"] is True
    assert c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": tid}).json()["code"] == "no_tara"
    assert c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": -1}).status_code == 404
    v = c.post("/api/garnsensor/tara").json()
    assert v["state"] == "ready" and v["tara"]["leer_a"] > v["tara"]["dark_a"]
    assert c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": tid, "stop_m": 0}).json()["code"] == "bad_length"
    # simulation is refused outside dev_local
    garnsensor_api.sess_mod.session().disconnect()
    import os
    old = os.environ["TRIPPLET_MODE"]
    os.environ["TRIPPLET_MODE"] = "prod"
    try:
        assert c.post("/api/garnsensor/connect", json={"simulate": True}).json()["code"] == "sim_not_allowed"
    finally:
        os.environ["TRIPPLET_MODE"] = old


def test_simulated_run_auto_stop_evaluate(env):
    c = _client()
    tid = c.get(f"/api/garnsensor/status?series_id={env.sid}").json()["trials"][0]["trial_id"]
    c.post("/api/garnsensor/connect", json={"simulate": True, "sim_speed": 900})
    c.post("/api/garnsensor/tara")
    v = c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": tid, "stop_m": 6}).json()
    assert v["state"] == "measuring"
    time.sleep(1.5)
    live = c.get("/api/garnsensor/status").json()
    assert live["run"]["samples"] > 0 and len(live["signal"]["a"]) > 100 and "path" not in str(live)
    s = _wait_done(c, env.sid)
    r = s["result"]
    assert r["stop_reason"] == "length" and r["checks"]["lost"] == 0 and r["checks"]["crc_errors"] == 0
    assert 6.0 <= r["length_m_live"] < 9.0
    assert r["evaluation"]["ok"] and "short" in r["evaluation"]["flags"]          # < 100 m: evaluated, flagged
    assert 450 < r["mean_speed_m_min"] < 940                                    # incl. the 1 s start-up ramp
    files = list(garnsensor_api.sim_folder().glob(f"{env.sid}_*.h5"))
    assert len(files) == 1 and not list(env.dty.glob("*.h5"))                    # simulated: never next to real files
    assert env.saved["analysis"] and env.saved["analysis"][0][0] == tid
    vals = env.saved["analysis"][0][1]
    assert vals.get("FPm") and vals.get("Stab_03") is None                         # stability only for comparison
    assert env.saved["measurement"][0]["trial_id"] == tid and r["measurement_id"] == 4711
    assert s["state"] == "ready"


def test_real_port_exists_and_replace(env, monkeypatch):
    fake = types.SimpleNamespace(Serial=lambda port, **kw: MockSerial(speed_m_min=1100, ramp_s=0.0, realtime=True))
    monkeypatch.setattr(dev_mod, "_serial_module", lambda: fake)
    monkeypatch.setattr(dev_mod, "find_ports", lambda: [{"port": "COM9", "serial": "99999901", "description": "Teensy"}])
    monkeypatch.setattr(garnsensor_api.gdb, "device_calibration", lambda serial, head="inline": garnsensor_api.cal_mod.Calibration())
    c = _client()
    st = c.get(f"/api/garnsensor/status?series_id={env.sid}").json()
    assert st["ports"][0]["port"] == "COM9"
    trial = st["trials"][0]
    assert c.post("/api/garnsensor/connect", json={"port": "COM1"}).json()["code"] == "no_device"
    v = c.post("/api/garnsensor/connect", json={"port": "COM9"}).json()
    assert v["simulated"] is False and v["device"]["port"] == "COM9"
    c.post("/api/garnsensor/tara")
    old = env.dty / f"{env.sid}_{trial['vno']}_010125_1200.tdms"
    old.write_bytes(b"x")
    r = c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": trial["trial_id"], "stop_m": 3})
    assert r.status_code == 409 and r.json()["code"] == "exists"
    r = c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": trial["trial_id"], "stop_m": 3,
                                              "replace": True})
    assert r.status_code == 200
    s = _wait_done(c, env.sid)
    assert s["result"]["context"]["replaced"] == old.name and (env.dty / "_replaced" / old.name).exists()
    assert len(list(env.dty.glob(f"{env.sid}_{trial['vno']}_*.h5"))) == 1
    # the YarnScope tab finds the new file of the trial like a TDMS
    assert dty_service.find_tdms(env.sid, trial["vno"]).suffix == ".h5"


def test_stop_by_hand(env):
    c = _client()
    tid = c.get(f"/api/garnsensor/status?series_id={env.sid}").json()["trials"][0]["trial_id"]
    c.post("/api/garnsensor/connect", json={"simulate": True, "sim_speed": 300})
    c.post("/api/garnsensor/tara")
    c.post("/api/garnsensor/start", json={"series_id": env.sid, "trial_id": tid})
    time.sleep(2.5)
    assert c.post("/api/garnsensor/stop").json()["ok"]
    s = _wait_done(c, env.sid)
    assert s["result"]["stop_reason"] == "manual"


def test_free_measurement_to_manual_opens_in_inspector(env):
    """TDMS Inspector "📏 Messen…" with P1 (Nutzerwunsch 2026-12-08): own name, no trial, nothing in the database;
    the .h5 goes to <folder>/_manual, is evaluated and registered with the inspector; the name counts up."""
    from app import tdms_inspector
    ro = _client(0, 1)
    assert ro.post("/api/garnsensor/start-free", json={"name": "p1_1"}).status_code == 403
    c = _client()
    assert c.post("/api/garnsensor/start-free", json={"name": "p1_1"}).json()["code"] == "not_connected"
    c.post("/api/garnsensor/connect", json={"simulate": True, "sim_speed": 900})
    c.post("/api/garnsensor/tara")
    assert c.post("/api/garnsensor/start-free", json={"name": "../x"}).json()["code"] == "bad_name"
    assert c.post("/api/garnsensor/start-free", json={"name": "p1_1", "stop_m": 0}).json()["code"] == "bad_length"
    v = c.post("/api/garnsensor/start-free", json={"name": "p1_dty_09", "stop_m": 5}).json()
    assert v["state"] == "measuring" and v["run"]["context"]["free"] is True
    s = _wait_done(c, env.sid)
    r = s["result"]
    assert r["stop_reason"] == "length" and r["evaluation"]["ok"]
    assert r["context"]["name"] == "p1_dty_09" and r["context"]["next_name"] == "p1_dty_10"
    assert r["file"].startswith("p1_dty_09_") and r["file"].endswith(".h5") and "path" not in str(r)
    files = list((garnsensor_api.sim_folder() / "_manual").glob("p1_dty_09_*.h5"))
    assert len(files) == 1 and not list(garnsensor_api.sim_folder().glob("*.h5"))
    assert not env.saved["analysis"] and not env.saved["measurement"]            # nothing in the database
    sid = r["series_id"]
    assert sid < 0 and tdms_inspector._files[sid]["own"] is False
    y = c.get(f"/api/series/{sid}/yarnscope").json()                           # the inspector reads the .h5
    assert y.get("inspector") is True
    # same name in the same second: never overwritten
    when = garnsensor_api._dt.datetime(2026, 12, 8, 10, 0, 0)
    p1 = garnsensor_api._free_path(env.dty, "a", when)
    p1.write_bytes(b"x")
    assert garnsensor_api._free_path(env.dty, "a", when).name == "a_20261208_100000_2.h5"


def test_free_measurement_fixed_speed(env):
    """Speed set by hand (Nutzerwunsch 2026-12-09): length = speed x time, the measured speed is kept for comparison."""
    import h5py
    c = _client()
    c.post("/api/garnsensor/connect", json={"simulate": True, "sim_speed": 900})
    c.post("/api/garnsensor/tara")
    assert c.post("/api/garnsensor/start-free", json={"name": "fx_1", "speed": 0}).json()["code"] == "bad_speed"
    v = c.post("/api/garnsensor/start-free", json={"name": "fx_1", "speed": 300, "stop_m": 4}).json()
    assert v["state"] == "measuring" and v["run"]["fixed_m_min"] == 300
    r = _wait_done(c, env.sid)["result"]
    assert r["stop_reason"] == "length" and r["fixed_speed_m_min"] == 300 and r["mean_speed_m_min"] == 300
    assert 4.0 <= r["length_m_live"] < 4.5 and 0.6 < r["duration_s"] < 4.0          # 4 m at 300 m/min = 0.8 s
    assert r["measured_speed_m_min"] is None or 450 < r["measured_speed_m_min"] < 1000
    assert r["evaluation"]["ok"]
    f = next((garnsensor_api.sim_folder() / "_manual").glob("fx_1_*.h5"))
    with h5py.File(f, "r") as h:
        assert h.attrs["speed_mode"] == "fixed" and h["speed"].attrs["mode"] == "fixed"
        assert abs(float(h["speed/v_m_s"][0]) * 60 - 300) < 0.01 and "v_measured_m_s" in h["speed"]


def test_hidden_head_not_offered(env):
    """cross90 is hidden (Nutzerentscheid 2026-12-11): not listed, not choosable, connect keeps the current head."""
    c = _client()
    s = c.get("/api/garnsensor/status").json()
    assert [h["key"] for h in s["heads"]] == ["inline"]
    assert c.post("/api/garnsensor/head", json={"head": "cross90"}).json()["code"] == "bad_head"
    try:
        v = c.post("/api/garnsensor/connect", json={"simulate": True, "head": "cross90"}).json()
        assert v["head"] == "inline"
    finally:
        c.post("/api/garnsensor/disconnect")


def test_sensor_head_choice(env, monkeypatch):
    """Sensor head (Nutzerwunsch 2026-12-09): chosen on the page, sent with connect or POST /head, written into the file,
    the evaluation combines (A + B) / 2 for the cross90 head."""
    import h5py
    from ui.yarnscope.garnsensor import heads as heads_mod
    monkeypatch.setattr(heads_mod, "HIDDEN", frozenset())       # the code of the hidden head still works
    ro, c = _client(0, 1), _client()
    s = c.get("/api/garnsensor/status").json()
    assert s["head"] == "inline" and {h["key"] for h in s["heads"]} == {"inline", "cross90"}
    assert ro.post("/api/garnsensor/head", json={"head": "cross90"}).status_code == 403
    assert c.post("/api/garnsensor/head", json={"head": "nope"}).json()["code"] == "bad_head"
    v = c.post("/api/garnsensor/connect", json={"simulate": True, "sim_speed": 900, "head": "cross90"}).json()
    assert v["head"] == "cross90" and v["calibration"]["spacing_mm"] == 20.0 and v["calibration"]["head"] == "cross90"
    v = c.post("/api/garnsensor/head", json={"head": "inline"}).json()
    assert v["head"] == "inline" and v["calibration"]["spacing_mm"] == 10.0
    c.post("/api/garnsensor/head", json={"head": "cross90"})
    c.post("/api/garnsensor/tara")
    v = c.post("/api/garnsensor/start-free", json={"name": "hd_1", "speed": 600, "stop_m": 3}).json()
    assert v["state"] == "measuring"
    assert c.post("/api/garnsensor/head", json={"head": "inline"}).json()["code"] == "busy"
    r = _wait_done(c, env.sid)["result"]
    assert r["evaluation"]["ok"] and r["evaluation"]["head"] == "cross90"
    f = next((garnsensor_api.sim_folder() / "_manual").glob("hd_1_*.h5"))
    with h5py.File(f, "r") as h:
        assert h.attrs["head"] == "cross90" and h.attrs["channel_spacing_mm"] == 20.0
        assert h["length"].attrs["head"] == "cross90"
