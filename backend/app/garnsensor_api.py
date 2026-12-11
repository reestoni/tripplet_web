"""garnsensor_api.py - Garnsensor P1 (own optical yarn sensor, Teensy 4.1) from Show Experiment (Auftrag 2026-12-03).

Logic: ui/yarnscope/garnsensor/ in the desktop repo (Qt-free). Like the NI box (sensor_api.py) the SERVER talks to the
device over USB - so this works only while the web server runs on the laptop the sensor hangs on. One device / one
session per server process (session.session()).

Flow on the page (like Sensoft / the NI measurement): connect -> tara (no yarn, lid closed; also the button on the
device) -> start (yarn running) -> live view (polling /status) -> automatic stop at 101.5 m (or Stop) -> the file is
evaluated (0.2 mm, 100 m), analysed like every YarnScope file and saved (tbllabordtyomat + tblGarnsensorMeasurement).

The browser sends only choices: series + trial id (checked against the series, no reference samples), port out of the
ports found, replace yes/no. File: <DTY folder>/<series>_<trial no>_<YYYYmmdd_HHMMSS>.h5 (the YarnScope tab and the
automatic analysis find it like a TDMS). An existing file of the trial -> 409 exists, again with replace = the old one
goes to _replaced (never deleted).

Simulated device (no hardware): only in dev_local (TRIPPLET_MODE) - its files go to a LOCAL folder (sim_folder(),
%LOCALAPPDATA%\\TrippleT\\garnsensor_sim), never onto the share (dev_local's DTY folder is the real H: folder), so
neither the tabs nor the automatic analysis ever see a fake signal.

Sensor head (Nutzerwunsch 2026-12-09, heads.py in the desktop repo): the page says which head is mounted ("inline" =
both channels the same view, "cross90" = two views 90 degrees apart, like Sensoptic x/y). The head decides how the two
channels are combined and how the speed is found; each head has its own calibration (spacing, wire) per device. Chosen
with POST /head (or sent with /connect), written into every file (attribute "head").

Rights: write access (level 2) to connect / tara / measure / choose the head; stop = whoever started it or a superuser; calibration saved
by superusers only (it changes every later measurement of the device).
"""
from __future__ import annotations

import datetime as _dt
import os
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import core  # noqa: F401
from .deps import current_user, require_feature
from .user_context import reset, set_user

from db import garnsensor as gdb  # noqa: E402
from db import trial_actions as ta  # noqa: E402
from ui.yarnscope import sensor_measure as sm  # noqa: E402
from ui.yarnscope.garnsensor import calibration as cal_mod  # noqa: E402
from ui.yarnscope.garnsensor import device as dev_mod  # noqa: E402
from ui.yarnscope.garnsensor import heads as heads_mod  # noqa: E402
from ui.yarnscope.garnsensor import live_speed  # noqa: E402
from ui.yarnscope.garnsensor import session as sess_mod  # noqa: E402

router = APIRouter(prefix="/api/garnsensor")
_inspector = require_feature("tdms_inspector")

SIM_ENV = "TRIPPLET_GARNSENSOR_SIM_DIR"
STOP_RANGE = (1.0, 5000.0)
FIXED_SPEED_RANGE = (1.0, 1500.0)   # m/min, speed set by hand (free measurement)
SPACING_RANGE = (5.0, 40.0)         # mm between the two channels (cross90 head: ~20 mm)


def _err(status: int, code: str, detail: str, **vars: Any) -> JSONResponse:
    return JSONResponse(status_code=status, content={"code": code, "detail": detail, "vars": vars})


def _derr(e: dev_mod.DeviceError) -> JSONResponse:
    status = {"busy": 409, "no_device": 404, "no_pyserial": 503, "open_failed": 409, "not_connected": 409,
              "no_tara": 409, "lost": 502, "no_answer": 504}.get(e.code, 400)
    return _err(status, e.code, e.detail, **e.vars)


def _is_super(user: Dict[str, Any]) -> bool:
    return int(user.get("access_level") or 0) >= 4


def simulation_allowed() -> bool:
    return os.environ.get("TRIPPLET_MODE") == "dev_local"


def _ports():
    try:
        return dev_mod.find_ports(), None
    except dev_mod.DeviceError as e:
        return [], {"code": e.code, "detail": e.detail}


@router.get("/status")
def status(series_id: Optional[int] = None, user: Dict[str, Any] = Depends(current_user)):
    """Ports, session (state, tara, live values, last result), trials of the series (with existing DTY files)."""
    s = sess_mod.session()
    v = s.view()
    out: Dict[str, Any] = {"can_write": ta.can_edit_trials(user), "is_superuser": _is_super(user),
                           "simulation": simulation_allowed(), "tables": gdb.tables_ready(), **v,
                           "stop_m": live_speed.STOP_M, "fixed_speed_range": list(FIXED_SPEED_RANGE), "wire_placeholder_mm": cal_mod.WIRE_PLACEHOLDER_MM,
                           "wire_is_placeholder": cal_mod.WIRE_IS_PLACEHOLDER}
    run = s.run or {}
    ctx = run.get("context") or {}
    out["mine"] = bool(ctx.get("user_id") == user.get("id") or _is_super(user)) if run else True
    if v["state"] in ("disconnected",):
        out["ports"], out["port_error"] = _ports()
    if series_id is not None:
        out["trials"] = sm.trials_for(int(series_id))
    return out


class ConnectBody(BaseModel):
    port: Optional[str] = None
    simulate: bool = False
    sim_speed: float = 600.0
    sim_yarn: bool = True
    head: Optional[str] = None          # sensor head mounted (heads.py); None = keep the current one


def _head_calibration(s, key: str) -> cal_mod.Calibration:
    """Calibration of the connected real device for this head; simulated / not connected = the head's defaults."""
    h = heads_mod.get(key)
    if s.dev is None or s.simulated:
        return cal_mod.Calibration(spacing_mm=h.spacing_mm, head=h.key)
    return gdb.device_calibration((s.dev.ident or {}).get("serial"), h.key)


@router.post("/connect")
def connect(body: ConnectBody, user: Dict[str, Any] = Depends(current_user)):
    if not ta.can_edit_trials(user):
        return _err(403, "read_only", "Write access required.")
    s = sess_mod.session()
    try:
        if body.simulate:
            if not simulation_allowed():
                return _err(403, "sim_not_allowed", "The simulated device exists only in dev_local.")
            from ui.yarnscope.garnsensor.mock_device import MockSerial
            speed = max(30.0, min(float(body.sim_speed or 600.0), 1200.0))
            ident = s.connect(serial_obj=MockSerial(speed_m_min=speed, ramp_s=1.0, wobble_pct=1.0,
                                                    yarn_in=bool(body.sim_yarn)), simulated=True)
        else:
            ports, _e = _ports()
            if body.port and body.port not in [p["port"] for p in ports]:
                return _err(404, "no_device", "Port not found.", port=body.port)
            ident = s.connect(port=body.port or None)
            try:
                gdb.ensure_device(ident.get("serial", ""))
            except Exception:  # noqa: BLE001 - the device row is a convenience
                pass
        key = body.head if heads_mod.is_offered(body.head) else s.head.key
        s.set_head(key, _head_calibration(s, key))
        return s.view()
    except dev_mod.DeviceError as e:
        return _derr(e)


class HeadBody(BaseModel):
    head: str


@router.post("/head")
def choose_head(body: HeadBody, user: Dict[str, Any] = Depends(current_user)):
    """Which sensor head is mounted - applies from the next measurement on (tara + wire again after a change)."""
    if not ta.can_edit_trials(user):
        return _err(403, "read_only", "Write access required.")
    if not heads_mod.is_offered(body.head):          # hidden heads (heads.HIDDEN) are not offered either
        return _err(400, "bad_head", "Unknown sensor head.", head=str(body.head))
    s = sess_mod.session()
    try:
        s.set_head(body.head, _head_calibration(s, body.head))
    except dev_mod.DeviceError as e:
        return _derr(e)
    return s.view()


@router.post("/disconnect")
def disconnect(user: Dict[str, Any] = Depends(current_user)):
    if not ta.can_edit_trials(user):
        return _err(403, "read_only", "Write access required.")
    try:
        sess_mod.session().disconnect()
        return {"ok": True}
    except dev_mod.DeviceError as e:
        return _derr(e)


@router.post("/tara")
def tara(user: Dict[str, Any] = Depends(current_user)):
    """Dark + empty value per channel - no yarn in the slit, lid closed. ~1 s."""
    if not ta.can_edit_trials(user):
        return _err(403, "read_only", "Write access required.")
    s = sess_mod.session()
    try:
        s.do_tara()
        return s.view()
    except dev_mod.DeviceError as e:
        return _derr(e)


class StartBody(BaseModel):
    series_id: int
    trial_id: int
    replace: bool = False
    stop_m: Optional[float] = None


def sim_folder() -> Path:
    """Files of the simulated device: local, never on the file share."""
    if os.environ.get(SIM_ENV):
        return Path(os.environ[SIM_ENV])
    import tempfile
    return Path(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()) / "TrippleT" / "garnsensor_sim"


def _folder(simulated: bool) -> Path:
    return sim_folder() if simulated else sm.tdms_folder("dty")


def _not_ready(s) -> Optional[JSONResponse]:
    """None when a run may start: connected and tara done (a finished run keeps its tara)."""
    if s.state in ("ready",) or (s.state == "done" and s.tara):
        return None
    if s.state in ("measuring", "stopping", "evaluating", "calibrating"):
        return _err(409, "busy", "A measurement is running.")
    if s.state == "disconnected":
        return _err(409, "not_connected", "Not connected.")
    return _err(409, "no_tara", "Tara first (no yarn, lid closed).")


@router.post("/start")
def start(body: StartBody, user: Dict[str, Any] = Depends(current_user)):
    if not ta.can_edit_trials(user):
        return _err(403, "read_only", "Write access required.")
    s = sess_mod.session()
    trial = next((t for t in sm.trials_for(body.series_id) if t["trial_id"] == body.trial_id), None)
    if not trial:
        return _err(404, "not_found", "Trial not in this series.")
    stop_m = live_speed.STOP_M if body.stop_m is None else float(body.stop_m)
    if not (STOP_RANGE[0] <= stop_m <= STOP_RANGE[1]):
        return _err(400, "bad_length", "Length out of range.", lo=STOP_RANGE[0], hi=STOP_RANGE[1])
    bad = _not_ready(s)
    if bad is not None:
        return bad
    folder = _folder(s.simulated)
    replaced = None
    if not s.simulated:
        old = sm.existing_file(body.series_id, trial["vno"], "dty")
        if old is not None and not body.replace:
            return _err(409, "exists", f"{old.name} exists", file=old.name)
    try:
        folder.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        return _err(503, "folder_missing", str(e), folder=str(folder))
    if not s.simulated and body.replace:
        old = sm.existing_file(body.series_id, trial["vno"], "dty")
        if old is not None:
            replaced = sm.move_replaced(old).name
    name = f"{int(body.series_id)}_{int(trial['vno'])}_{_dt.datetime.now():%Y%m%d_%H%M%S}.h5"
    path = folder / name
    who = {"id": user.get("id"), "username": user.get("username")}
    context = {"series_id": body.series_id, "trial_id": body.trial_id, "vno": trial["vno"], "user_id": user.get("id"),
               "username": user.get("username"), "replaced": replaced, "simulated": s.simulated}
    attrs = {"trial_series_id": body.series_id, "trial_id": body.trial_id, "trial_no": trial["vno"],
             "operator": user.get("username"), "yarn": _yarn_name(body.series_id)}

    def finished(result: Dict[str, Any]) -> Dict[str, Any]:
        return _evaluate_and_save(result, attrs, body.series_id, body.trial_id, who, dict(user))
    try:
        s.start(path, attrs, context, stop_m=stop_m, on_finished=finished)
    except dev_mod.DeviceError as e:
        return _derr(e)
    return s.view()


def _yarn_name(series_id: int) -> Optional[str]:
    """Yarn(s) of the series (per ply) for the file attribute "yarn"."""
    try:
        from db.connection import fetch_all
        ids = [int(r["YarnID"]) for r in ta.series_ply_yarns(int(series_id)) if r.get("YarnID")]
        if not ids:
            return None
        rows = fetch_all(f"SELECT Name FROM tblYarn WHERE ID IN ({','.join('?' * len(ids))})", ids)
        return " / ".join(str(r["Name"]) for r in rows if r.get("Name")) or None
    except Exception:  # noqa: BLE001 - only an attribute in the file
        return None


def _evaluate_and_save(result: Dict[str, Any], attrs: Dict[str, Any], series_id: int, trial_id: int,
                       who: Dict[str, Any], user: Dict[str, Any]) -> Dict[str, Any]:
    """Run thread, after the file is closed: evaluation (0.2 mm / 100 m) -> YarnScope analysis -> database.
    An invalid run (cable pulled, overrun, no speed) is kept as a file but not analysed."""
    from ui.yarnscope import dty_service
    from ui.yarnscope.garnsensor import evaluation
    token = set_user(user)
    out: Dict[str, Any] = {}
    try:
        path = result["path"]
        ok_run = result.get("stop_reason") in ("length", "manual", "time") and \
            "no_speed" not in (result.get("checks") or {}).get("flags", [])
        ev = None
        if ok_run:
            ev = evaluation.evaluate(path)
            out["evaluation"] = ev
        analysis: Dict[str, Any] = {"saved": False}
        if ev and ev.get("ok"):
            try:
                _res, vals = dty_service.analyse_trial(Path(path), int(trial_id))
                analysis.update(fpm=vals.get("FPm"), cv=vals.get("CV_FP"), rapport_cv=vals.get("RapportCV"),
                                stab_compare=vals.get("_stab_compare"))
                analysis["saved"] = bool(dty_service.save_analysis(int(trial_id), vals, who))
            except Exception as e:  # noqa: BLE001 - shown on the page
                analysis["error"] = str(e)[:300]
        out["analysis"] = analysis
        file_attrs = {**attrs}
        try:
            import h5py
            with h5py.File(path, "r") as f:
                file_attrs.update({k: (v.item() if hasattr(v, "item") else v) for k, v in f.attrs.items()})
        except Exception:  # noqa: BLE001
            pass
        summary = dict(ev or {})
        summary.update({k: analysis.get(k) for k in ("fpm", "cv", "rapport_cv", "stab_compare")})
        try:
            out["measurement_id"] = gdb.save_measurement(trial_id=trial_id, series_id=series_id, result=result,
                                                         attrs=file_attrs, evaluation=summary if ev else None,
                                                         user_id=who.get("id"))
        except Exception as e:  # noqa: BLE001
            out["db_error"] = str(e)[:300]
    finally:
        reset(token)
    return out


# ------------------------------------------------------------------ free measurement (TDMS Inspector, Nutzerwunsch 2026-12-08)
class FreeBody(BaseModel):
    name: str
    stop_m: Optional[float] = None
    speed: Optional[float] = None       # m/min set by hand; None = measured from the two channels


def _free_path(folder: Path, label: str, when: _dt.datetime) -> Path:
    """<name>_<YYYYmmdd_HHMMSS>.h5 - never overwrite (same second -> _2, _3 ...)."""
    base = f"{label}_{when:%Y%m%d_%H%M%S}"
    path, n = folder / f"{base}.h5", 2
    while path.exists():
        path, n = folder / f"{base}_{n}.h5", n + 1
    return path


@router.post("/start-free")
def start_free(body: FreeBody, user: Dict[str, Any] = Depends(_inspector)):
    """P1 measurement with an own name (speed measured, or set by hand: body.speed), no trial, nothing in the database
    (like the free NI measurement of the inspector): <DTY folder>/_manual/<name>_<YYYYmmdd_HHMMSS>.h5 (simulated device:
    sim_folder()/_manual). Neither the YarnScope tabs nor the automatic analysis read _manual. After the stop the file is
    evaluated (0.2 mm / 100 m, /length in the file) and registered with the inspector -> result.series_id."""
    if not ta.can_edit_trials(user):
        return _err(403, "read_only", "Write access required.")
    bad = check_free(body.name, body.stop_m, body.speed)
    if bad is not None:
        return bad
    try:
        return start_free_run(user, sm.check_name(body.name), body.stop_m, body.speed)
    except dev_mod.DeviceError as e:
        return _derr(e)


def check_free(name: Any, stop_m: Optional[float], speed: Optional[float]) -> Optional[JSONResponse]:
    """None when a free run may start now (name, length, speed, device connected with tara)."""
    try:
        sm.check_name(name)
    except sm.MeasureError as e:
        return _err(400, "bad_name", str(e), name=str(name or ""))
    stop = live_speed.STOP_M if stop_m is None else float(stop_m)
    if not (STOP_RANGE[0] <= stop <= STOP_RANGE[1]):
        return _err(400, "bad_length", "Length out of range.", lo=STOP_RANGE[0], hi=STOP_RANGE[1])
    if speed is not None and not (FIXED_SPEED_RANGE[0] <= float(speed) <= FIXED_SPEED_RANGE[1]):
        return _err(400, "bad_speed", "Speed out of range.", lo=FIXED_SPEED_RANGE[0], hi=FIXED_SPEED_RANGE[1])
    return _not_ready(sess_mod.session())


def start_free_run(user: Dict[str, Any], label: str, stop_m: Optional[float], speed: Optional[float],
                   next_name: Optional[str] = None, extra: Optional[Dict[str, Any]] = None) -> Any:
    """Starts the free run (checked with check_free before). Raises DeviceError; returns the session view."""
    s = sess_mod.session()
    stop = live_speed.STOP_M if stop_m is None else float(stop_m)
    folder = _folder(s.simulated) / sm.MANUAL_DIR
    try:
        folder.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        return _err(503, "folder_missing", str(e), folder=str(folder))
    path = _free_path(folder, label, _dt.datetime.now())
    username = str(user.get("username") or "")
    context = {"free": True, "name": label, "next_name": next_name or sm.next_name(label), "user_id": user.get("id"),
               "username": username, "simulated": s.simulated, **(extra or {})}
    attrs = {"label": label, "operator": username, "manual": 1, **{k: v for k, v in (extra or {}).items()
                                                                     if isinstance(v, (str, int, float))}}

    def finished(result: Dict[str, Any]) -> Dict[str, Any]:
        return _evaluate_free(result, username)
    s.start(path, attrs, context, stop_m=stop, on_finished=finished,
            fixed_speed=float(speed) if speed is not None else None)
    return s.view()


def _evaluate_free(result: Dict[str, Any], username: str) -> Dict[str, Any]:
    """Run thread: evaluation only (writes /length into the file), then open it in the inspector for this user.
    No YarnScope save, no database."""
    from ui.yarnscope.garnsensor import evaluation
    from . import tdms_inspector
    out: Dict[str, Any] = {}
    path = Path(result["path"])
    ok_run = result.get("stop_reason") in ("length", "manual", "time") and         "no_speed" not in (result.get("checks") or {}).get("flags", [])
    if ok_run:
        try:
            out["evaluation"] = evaluation.evaluate(str(path))
        except Exception as e:  # noqa: BLE001 - shown on the page
            out["evaluation_error"] = str(e)[:300]
    try:
        if path.exists():
            out["series_id"] = tdms_inspector.register(path, path.name, username)
            out["size"] = path.stat().st_size
    except OSError:
        pass
    return out


@router.post("/stop")
def stop(user: Dict[str, Any] = Depends(current_user)):
    s = sess_mod.session()
    ctx = (s.run or {}).get("context") or {}
    if ctx and ctx.get("user_id") != user.get("id") and not _is_super(user):
        return _err(403, "not_yours", "Only who started the measurement (or a superuser) can stop it.")
    s.stop("manual")
    return {"ok": True}


# ------------------------------------------------------------------------------------------ calibration (prepared)
class WireBody(BaseModel):
    wire_mm: float
    seconds: float = 1.0


@router.post("/calibration/wire")
def calibration_wire(body: WireBody, user: Dict[str, Any] = Depends(current_user)):
    """Wire of known diameter lying still in the slit (after a tara without it) -> transmission per channel and the
    calibration it gives. Nothing is saved here."""
    if not ta.can_edit_trials(user):
        return _err(403, "read_only", "Write access required.")
    if not (0.02 <= body.wire_mm <= 1.9):
        return _err(400, "bad_wire", "Wire diameter out of range.", lo=0.02, hi=1.9)
    s = sess_mod.session()
    if not s.tara:
        return _err(409, "no_tara", "Tara first (without the wire).")
    try:
        raw = s.capture(body.seconds)
        tau = cal_mod.static_transmission(raw["a"], raw["b"], s.tara)
    except dev_mod.DeviceError as e:
        return _derr(e)
    except ValueError as e:
        return _err(400, "bad_signal", str(e))
    try:
        res = cal_mod.wire_result(tau, float(body.wire_mm), s.calibration)
    except ValueError as e:     # e.g. the wire does not shade the field (transmission >= 1)
        return _err(400, "bad_signal", f"{e} (transmission A {tau['tau_a']:.4f} / B {tau['tau_b']:.4f})")
    res["tau"] = tau
    res["current"] = {"source": s.calibration.source, "spacing_mm": s.calibration.spacing_mm}
    return res


class CalibrationBody(BaseModel):
    calibration: Optional[Dict[str, Any]] = None     # from /calibration/wire
    spacing_mm: Optional[float] = None


@router.put("/calibration")
def calibration_save(body: CalibrationBody, user: Dict[str, Any] = Depends(current_user)):
    if not _is_super(user):
        return _err(403, "superuser", "Superusers only.")
    s = sess_mod.session()
    if s.dev is None or s.simulated:
        return _err(409, "not_connected", "Connect the real device first.")
    serial = (s.dev.ident or {}).get("serial", "")
    cal = s.calibration
    if body.calibration:
        import json
        cal = cal_mod.Calibration.from_json(json.dumps(body.calibration))
    cal.head = s.head.key                       # always the head that is mounted now
    if body.spacing_mm is not None:
        if not (SPACING_RANGE[0] <= float(body.spacing_mm) <= SPACING_RANGE[1]):
            return _err(400, "bad_spacing", "Spacing out of range.", lo=SPACING_RANGE[0], hi=SPACING_RANGE[1])
        cal.spacing_mm = float(body.spacing_mm)
    if not gdb.save_calibration(serial, cal, user.get("id")):
        return _err(503, "no_tables", "The Garnsensor tables are missing (migration).")
    s.calibration = cal
    return s.view()
