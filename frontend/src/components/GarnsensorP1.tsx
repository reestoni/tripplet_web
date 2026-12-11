import { useEffect, useRef, useState } from "react";
import { request, ApiError } from "../api";
import { useI18n } from "../i18n";

/* Garnsensor P1 (own optical sensor, Teensy 4.1, 2 channels 10 mm apart at 200 kHz; Auftrag 2026-12-03).
   Part of the "📏 Messen" window in Show Experiment (switch at the top). The PC starts and stops: connect -> tara
   (no yarn, lid closed) -> trial -> start; the speed comes from the delay between the two channels (like YarnScope
   Live), the server stops by itself after 101.5 m, writes the HDF5 file, evaluates it (0.2 mm, 100 m) and saves the
   YarnScope analysis. Server: backend/app/garnsensor_api.py on ui/yarnscope/garnsensor/ (desktop repo). */

type ErrJson = { code: string; detail: string; vars?: Record<string, string | number> };
type Port = { port: string; serial: string; description: string };
type Tara = { dark_a: number; dark_b: number; leer_a: number; leer_b: number; span_a: number; span_b: number; at: string };
type Run = { length_m: number; stop_m: number; progress: number | null; speed_m_min: number | null; quality: number | null;
  valid_recent: number | null; started: boolean; elapsed_s: number; samples: number; context: { vno?: number };
  fixed_m_min?: number | null; measured_m_min?: number | null };
type Ev = { ok: boolean; length_m?: number; mean_um?: number | null; mean_a_um?: number | null; mean_b_um?: number | null;
  flags?: string[]; noise_um?: { a: number; b: number }; calibration?: string; calibration_placeholder?: boolean; error?: string };
type Res = { file: string; stop_reason: string; valid: boolean; length_m_live: number; mean_speed_m_min: number | null;
  fixed_speed_m_min?: number | null; measured_speed_m_min?: number | null; measured_ratio?: number | null;
  duration_s: number; checks?: { flags: string[] }; evaluation?: Ev; evaluation_error?: string; db_error?: string;
  analysis?: { saved: boolean; fpm?: number | null; cv?: number | null; error?: string; stab_compare?: Record<string, number | null> };
  context?: { vno?: number; replaced?: string | null; simulated?: boolean; free?: boolean; name?: string; next_name?: string };
  series_id?: number; size?: number };
type GTrial = { trial_id: number; vno: number; dty: string | null };
type Status = { state: string; error: string | null; simulated: boolean; can_write: boolean; is_superuser: boolean;
  simulation: boolean; tables: boolean; mine: boolean; stop_m: number; fixed_speed_range?: [number, number]; wire_placeholder_mm: number; wire_is_placeholder: boolean;
  device: { model: string; serial: string; fw: string } | null; tara: Tara | null; tara_age_s: number | null;
  warnings: string[]; result: Res | null; run?: Run; signal?: { a: number[]; b: number[]; dt_ms: number };
  speed?: [number, number | null, boolean][]; ports?: Port[]; port_error?: ErrJson | null; trials?: GTrial[];
  calibration: { spacing_mm: number; field_mm: number; source: string; placeholder: boolean; head?: string };
  head: string; heads: { key: string; spacing_mm: number; combine: string; same_view: boolean }[] };
type Wire = { factor_a: number; factor_b: number; ideal_mm: { a: number; b: number }; placeholder: boolean;
  tau: { tau_a: number; tau_b: number }; calibration: Record<string, unknown> };

const BUSY = ["measuring", "stopping", "evaluating", "calibrating"];
const vlabel = (vno: number) => `V${String(vno).padStart(3, "0")}`;
const fmt = (v: number | null | undefined, d = 1) => (v == null || Number.isNaN(v) ? "–" : v.toFixed(d));

/** Raw signal of both channels (volt), last ~2'000 points */
function SignalPlot({ a, b }: { a: number[]; b: number[] }) {
  const W = 600, H = 120;
  const all = [...a, ...b];
  if (!all.length) return null;
  let lo = Math.min(...all), hi = Math.max(...all);
  if (hi - lo < 0.01) { lo -= 0.05; hi += 0.05; }
  const line = (v: number[]) => v.map((y, i) => `${((i / Math.max(1, v.length - 1)) * W).toFixed(1)},${(H - ((y - lo) / (hi - lo)) * H).toFixed(1)}`).join(" ");
  return (
    <svg className="gs-plot" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="signal">
      <polyline points={line(a)} fill="none" stroke="#1D983A" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      <polyline points={line(b)} fill="none" stroke="#2b6cb0" strokeWidth="1" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export type P1FreeResult = Res;
const FREE_PREF = "tripplet.garnsensor.free";
const SPEED_PREF = "tripplet.garnsensor.freeSpeed";   // {manual, speed}
type SpeedPref = { manual?: boolean; speed?: string };
const loadSpeed = (): SpeedPref => { try { return JSON.parse(localStorage.getItem(SPEED_PREF) || "{}"); } catch { return {}; } };
/** sensor head mounted (Nutzerwunsch 2026-12-09, heads.py): kept in the browser, the server is told on load / connect */
const HEAD_PREF = "tripplet.garnsensor.head";
const loadHead = (): string | null => { try { return localStorage.getItem(HEAD_PREF); } catch { return null; } };

/** seriesId = a trial of the series is measured (Show Experiment); free = own name, file to _manual, no database
 *  (TDMS Inspector, Nutzerwunsch 2026-12-08: /api/garnsensor/start-free) - the inspector opens the file afterwards. */
export function GarnsensorPanel({ seriesId, onMeasured, free }: { seriesId?: number; onMeasured?: () => void;
  free?: { onOpened: (r: P1FreeResult) => void } }) {
  const { t } = useI18n();
  const [manual, setManual] = useState(() => !!loadSpeed().manual);
  const [manSpeed, setManSpeed] = useState(() => loadSpeed().speed ?? "600");
  const [name, setName] = useState(() => { try { return localStorage.getItem(FREE_PREF) || "p1_1"; } catch { return "p1_1"; } });
  const [st, setSt] = useState<Status | null>(null);
  const [port, setPort] = useState("");
  const [simYarn, setSimYarn] = useState(true);
  const [simSpeed, setSimSpeed] = useState("600");
  const [trialId, setTrialId] = useState<number | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [ask, setAsk] = useState<string | null>(null);
  const [wireMm, setWireMm] = useState("");
  const [wire, setWire] = useState<Wire | null>(null);
  const [headChanged, setHeadChanged] = useState(false);
  const [spacing, setSpacing] = useState("");
  const headSynced = useRef(false);
  const alive = useRef(true);
  const lastFile = useRef<string | null>(null);
  const wireSet = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const errMsg = (e: unknown): string => {
    const j: ErrJson | null = e instanceof ApiError ? { code: e.code ?? "", detail: e.message, vars: (e.data?.vars as ErrJson["vars"]) }
      : e && typeof e === "object" && "code" in e ? (e as ErrJson) : null;
    if (!j) return String(e);
    for (const k of [`gs.err.${j.code}`, `ms.err.${j.code}`]) {
      const v = t(k, { detail: j.detail, ...(j.vars ?? {}) });
      if (v !== k) return v;
    }
    return j.detail;
  };

  const load = async () => {
    try {
      const s = await request<Status>("GET", seriesId != null ? `/api/garnsensor/status?series_id=${seriesId}` : "/api/garnsensor/status");
      if (!alive.current) return;
      setSt(s);
      if (s.ports?.length) setPort((p) => (s.ports!.some((x) => x.port === p) ? p : s.ports![0].port));
      if (!wireSet.current && s.wire_placeholder_mm) { wireSet.current = true; setWireMm(String(s.wire_placeholder_mm)); }
      if (!headSynced.current) {                // the server forgets the head on a restart: tell it the one of this browser
        headSynced.current = true;
        const want = loadHead();
        if (want && want !== s.head && s.heads.length > 1 && s.can_write && !BUSY.includes(s.state) && s.heads?.some((h) => h.key === want)) {
          try { setSt(await request<Status>("POST", "/api/garnsensor/head", { head: want })); } catch { /* shown on the next action */ }
        }
      }
      setTrialId((cur) => {
        const list = s.trials ?? [];
        if (cur != null && list.some((x) => x.trial_id === cur)) return cur;
        return (list.find((x) => !x.dty) ?? list[0])?.trial_id ?? null;
      });
      // a finished run: reload the page data once, choose the next trial (like Sensoft counting up)
      const f = s.result?.file ?? null;
      if (f && f !== lastFile.current && !BUSY.includes(s.state)) {
        const first = lastFile.current === null;
        lastFile.current = f;
        if (!first && free && s.result?.context?.free && s.result.series_id != null) {
          const nx = s.result.context.next_name;
          if (nx) { setName(nx); try { localStorage.setItem(FREE_PREF, nx); } catch { /* storage blocked */ } }
          free.onOpened(s.result);
        } else if (!first && !free && s.result?.context?.vno != null) {
          onMeasured?.();
          const vno = s.result.context.vno;
          const next = (s.trials ?? []).find((x) => x.vno > vno);
          if (next) setTrialId(next.trial_id);
        }
      } else if (f === null && lastFile.current === null) lastFile.current = "";
    } catch (e) { if (alive.current) setErr(errMsg(e)); }
  };

  // poll: fast while measuring, slow otherwise (state can change from elsewhere - button on the device, other tab)
  const fast = !!st && BUSY.includes(st.state);
  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), fast ? 400 : 2000);
    return () => window.clearInterval(id);
  }, [seriesId, fast]); // eslint-disable-line react-hooks/exhaustive-deps

  const call = async (what: string, method: "POST" | "PUT", url: string, body?: unknown) => {
    setBusy(what); setErr(null);
    try {
      const r = await request<unknown>(method, url, body);
      await load();
      return r;
    } catch (e) {
      if (!alive.current) return null;
      if (e instanceof ApiError && e.code === "exists") setAsk(String((e.data?.vars as Record<string, string>)?.file ?? ""));
      else setErr(errMsg(e));
      return null;
    } finally { if (alive.current) setBusy(""); }
  };

  const connect = (simulate: boolean) => void call("connect", "POST", "/api/garnsensor/connect",
    { port: simulate ? null : port || null, simulate, sim_yarn: simYarn, sim_speed: Number(simSpeed.replace(",", ".")) || 600,
      head: loadHead() ?? st?.head ?? null });
  const chooseHead = async (key: string) => {
    try { localStorage.setItem(HEAD_PREF, key); } catch { /* storage blocked */ }
    const r = await call("head", "POST", "/api/garnsensor/head", { head: key });
    if (r && alive.current) { setHeadChanged(true); setWire(null); }
  };
  const start = (replace: boolean) => { setAsk(null); setWire(null);
    if (free) {
      const v = Number(manSpeed.replace(",", "."));
      const [lo, hi] = st?.fixed_speed_range ?? [1, 1500];
      if (manual && !(v >= lo && v <= hi)) { setErr(t("ms.err.bad_speed", { lo, hi })); return; }
      try { localStorage.setItem(SPEED_PREF, JSON.stringify({ manual, speed: manSpeed })); } catch { /* storage blocked */ }
      void call("start", "POST", "/api/garnsensor/start-free", { name: name.trim(), speed: manual ? v : null });
    }
    else void call("start", "POST", "/api/garnsensor/start", { series_id: seriesId, trial_id: trialId, replace }); };
  const measureWire = async () => {
    setWire(null);
    const r = await call("wire", "POST", "/api/garnsensor/calibration/wire", { wire_mm: Number(wireMm.replace(",", ".")) });
    if (r && alive.current) setWire(r as Wire);
  };

  if (!st) return <p className="muted">{err ?? t("se.loading")}</p>;
  const state = st.state;
  const connected = state !== "disconnected";
  const running = BUSY.includes(state);
  const trials = st.trials ?? [];
  const trial = trials.find((x) => x.trial_id === trialId);
  const canStart = st.can_write && connected && !!st.tara && !running && (free ? !!name.trim() : !!trial) && !busy;
  const run = st.run;
  const res = st.result;
  const ev = res?.evaluation;
  const resFlags = [...(res?.checks?.flags ?? []), ...(ev?.flags ?? [])];
  const stab = res?.analysis?.stab_compare;

  return (
    <div className="gs-panel">
      {!free && <p className="muted small">{t("gs.intro")}</p>}
      <div className="ms-form">
        {/* head choice only when the server offers more than one (heads.HIDDEN: cross90 hidden since 2026-12-11) */}
        {st.heads.length > 1 && <><label>{t("gs.head")}</label>
        <div>
          <select value={st.head} disabled={running || !!busy || !st.can_write} onChange={(e) => void chooseHead(e.target.value)}>
            {st.heads.map((h) => <option key={h.key} value={h.key}>{t(`gs.head.${h.key}`)}</option>)}
          </select>
          <div className="small muted">{t(`gs.headHint.${st.head}`)}</div>
          {headChanged && connected && <div className="small ms-warn">⚠ {t("gs.headChanged")}</div>}
        </div></>}
        <label>{t("gs.device")}</label>
        {connected && st.device ? (
          <div className="ms-row">
            <span>{st.device.model} · {t("ms.serial")} {st.device.serial} · FW {st.device.fw}</span>
            {st.simulated && <span className="gs-badge">{t("gs.simulated")}</span>}
            <button className="btn-plain" disabled={running || !!busy || !st.can_write}
              onClick={() => void call("disconnect", "POST", "/api/garnsensor/disconnect")}>{t("gs.disconnect")}</button>
          </div>
        ) : (
          <div className="ms-row">
            {st.ports?.length ? (
              <select value={port} onChange={(e) => setPort(e.target.value)} disabled={!!busy}>
                {st.ports.map((p) => <option key={p.port} value={p.port}>{p.port} – {t("ms.serial")} {p.serial || "?"}</option>)}
              </select>
            ) : <span className="ms-warn">{st.port_error ? errMsg(st.port_error) : t("gs.noPort")}</span>}
            <button className="btn-plain" title={t("ms.rescan")} onClick={() => void load()} disabled={!!busy}>↻</button>
            <button className="btn-green" disabled={!st.ports?.length || !!busy || !st.can_write} onClick={() => connect(false)}>
              {busy === "connect" ? t("gs.connecting") : t("gs.connect")}</button>
          </div>
        )}
        {!connected && st.simulation && (<>
          <label>{t("gs.sim")}</label>
          <div className="ms-row">
            <input type="text" inputMode="decimal" value={simSpeed} onChange={(e) => setSimSpeed(e.target.value)} /> <span>m/min</span>
            <label className="gs-check"><input type="checkbox" checked={simYarn} onChange={(e) => setSimYarn(e.target.checked)} /> {t("gs.simYarn")}</label>
            <button className="btn-plain" disabled={!!busy || !st.can_write} onClick={() => connect(true)}>{t("gs.simConnect")}</button>
          </div>
        </>)}

        {connected && (<>
          <div className="ms-step">
            <button className="btn-plain" disabled={running || !!busy || !st.can_write}
              onClick={() => void call("tara", "POST", "/api/garnsensor/tara").then(() => setHeadChanged(false))}>
              {busy === "tara" ? t("gs.taraBusy") : t(st.tara ? "gs.taraAgain" : "gs.tara")}</button>
            <span className="small">{st.tara ? (<>
              A {fmt(st.tara.dark_a, 0)} / {fmt(st.tara.leer_a, 0)} · B {fmt(st.tara.dark_b, 0)} / {fmt(st.tara.leer_b, 0)}
              <span className="muted"> · {t("gs.taraAt", { time: st.tara.at.slice(11, 16) })}</span></>)
              : <span className="muted">{t("gs.taraHint")}</span>}</span>
          </div>
          {free ? (<>
            <label>{t("ms.name")}</label>
            <div className="ms-row"><input type="text" className="ms-name" value={name} disabled={running || !!busy} maxLength={60}
              onChange={(e) => setName(e.target.value)} /> <span className="muted small">{t("ms.nameHint")}</span></div>
          </>) : (<>
            <label>{t("ms.trial")}</label>
            <select value={trialId ?? ""} onChange={(e) => setTrialId(Number(e.target.value))} disabled={running || !!busy}>
              {trials.map((x) => <option key={x.trial_id} value={x.trial_id}>{vlabel(x.vno)}{x.dty ? `   ✓ ${t("ms.measured")}` : ""}</option>)}
            </select>
          </>)}
          <label>{t("gs.speedLabel")}</label>
          {free ? (
            <div>
              <div className="ms-row jr-seg">
                <button className={!manual ? "on" : ""} disabled={running || !!busy} onClick={() => setManual(false)}>{t("gs.speedModeAuto")}</button>
                <button className={manual ? "on" : ""} disabled={running || !!busy} onClick={() => setManual(true)}>{t("gs.speedModeManual")}</button>
                {manual && <><input type="text" inputMode="decimal" value={manSpeed} disabled={running || !!busy}
                  onChange={(e) => setManSpeed(e.target.value)} /> <span>m/min</span></>}
              </div>
              <div className="small muted">{manual ? t("gs.speedManualHint", { m: fmt(st.stop_m, 1) })
                : t("gs.speedAuto", { mm: fmt(st.calibration.spacing_mm, 1), m: fmt(st.stop_m, 1) })}</div>
            </div>
          ) : <span className="small muted">{t("gs.speedAuto", { mm: fmt(st.calibration.spacing_mm, 1), m: fmt(st.stop_m, 1) })}</span>}
        </>)}
      </div>

      {st.warnings.map((w) => (
        <div key={w} className="ms-warn small">⚠ {t(`gs.warn.${w}`)}</div>))}
      {st.error && <div className="ms-warn small">{st.error}</div>}

      {running && run && (
        <div className="gs-live">
          <div className="imp-progress" role="status" aria-live="polite">
            <div className="imp-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={Math.round((run.progress ?? 0) * 100)}>
              <div className="imp-fill" style={{ width: `${Math.max(2, Math.round((run.progress ?? 0) * 100))}%` }} />
            </div>
          </div>
          <div className="gs-tiles">
            <div><span className="muted small">{t("gs.length")}</span><b>{fmt(run.length_m, 1)} / {fmt(run.stop_m, 1)} m</b></div>
            <div><span className="muted small">{t(run.fixed_m_min ? "gs.speedFixed" : "gs.speed")}</span><b>{fmt(run.speed_m_min, 0)} m/min</b>
              {run.fixed_m_min ? <span className="muted small">{t("gs.speedMeasured", { v: fmt(run.measured_m_min, 0) })}</span> : null}</div>
            <div><span className="muted small">{t("gs.quality")}</span><b>{fmt(run.quality, 2)}</b></div>
            <div><span className="muted small">{t("gs.time")}</span><b>{fmt(run.elapsed_s, 0)} s</b></div>
          </div>
          <div className="small">{state === "measuring" ? (run.started ? t("gs.running", { trial: run.context.vno != null ? vlabel(run.context.vno) : name.trim() })
            : t("gs.waitYarn")) : t(`gs.state.${state}`)}</div>
          {st.signal && <SignalPlot a={st.signal.a} b={st.signal.b} />}
          <div className="small muted"><span className="gs-key a">■</span> {t("gs.chA")} <span className="gs-key b">■</span> {t("gs.chB")}</div>
        </div>
      )}

      {ask !== null && (
        <div className="ms-ask">
          <p>{t("ms.err.exists", { file: ask })}</p>
          <p className="muted small">{t("ms.replaceHint", { dir: "_replaced" })}</p>
          <div className="modal-buttons">
            <button className="btn-plain" onClick={() => setAsk(null)}>{t("cm.cancel")}</button>
            <button className="btn-green" onClick={() => start(true)}>{t("ms.again")}</button>
          </div>
        </div>
      )}

      {res && !running && (
        <div className={res.valid && ev?.ok ? "rq-ok" : "ms-ask"}>
          <b>{t(res.valid && ev?.ok ? "gs.resOk" : "gs.resBad")}</b> {res.file}
          {res.context?.vno != null && <> · {vlabel(res.context.vno)}</>}
          {res.context?.free && <> · {res.context.name}</>}
          <div className="small">{t(`gs.stop.${res.stop_reason}`)} · {fmt(res.length_m_live, 1)} m · Ø {fmt(res.mean_speed_m_min, 0)} m/min
            {res.fixed_speed_m_min ? <> ({t("gs.speedFixedShort")})</> : null} · {fmt(res.duration_s, 0)} s</div>
          {res.fixed_speed_m_min ? <div className="small muted">{t("gs.speedCompare", { v: fmt(res.measured_speed_m_min, 0),
            p: res.measured_ratio != null ? Math.round(res.measured_ratio * 100) : "–" })}</div> : null}
          {ev?.ok && <div className="small">{t("gs.diameter", { d: fmt(ev.mean_um, 1), a: fmt(ev.mean_a_um, 1), b: fmt(ev.mean_b_um, 1) })}
            {ev.calibration_placeholder || ev.calibration === "ideal" ? <span className="muted"> · {t("gs.uncalibrated")}</span> : null}</div>}
          {res.analysis && (res.analysis.saved
            ? <div className="small">{t("gs.analysed", { fpm: fmt(res.analysis.fpm ?? null, 1), cv: fmt(res.analysis.cv ?? null, 1) })}</div>
            : res.analysis.error ? <div className="ms-warn small">{t("gs.analysisErr", { detail: res.analysis.error })}</div> : null)}
          {stab && Object.values(stab).some((v) => v != null) && <div className="small muted">{t("gs.stabCompare")}</div>}
          {resFlags.length > 0 && <div className="small ms-warn">{resFlags.map((f) => t(`gs.flag.${f}`) === `gs.flag.${f}` ? f : t(`gs.flag.${f}`)).join(" · ")}</div>}
          {res.context?.free && res.series_id != null && <div className="small">{t("gs.freeOpened")}</div>}
          {res.context?.replaced && <div className="small">{t("ms.replaced", { file: res.context.replaced })}</div>}
          {res.context?.simulated && <div className="small muted">{t("gs.simFile")}</div>}
          {(res.evaluation_error || res.db_error) && <div className="small ms-warn">{res.evaluation_error ?? res.db_error}</div>}
        </div>
      )}

      {connected && (
        <details className="gs-cal">
          <summary>{t("gs.cal")}</summary>
          <p className="muted small">{t("gs.calIntro")}</p>
          <div className="small">{t("gs.calNow", { src: st.calibration.source, mm: fmt(st.calibration.spacing_mm, 2) })}
            {st.calibration.placeholder && <span className="ms-warn"> · {t("gs.placeholder")}</span>}</div>
          {st.is_superuser && !st.simulated && st.tables && (
            <div className="ms-row">
              <span>{t("gs.spacing")}</span>
              <input type="text" inputMode="decimal" value={spacing} placeholder={fmt(st.calibration.spacing_mm, 2)}
                onChange={(e) => setSpacing(e.target.value)} disabled={running || !!busy} />
              <span>mm</span>
              <button className="btn-plain" disabled={running || !!busy || !spacing.trim()}
                onClick={() => void call("spacing", "PUT", "/api/garnsensor/calibration",
                  { spacing_mm: Number(spacing.replace(",", ".")) }).then((r) => { if (r) setSpacing(""); })}>
                {t("gs.spacingSave")}</button>
            </div>)}
          <div className="ms-row">
            <span>{t("gs.wire")}</span>
            <input type="text" inputMode="decimal" value={wireMm} onChange={(e) => setWireMm(e.target.value)} disabled={running || !!busy} />
            <span>mm</span>
            {st.wire_is_placeholder && <span className="muted small">{t("gs.wirePlaceholder")}</span>}
            <button className="btn-plain" disabled={running || !!busy || !st.tara || !st.can_write} onClick={() => void measureWire()}>
              {busy === "wire" ? t("gs.wireBusy") : t("gs.wireMeasure")}</button>
          </div>
          {wire && (
            <div className="small">
              {t("gs.wireRes", { ta: fmt(wire.tau.tau_a, 3), tb: fmt(wire.tau.tau_b, 3), ia: fmt(wire.ideal_mm.a, 3),
                ib: fmt(wire.ideal_mm.b, 3), fa: fmt(wire.factor_a, 3), fb: fmt(wire.factor_b, 3) })}
              {wire.placeholder && <span className="ms-warn"> · {t("gs.placeholder")}</span>}
              {st.is_superuser && !st.simulated && st.tables && (
                <div><button className="btn-green" disabled={!!busy}
                  onClick={() => void call("calsave", "PUT", "/api/garnsensor/calibration", { calibration: wire.calibration })}>
                  {t("gs.calSave")}</button></div>)}
            </div>
          )}
        </details>
      )}

      {!st.can_write && <p className="ms-warn">{t("tl.writeNeeded")}</p>}
      {!st.tables && <p className="muted small">{t("gs.noTables")}</p>}
      {err && <div className="login-error">{err}</div>}
      <div className="modal-buttons">
        {running && st.mine && <button className="btn-plain" disabled={state !== "measuring"}
          onClick={() => void call("stop", "POST", "/api/garnsensor/stop")}>{t("gs.stop")}</button>}
        <button className="btn-green" disabled={!canStart} onClick={() => start(false)}>
          {t("ms.measure", { trial: free ? name.trim() || "…" : trial ? vlabel(trial.vno) : "" })}</button>
      </div>
    </div>
  );
}

/** Is a P1 measurement running? (the window asks before it closes) */
export async function garnsensorBusy(): Promise<boolean> {
  try {
    const s = await request<{ state: string; mine: boolean }>("GET", "/api/garnsensor/status");
    return BUSY.includes(s.state) && s.mine;
  } catch { return false; }
}
