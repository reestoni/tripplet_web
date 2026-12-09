import { useEffect, useMemo, useRef, useState } from "react";
import { request, ApiError } from "../api";
import { useI18n } from "../i18n";
import { FloatingWindow } from "./RequestPopup";
import { GarnsensorPanel, garnsensorBusy } from "./GarnsensorP1";

/* "📏 Messen" in Show Experiment (Nutzerwunsch 2026-11-20, F&E feasibility): YarnScope measuring straight from the
   NI box instead of Sensoft - box + sensor, empty value (no yarn), trial, measure. After a measurement the next
   trial is chosen (like Sensoft counting up). Server: backend/app/sensor_api.py on ui/yarnscope/sensor_measure.py
   (desktop repo, same as the desktop dialog). The server talks to the box - works while it runs on the laptop. */

type Box = { name: string; product: string; serial: string; simulated: boolean };
export type Sensor = { key: string; head: string; connector: string; axes: number; label: string; title: string; date: string };
type MTrial = { trial_id: number; vno: number; speed: number | null; dty: string | null; aty: string | null };
type ErrJson = { code: string; detail: string; vars?: Record<string, string | number> };
type Setup = { can_write: boolean; boxes: Box[]; box_error: ErrJson | null; sensors: Sensor[]; trials: MTrial[];
  length: number; speed_range: [number, number]; length_range: [number, number]; replaced_dir: string; default_distance_mm?: number; zeros?: Kept[] };
type Axis = { axis: string; mean_um: number; std_um: number; connector?: string };
export type Zero = { axes: Axis[]; head: string; connector: string; box: string; at: string };
/** remembered empty value of one sensor (server: sensor_measure.remembered_zeros) */
export type Kept = { box: string; head: string; connector: string; at: string; axes: Axis[] };
type Pair = { reliable: boolean; corr: number | null; delay_ms?: number; speed?: number; speed_dev_pct?: number;
  distance_from_speed_mm?: number; distance_mm?: number | null; synced?: boolean; error?: string;
  profile?: { from_m: number; to_m: number; speed: number | null; corr: number | null }[];
  knots?: { knots_a: number; knots_b: number; matched: number; pct_a?: number; pct_b?: number; only_a?: number;
    only_b?: number; len_diff_mm?: number | null; len_diff_sd_mm?: number | null } };
type Second = { file: string; connector: string; head: string; axes: Axis[]; series_id?: number };
type Result = { file: string; points: number; rate: number; axes: Axis[]; replaced: string | null; second?: Second; pair?: Pair | null;
  /** automatic measurement: analysed + saved right after (2026-11-24) */
  analysis?: { saved: boolean; fpm: number | null; error: string | null } };
export type AutoResult = Result & { vno: number };
type Job = { id: string; vno: number; done: number; total: number; queued: boolean; finished: boolean;
  result: Result | null; error: ErrJson | null };

const PREF = "tripplet.sensorMeasure";
type Prefs = { box?: string; sensor?: string; kind?: "dty" | "aty"; length?: number; second?: string; distance?: string; auto?: boolean;
  /** which sensor: Sensoptic heads on the NI box, or the own Garnsensor P1 (2026-12-03) */
  device?: "ni" | "p1";
  /** TDMS Inspector: also "both" = Sensoptic + P1 with one click (2026-12-09) */
  freeDevice?: "ni" | "p1" | "both" };
const loadPrefs = (): Prefs => { try { return JSON.parse(localStorage.getItem(PREF) || "{}"); } catch { return {}; } };
const savePrefs = (p: Prefs) => { try { localStorage.setItem(PREF, JSON.stringify(p)); } catch { /* storage blocked */ } };
/** "Measure automatically when the jet tension is saved" (2026-11-24, ui/yarnscope/auto_measure.py) - per browser */
export const autoMeasureOn = () => !!loadPrefs().auto;
export const autoMeasureKind = (): "dty" | "aty" => loadPrefs().kind ?? "dty";
export type AutoStart = { trial_id: number; replace: boolean; n: number };
const vlabel = (vno: number) => `V${String(vno).padStart(3, "0")}`;
/** Zero result: per sensor (connector) its axes, e.g. "C1 X: -88.9 µm (± 2.0)" */
const zeroText = (z: Zero) => z.axes.map((a) => `${a.connector && z.axes.some((b) => b.connector !== a.connector) ? a.connector + " " : ""}`
  + `${a.axis.toUpperCase()}: ${a.mean_um.toFixed(1)} µm (± ${a.std_um.toFixed(1)})`).join("   ");

/** The empty value stays valid until it is checked again (Nutzerwunsch 2026-11-23: the window is closed between the
 *  trials to type into the table - zeroing again each time is not workable). The server remembers every check per
 *  box + head + connector (setup -> zeros); here the one for the current choice (both sensors, if two) is picked. */
/** The empty value of the current choice out of a list of kept ones (both sensors, if two), or null. */
export function pickZero(list: Kept[], box: string, main: { head: string; connector: string } | undefined,
  second?: { head: string; connector: string }): Zero | null {
  if (!box || !main) return null;
  const find = (s: { head: string; connector: string }) => list.find((k) => k.box === box && k.head === s.head && k.connector === s.connector);
  const parts = [find(main), ...(second ? [find(second)] : [])];
  if (parts.some((p) => !p)) return null;
  const ok = parts as Kept[];
  return { box, head: main.head, connector: main.connector, at: ok.map((p) => p.at).sort()[0],
    axes: ok.flatMap((p) => p.axes.map((a) => ({ ...a, connector: a.connector ?? p.connector }))) };
}

/** Before asking "empty value not checked?": the server may know one checked elsewhere since (YarnScope Live, desktop,
 *  another tab) - it keeps the last one per box/head/connector on disk while the box stays connected (2026-11-24). */
export async function serverZero(setupUrl: string, box: string, main: { head: string; connector: string } | undefined,
  second?: { head: string; connector: string }): Promise<Zero | null> {
  try {
    const s = await request<{ zeros?: Kept[] }>("GET", setupUrl);
    return pickZero(s.zeros ?? [], box, main, second);
  } catch { return null; }
}

export function useKeptZero(fromServer: Kept[] | undefined, box: string, main: Sensor | undefined, second: Sensor | undefined) {
  const [kept, setKept] = useState<Kept[]>([]);
  useEffect(() => { if (fromServer) setKept(fromServer); }, [fromServer]);
  // the server's list counts in the SAME render (an automatic start right after loading must not see "no empty value")
  const zero = useMemo<Zero | null>(() => pickZero([...kept, ...(fromServer ?? [])], box, main, second),
    [kept, fromServer, box, main, second]);
  const store = (z: Zero) => {
    const sensors = [main, second].filter(Boolean) as Sensor[];
    const fresh: Kept[] = sensors.map((s) => ({ box: z.box, head: s.head, connector: s.connector, at: z.at,
      axes: z.axes.filter((a) => (a.connector ?? z.connector) === s.connector) }));
    setKept((k) => [...k.filter((x) => !fresh.some((f) => f.box === x.box && f.head === x.head && f.connector === x.connector)), ...fresh]);
  };
  return [zero, store] as const;
}

/** Zero line: values + "checked at 09:31 – kept until you check again" */
export function ZeroInfo({ zero }: { zero: Zero | null }) {
  const { t } = useI18n();
  return <span className="small">{zero ? (<>{zeroText(zero)}
    <span className="muted"> · {t("ms.zeroKept", { time: zero.at.slice(11, 16) })}</span></>)
    : <span className="muted">{t("ms.zeroHint")}</span>}</span>;
}

/** "2nd sensor at the same time" + distance (Nutzerwunsch 2026-11-23): only sensors on the other connector. */
function SecondFields({ sensors, main, second, setSecond, distance, setDistance, busy }: {
  sensors: Sensor[]; main: Sensor | undefined; second: string; setSecond: (v: string) => void;
  distance: string; setDistance: (v: string) => void; busy: boolean }) {
  const { t } = useI18n();
  const others = sensors.filter((x) => main && x.connector !== main.connector && x.head !== main.head);
  return (<>
    <label>{t("ms.second")}</label>
    <select value={others.some((x) => x.key === second) ? second : ""} onChange={(e) => setSecond(e.target.value)} disabled={busy || !others.length}>
      <option value="">{t("ms.secondNone")}</option>
      {others.map((x) => <option key={x.key} value={x.key}>{headLabel(x.head)} · {t(x.axes === 2 ? "ms.axes2" : "ms.axes1")} · {x.connector}</option>)}
    </select>
    {others.some((x) => x.key === second) && (<>
      <label>{t("ms.distance")}</label>
      <div className="ms-row"><input type="text" inputMode="decimal" value={distance} disabled={busy} placeholder="–"
        onChange={(e) => setDistance(e.target.value)} /> <span>mm</span> <span className="muted small">{t("ms.distanceHint")}</span></div>
    </>)}
  </>);
}

/** Result of a simultaneous measurement: delay, speed (with a distance), same knots (sensor_pair.py). */
function PairResult({ pair, second }: { pair: Pair | null | undefined; second?: Second }) {
  const { t } = useI18n();
  if (!second) return null;
  const k = pair?.knots;
  return (
    <div className="ms-pair">
      <div className="small">{t("ms.secondFile", { file: second.file })}</div>
      {!pair || !pair.reliable ? <div className="ms-warn small">{t("ms.pairUnreliable", { c: pair?.corr ?? "–" })}</div> : (<>
        <div><b>{t("ms.pairTitle")}</b> · {t("ms.pairDelay", { ms: pair.delay_ms?.toFixed(3) ?? "–" })} · {t("ms.pairCorr", { c: pair.corr ?? "–" })}</div>
        {pair.speed != null
          ? <div><b>{t("ms.pairSpeed", { v: pair.speed.toFixed(1) })}</b>{pair.speed_dev_pct != null ? ` (${pair.speed_dev_pct > 0 ? "+" : ""}${pair.speed_dev_pct.toFixed(2)} %)` : ""}</div>
          : pair.distance_from_speed_mm != null && <div className="small">{t("ms.pairDistance", { mm: pair.distance_from_speed_mm.toFixed(1) })}</div>}
        {pair.profile && pair.profile.some((x) => x.speed != null) && (
          <div className="small muted">{t("ms.pairProfile")}: {pair.profile.map((x) => x.speed != null ? x.speed.toFixed(0) : "–").join(" · ")}</div>)}
        {k && k.pct_a != null && (<>
          <div>{t("ms.pairKnots", { a: k.pct_a, b: k.pct_b ?? "–", oa: k.only_a ?? 0, ob: k.only_b ?? 0 })}</div>
          {k.len_diff_mm != null && <div className="small muted">{t("ms.pairLen", { d: k.len_diff_mm.toFixed(2), sd: (k.len_diff_sd_mm ?? 0).toFixed(2) })}</div>}
        </>)}
      </>)}
    </div>
  );
}

/** "PXL_3_121_W" -> "PXL 3-121" (type, serial number of the head) */
const headLabel = (h: string) => { const p = h.split("_"); return p.length >= 3 ? `${p[0]} ${p[1]}-${p[2]}` : h; };

export function SensorMeasureDialog({ seriesId, onClose, onMeasured, auto, onAutoDone }: {
  seriesId: number; onClose: () => void; onMeasured: () => void;
  /** set by Show Experiment after the jet tension of a trial was saved: measure that trial (n = a new request) */
  auto?: AutoStart | null;
  /** the automatic measurement is measured, analysed and saved: Show Experiment closes the window (2026-11-24) */
  onAutoDone?: (r: AutoResult) => void }) {
  const { t } = useI18n();
  const prefs = useRef(loadPrefs());
  const [setup, setSetup] = useState<Setup | null>(null);
  const [box, setBox] = useState("");
  const [sensor, setSensor] = useState("");
  const [kind, setKind] = useState<"dty" | "aty">(prefs.current.kind ?? "dty");
  const [trialId, setTrialId] = useState<number | null>(null);
  const [speed, setSpeed] = useState("");
  const [length, setLength] = useState(String(prefs.current.length ?? 100));
  const [second, setSecond] = useState(prefs.current.second ?? "");
  const [distance, setDistance] = useState(prefs.current.distance ?? "");
  const [busy, setBusy] = useState<"" | "zero" | "measure">("");
  const [job, setJob] = useState<Job | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ask, setAsk] = useState<string | null>(null);   // "exists": file name, waiting for "measure again"
  const [autoOn, setAutoOn] = useState(!!prefs.current.auto);
  // the automatic measurement after the tension save stays on the NI box (P1 not wired there yet)
  const [device, setDevice] = useState<"ni" | "p1">(auto ? "ni" : prefs.current.device ?? "ni");
  const alive = useRef(true);
  const jobId = useRef<string | null>(null);
  const autoDone = useRef<number | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const errMsg = (e: ErrJson | unknown): string => {
    const j: ErrJson | null = e instanceof ApiError ? { code: e.code ?? "", detail: e.message, vars: (e.data?.vars as ErrJson["vars"]) }
      : e && typeof e === "object" && "code" in e ? (e as ErrJson) : null;
    if (!j) return String(e);
    const k = `ms.err.${j.code}`;
    const v = t(k, { detail: j.detail, ...(j.vars ?? {}) });
    return v === k ? j.detail : v;
  };

  const firstFree = (s: Setup, k: "dty" | "aty", after?: number) => {
    const list = s.trials;
    const later = after != null ? list.filter((x) => x.vno > after) : list;
    return (later.find((x) => !x[k]) ?? later[0] ?? list.find((x) => !x[k]) ?? list[0])?.trial_id ?? null;
  };

  const load = async (selectAfterVno?: number) => {
    try {
      const s = await request<Setup>("GET", `/api/series/${seriesId}/sensor/setup`);
      if (!alive.current) return;
      setSetup(s);
      if (prefs.current.distance == null && s.default_distance_mm) setDistance(String(s.default_distance_mm));
      setBox((cur) => cur && s.boxes.some((b) => b.name === cur) ? cur
        : (s.boxes.find((b) => b.name === prefs.current.box) ?? s.boxes[0])?.name ?? "");
      setSensor((cur) => cur && s.sensors.some((x) => x.key === cur) ? cur
        : (s.sensors.find((x) => x.key === prefs.current.sensor) ?? s.sensors[0])?.key ?? "");
      const tid = selectAfterVno != null ? firstFree(s, kind, selectAfterVno) : firstFree(s, kind);
      pick(s, tid);
    } catch (e) { if (alive.current) setErr(errMsg(e)); }
  };
  useEffect(() => { void load(); }, [seriesId]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (s: Setup | null, tid: number | null) => {
    setTrialId(tid);
    const tr = s?.trials.find((x) => x.trial_id === tid);
    if (tr?.speed) setSpeed(String(tr.speed));
  };

  const sens = setup?.sensors.find((x) => x.key === sensor);
  const sec = setup?.sensors.some((x) => x.key === second && sens && x.connector !== sens.connector && x.head !== sens.head) ? second : "";
  const [zero, storeZero] = useKeptZero(setup?.zeros, box, sens, setup?.sensors.find((x) => x.key === sec));
  const trial = setup?.trials.find((x) => x.trial_id === trialId);
  const num = (s: string) => Number(s.replace(",", "."));

  const doZero = async () => {
    setBusy("zero"); setErr(null);
    try {
      const z = await request<Zero>("POST", `/api/series/${seriesId}/sensor/zero`, { box, sensor, second: sec || undefined });
      if (alive.current) storeZero(z);
    } catch (e) { if (alive.current) setErr(errMsg(e)); } finally { if (alive.current) setBusy(""); }
  };

  const doMeasure = async (replace: boolean, tid?: number, isAuto = false) => {
    const trial = setup?.trials.find((x) => x.trial_id === (tid ?? trialId));
    if (!trial || !setup) return;
    const [lo, hi] = setup.speed_range;
    if (!(num(speed) >= lo && num(speed) <= hi)) { setErr(t("ms.err.bad_speed", { lo, hi })); return; }
    const zNow = zero ?? await serverZero(`/api/series/${seriesId}/sensor/setup`, box, sens, setup.sensors.find((x) => x.key === sec));
    if (!zNow && !replace && !window.confirm(t("ms.noZeroAsk"))) return;
    prefs.current = { box, sensor, kind, length: num(length), second, distance, auto: autoOn };
    savePrefs(prefs.current);
    setBusy("measure"); setErr(null); setAsk(null); setResult(null); setJob(null);
    try {
      const { job_id } = await request<{ job_id: string }>("POST", `/api/series/${seriesId}/sensor/measure`, {
        box, sensor, trial_id: trial.trial_id, speed: num(speed), length: num(length), kind, replace, zero, analyse: isAuto,
        second: sec || undefined, distance: num(distance) > 0 ? num(distance) : undefined });
      jobId.current = job_id;
      for (;;) {
        await new Promise((res) => setTimeout(res, 400));
        if (!alive.current) return;
        const j = await request<Job>("GET", `/api/series/${seriesId}/sensor/job/${job_id}`);
        if (!alive.current) return;
        setJob(j);
        if (j.finished) {
          if (j.error) setErr(errMsg(j.error));
          else if (j.result) {
            setResult(j.result); onMeasured(); await load(trial.vno);
            if (isAuto && onAutoDone) onAutoDone({ ...j.result, vno: trial.vno });
          }
          break;
        }
      }
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof ApiError && e.code === "exists") setAsk(String((e.data?.vars as Record<string, string>)?.file ?? ""));
      else setErr(errMsg(e));
    } finally { jobId.current = null; if (alive.current) setBusy(""); }
  };

  const cancel = () => {
    if (jobId.current) void request("POST", `/api/series/${seriesId}/sensor/job/${jobId.current}/cancel`).catch(() => undefined);
  };
  const toggleAuto = (on: boolean) => {
    setAutoOn(on);
    prefs.current = { ...loadPrefs(), auto: on };
    savePrefs(prefs.current);
    window.dispatchEvent(new Event("tripplet:auto-measure"));
  };
  // automatic start after the jet tension was saved (once per request)
  useEffect(() => {
    if (!auto || !setup || autoDone.current === auto.n) return;
    autoDone.current = auto.n;
    if (busy) { setErr(t("ms.autoBusy")); return; }
    if (!setup.trials.some((x) => x.trial_id === auto.trial_id)) return;
    setDevice("ni");
    pick(setup, auto.trial_id);
    void doMeasure(auto.replace, auto.trial_id, true);
  }, [auto?.n, setup]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => { if (busy === "measure") { if (!window.confirm(t("ms.cancelAsk"))) return; cancel(); } onClose(); };

  const pct = job && job.total > 0 ? Math.round((job.done / job.total) * 100) : 0;
  const noBox = setup && !setup.boxes.length;
  const ready = !!setup?.can_write && !!box && !!sens && !!trial && !busy;

  const chooseDevice = (d: "ni" | "p1") => {
    if (busy) return;
    setDevice(d);
    prefs.current = { ...loadPrefs(), device: d };
    savePrefs(prefs.current);
  };
  const deviceSwitch = (
    <div className="ms-row jr-seg gs-switch">
      <button className={device === "ni" ? "on" : ""} disabled={!!busy} onClick={() => chooseDevice("ni")}>{t("gs.devNi")}</button>
      <button className={device === "p1" ? "on" : ""} disabled={!!busy} onClick={() => chooseDevice("p1")}>{t("gs.devP1")}</button>
    </div>);
  if (device === "p1") {
    const closeP1 = async () => { if (await garnsensorBusy() && !window.confirm(t("gs.closeAsk"))) return; onClose(); };
    return (
      <FloatingWindow title={t("ms.title")} onClose={() => void closeP1()} className="ms-float">
        {deviceSwitch}
        <GarnsensorPanel seriesId={seriesId} onMeasured={onMeasured} />
        <div className="modal-buttons"><button className="btn-plain" onClick={() => void closeP1()}>{t("cm.close")}</button></div>
      </FloatingWindow>);
  }

  return (
    // floating, not modal (Nutzerwunsch 2026-11-23): the table behind it stays editable between the trials
    <FloatingWindow title={t("ms.title")} onClose={close} className="ms-float">
      {deviceSwitch}
      <p className="muted small">{t("ms.intro")}</p>
      {!setup && !err && <p className="muted">{t("se.loading")}</p>}
      {setup && (
        <div className="ms-form">
          <label>{t("ms.box")}</label>
          <div className="ms-row">
            {noBox ? <span className="ms-warn">{setup.box_error ? errMsg(setup.box_error) : t("ms.noBox")}</span> : (
              <select value={box} onChange={(e) => { setBox(e.target.value); }} disabled={!!busy}>
                {setup.boxes.map((b) => <option key={b.name} value={b.name}>{b.name} – {b.product} ({t("ms.serial")} {b.serial})</option>)}
              </select>)}
            <button className="btn-plain" title={t("ms.rescan")} onClick={() => void load()} disabled={!!busy}>↻</button>
          </div>
          <label>{t("ms.sensor")}</label>
          {setup.sensors.length ? (
            <select value={sensor} onChange={(e) => { setSensor(e.target.value); }} disabled={!!busy}
              title={sens ? `${sens.title} – ${t("ms.calibrated")} ${sens.date}` : undefined}>
              {setup.sensors.map((x) => <option key={x.key} value={x.key}>
                {headLabel(x.head)} · {t(x.axes === 2 ? "ms.axes2" : "ms.axes1")} · {x.connector}</option>)}
            </select>) : <span className="ms-warn">{t("ms.noSensor")}</span>}
          <label>{t("ms.folder")}</label>
          <div className="ms-row jr-seg">
            {(["dty", "aty"] as const).map((k) => (
              <button key={k} className={kind === k ? "on" : ""} disabled={!!busy}
                onClick={() => { setKind(k); if (setup) pick(setup, firstFree(setup, k)); }}>{k.toUpperCase()}</button>))}
          </div>

          <SecondFields sensors={setup.sensors} main={sens} second={second} setSecond={(v) => { setSecond(v); }}
            distance={distance} setDistance={setDistance} busy={!!busy} />

          <div className="ms-step">
            <button className="btn-plain" disabled={!box || !sens || !!busy || !setup.can_write} onClick={doZero}>
              {busy === "zero" ? t("ms.zeroBusy") : t(zero ? "ms.zeroAgain" : "ms.zero")}</button>
            <ZeroInfo zero={zero} />
          </div>

          <label>{t("ms.trial")}</label>
          <select value={trialId ?? ""} onChange={(e) => pick(setup, Number(e.target.value))} disabled={!!busy}>
            {setup.trials.map((x) => <option key={x.trial_id} value={x.trial_id}>
              {vlabel(x.vno)}{x[kind] ? `   ✓ ${t("ms.measured")}` : ""}</option>)}
          </select>
          <label>{t("ms.speed")}</label>
          <div className="ms-row"><input type="text" inputMode="decimal" value={speed} disabled={!!busy}
            onChange={(e) => setSpeed(e.target.value)} /> <span>m/min</span>
            {trial && !trial.speed && <span className="muted small">{t("ms.noSpeed")}</span>}</div>
          <label>{t("ms.length")}</label>
          <div className="ms-row"><input type="text" inputMode="decimal" value={length} disabled={!!busy}
            onChange={(e) => setLength(e.target.value)} /> <span>m</span></div>
          <label />
          <label className="ms-auto"><input type="checkbox" checked={autoOn} onChange={(e) => toggleAuto(e.target.checked)} />
            <span>{t("ms.auto")}<br /><span className="muted small">{t("ms.autoHint")}</span></span></label>
        </div>
      )}
      {!setup?.can_write && setup && <p className="ms-warn">{t("tl.writeNeeded")}</p>}
      {busy === "measure" && (
        <div className="imp-progress" role="status" aria-live="polite">
          <div className={"imp-bar" + (job && job.total > 0 ? "" : " indet")} role="progressbar" aria-valuemin={0}
            aria-valuemax={100} aria-valuenow={job && job.total > 0 ? pct : undefined}>
            <div className="imp-fill" style={job && job.total > 0 ? { width: `${Math.max(pct, 3)}%` } : undefined} />
          </div>
          <div className="imp-lines small"><span><b>{job && job.total > 0 ? `${pct} %` : ""}</b> {t("ms.measuring", { trial: trial ? vlabel(trial.vno) : "" })}</span></div>
        </div>
      )}
      {ask !== null && (
        <div className="ms-ask">
          <p>{t("ms.err.exists", { file: ask })}</p>
          <p className="muted small">{t("ms.replaceHint", { dir: setup?.replaced_dir ?? "_replaced" })}</p>
          <div className="modal-buttons">
            <button className="btn-plain" onClick={() => setAsk(null)}>{t("cm.cancel")}</button>
            <button className="btn-green" onClick={() => void doMeasure(true)}>{t("ms.again")}</button>
          </div>
        </div>
      )}
      {result && (
        <div className="rq-ok">
          <b>{t("ms.saved")}</b> {result.file} – {result.points.toLocaleString("de-CH")} {t("ms.points")} · {result.rate.toFixed(1)} Hz
          <div className="small">{result.axes.map((a) => `${a.axis.toUpperCase()} Ø ${a.mean_um.toFixed(0)} µm`).join("   ")}
            {result.replaced ? ` · ${t("ms.replaced", { file: result.replaced })}` : ""}</div>
          <PairResult pair={result.pair} second={result.second} />
        </div>
      )}
      {err && <div className="login-error">{err}</div>}
      <div className="modal-buttons">
        {busy === "measure" && <button className="btn-plain" onClick={cancel}>{t("ms.cancel")}</button>}
        <button className="btn-plain" onClick={close}>{t("cm.close")}</button>
        <button className="btn-green" disabled={!ready} onClick={() => void doMeasure(false)}>
          {t("ms.measure", { trial: trial ? vlabel(trial.vno) : "" })}</button>
      </div>
    </FloatingWindow>
  );
}

/* ------------------------------------------------------------------ TDMS Inspector: free measurement */
type FreeSetup = { can_write: boolean; boxes: Box[]; box_error: ErrJson | null; sensors: Sensor[]; length: number;
  speed_range: [number, number]; length_range: [number, number]; manual_dir: string; default_distance_mm?: number; zeros?: Kept[] };
export type FreeResult = Result & { name: string; next_name: string; series_id: number; size: number; both?: boolean };
/** what the P1 part of "both" shows (from /api/garnsensor/status) */
type P1Both = { state: string; tara: unknown; device: { serial: string } | null; simulated: boolean; head?: string;
  run?: { length_m: number; stop_m: number; context: { pair?: string } };
  result: { file: string; stop_reason: string; length_m_live: number; fixed_speed_m_min?: number | null;
    measured_speed_m_min?: number | null; measured_ratio?: number | null; series_id?: number; size?: number;
    checks?: { flags: string[] }; evaluation?: { ok: boolean; flags?: string[] }; context?: { pair?: string } } | null };
const P1_BUSY = ["measuring", "stopping", "evaluating", "calibrating"];
const FREE_PREF = "tripplet.sensorMeasure.free";
type FreePrefs = { name?: string; speed?: string };
const loadFree = (): FreePrefs => { try { return JSON.parse(localStorage.getItem(FREE_PREF) || "{}"); } catch { return {}; } };

/** "📏 Messen…" in the TDMS Inspector (Nutzerwunsch 2026-11-23): own name (e.g. 99999_34) and speed, no series and no
 *  database. The file goes to the _manual sub-folder of the DTY / ATY folder (never picked up by the automatic
 *  analysis); when it is saved the inspector opens it and the name counts up (99999_35). Server: /api/tdms-inspector/sensor */
export function FreeMeasureDialog({ onClose, onMeasured }: { onClose: () => void;
  onMeasured: (r: { series_id: number; file: string; size: number }) => void }) {
  const { t } = useI18n();
  const prefs = useRef(loadPrefs());
  const free = useRef(loadFree());
  const [device, setDevice] = useState<"ni" | "p1" | "both">(prefs.current.freeDevice ?? prefs.current.device ?? "ni");
  const [p1, setP1] = useState<P1Both | null>(null);
  const [p1Res, setP1Res] = useState<P1Both["result"]>(null);
  const both = device === "both";
  const [setup, setSetup] = useState<FreeSetup | null>(null);
  const [box, setBox] = useState("");
  const [sensor, setSensor] = useState("");
  const [kind, setKind] = useState<"dty" | "aty">(prefs.current.kind ?? "dty");
  const [name, setName] = useState(free.current.name ?? "99999_1");
  const [speed, setSpeed] = useState(free.current.speed ?? "");
  const [length, setLength] = useState(String(prefs.current.length ?? 100));
  const [second, setSecond] = useState(prefs.current.second ?? "");
  const [distance, setDistance] = useState(prefs.current.distance ?? "");
  const [busy, setBusy] = useState<"" | "zero" | "measure">("");
  const [job, setJob] = useState<Job | null>(null);
  const [result, setResult] = useState<FreeResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const alive = useRef(true);
  const jobId = useRef<string | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const errMsg = (e: ErrJson | unknown): string => {
    const j: ErrJson | null = e instanceof ApiError ? { code: e.code ?? "", detail: e.message, vars: (e.data?.vars as ErrJson["vars"]) }
      : e && typeof e === "object" && "code" in e ? (e as ErrJson) : null;
    if (!j) return String(e);
    const k = `ms.err.${j.code}`;
    const v = t(k, { detail: j.detail, ...(j.vars ?? {}) });
    if (v !== k) return v;
    const g = `gs.err.${j.code}`;                    // "both": refusals of the P1 (not connected, tara missing, …)
    const w = t(g, { detail: j.detail, ...(j.vars ?? {}) });
    return w === g ? j.detail : `${t("gs.devP1")}: ${w}`;
  };

  const load = async () => {
    try {
      const s = await request<FreeSetup>("GET", "/api/tdms-inspector/sensor/setup");
      if (!alive.current) return;
      setSetup(s);
      if (prefs.current.distance == null && s.default_distance_mm) setDistance(String(s.default_distance_mm));
      setBox((cur) => cur && s.boxes.some((b) => b.name === cur) ? cur
        : (s.boxes.find((b) => b.name === prefs.current.box) ?? s.boxes[0])?.name ?? "");
      setSensor((cur) => cur && s.sensors.some((x) => x.key === cur) ? cur
        : (s.sensors.find((x) => x.key === prefs.current.sensor) ?? s.sensors[0])?.key ?? "");
    } catch (e) { if (alive.current) setErr(errMsg(e)); }
  };
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // "both": state of the P1 (connected? tara? running?) - connect + tara happen in the P1 view of this window
  const p1Fast = !!p1 && P1_BUSY.includes(p1.state);
  useEffect(() => {
    if (!both) return;
    const get = () => request<P1Both>("GET", "/api/garnsensor/status")
      .then((x) => { if (alive.current) setP1(x); }).catch(() => undefined);
    void get();
    const id = window.setInterval(get, p1Fast ? 400 : 1500);
    return () => window.clearInterval(id);
  }, [both, p1Fast]);

  const sens = setup?.sensors.find((x) => x.key === sensor);
  const sec = setup?.sensors.some((x) => x.key === second && sens && x.connector !== sens.connector && x.head !== sens.head) ? second : "";
  const [zero, storeZero] = useKeptZero(setup?.zeros, box, sens, setup?.sensors.find((x) => x.key === sec));
  const num = (s: string) => Number(s.replace(",", "."));

  const doZero = async () => {
    setBusy("zero"); setErr(null);
    try {
      const z = await request<Zero>("POST", "/api/tdms-inspector/sensor/zero", { box, sensor, second: sec || undefined });
      if (alive.current) storeZero(z);
    } catch (e) { if (alive.current) setErr(errMsg(e)); } finally { if (alive.current) setBusy(""); }
  };

  const doMeasure = async () => {
    if (!setup) return;
    const [lo, hi] = setup.speed_range;
    if (!name.trim()) { setErr(t("ms.err.bad_name", { name })); return; }
    if (!(num(speed) >= lo && num(speed) <= hi)) { setErr(t("ms.err.bad_speed", { lo, hi })); return; }
    const zNow = zero ?? await serverZero("/api/tdms-inspector/sensor/setup", box, sens, setup.sensors.find((x) => x.key === sec));
    if (!zNow && !window.confirm(t("ms.noZeroAsk"))) return;
    prefs.current = { ...loadPrefs(), box, sensor, kind, length: num(length), second, distance };
    savePrefs(prefs.current);
    setBusy("measure"); setErr(null); setResult(null); setJob(null); setP1Res(null);
    const pairName = name.trim();
    try {
      const { job_id } = both
        ? await request<{ job_id: string }>("POST", "/api/tdms-inspector/sensor/measure-both", {
          box, sensor, name: pairName, speed: num(speed), length: num(length), zero })
        : await request<{ job_id: string }>("POST", "/api/tdms-inspector/sensor/measure", {
          box, sensor, name: pairName, speed: num(speed), length: num(length), kind, zero,
          second: sec || undefined, distance: num(distance) > 0 ? num(distance) : undefined });
      jobId.current = job_id;
      for (;;) {
        await new Promise((res) => setTimeout(res, 400));
        if (!alive.current) return;
        const j = await request<Job>("GET", `/api/tdms-inspector/sensor/job/${job_id}`);
        if (!alive.current) return;
        setJob(j);
        if (j.finished) {
          if (j.error) setErr(errMsg(j.error));
          else if (j.result) {
            const r = j.result as FreeResult;
            setResult(r);
            setName(r.next_name);
            try { localStorage.setItem(FREE_PREF, JSON.stringify({ name: r.next_name, speed })); } catch { /* storage blocked */ }
            onMeasured(r);
            if (both) {                       // the P1 runs a moment longer (+1.5 m) and is evaluated: wait for it
              for (let i = 0; i < 600; i++) {
                const st = await request<P1Both>("GET", "/api/garnsensor/status");
                if (!alive.current) return;
                setP1(st);
                if (!P1_BUSY.includes(st.state)) {
                  if (st.result?.context?.pair === pairName) setP1Res(st.result);
                  break;
                }
                await new Promise((res) => setTimeout(res, 500));
              }
            }
          }
          break;
        }
      }
    } catch (e) { if (alive.current) setErr(errMsg(e)); } finally { jobId.current = null; if (alive.current) setBusy(""); }
  };

  const cancel = () => {
    if (jobId.current) void request("POST", `/api/tdms-inspector/sensor/job/${jobId.current}/cancel`).catch(() => undefined);
    if (both) void request("POST", "/api/garnsensor/stop").catch(() => undefined);
  };
  const close = () => { if (busy === "measure") { if (!window.confirm(t("ms.cancelAsk"))) return; cancel(); } onClose(); };
  const pct = job && job.total > 0 ? Math.round((job.done / job.total) * 100) : 0;
  const noBox = setup && !setup.boxes.length;
  const p1Ready = !!p1 && !!p1.tara && p1.state !== "disconnected" && !P1_BUSY.includes(p1.state);
  const ready = !!setup?.can_write && !!box && !!sens && !busy && (!both || p1Ready);

  // Sensoptic (NI box, TDMS), Garnsensor P1 (.h5) or both with one click and one speed (2026-12-09)
  const chooseDevice = (d: "ni" | "p1" | "both") => {
    if (busy) return;
    setDevice(d);
    prefs.current = { ...loadPrefs(), freeDevice: d };
    savePrefs(prefs.current);
  };
  const deviceSwitch = (
    <div className="ms-row jr-seg gs-switch">
      <button className={device === "ni" ? "on" : ""} disabled={!!busy} onClick={() => chooseDevice("ni")}>{t("gs.devNi")}</button>
      <button className={device === "p1" ? "on" : ""} disabled={!!busy} onClick={() => chooseDevice("p1")}>{t("gs.devP1")}</button>
      <button className={both ? "on" : ""} disabled={!!busy} onClick={() => chooseDevice("both")}>{t("gs.devBoth")}</button>
    </div>);
  const open = (id: number | undefined, file: string, size?: number) => { if (id != null) onMeasured({ series_id: id, file, size: size ?? 0 }); };
  const p1Flags = p1Res ? [...(p1Res.checks?.flags ?? []), ...(p1Res.evaluation?.flags ?? [])] : [];
  if (device === "p1") {
    const closeP1 = async () => { if (await garnsensorBusy() && !window.confirm(t("gs.closeAsk"))) return; onClose(); };
    return (
      <FloatingWindow title={t("ms.freeTitle")} onClose={() => void closeP1()} className="ms-float">
        {deviceSwitch}
        <p className="muted small">{t("gs.freeIntro", { dir: "_manual" })}</p>
        <GarnsensorPanel free={{ onOpened: (r) => { if (r.series_id != null) onMeasured({ series_id: r.series_id, file: r.file, size: r.size ?? 0 }); } }} />
        <div className="modal-buttons"><button className="btn-plain" onClick={() => void closeP1()}>{t("cm.close")}</button></div>
      </FloatingWindow>);
  }

  return (
    <FloatingWindow title={t("ms.freeTitle")} onClose={close} className="ms-float">
      {deviceSwitch}
      <p className="muted small">{both ? t("gs.bothIntro", { dir: setup?.manual_dir ?? "_manual" })
        : t("ms.freeIntro", { dir: setup?.manual_dir ?? "_manual" })}</p>
      {both && (
        <div className={p1Ready || (p1 && P1_BUSY.includes(p1.state)) ? "small" : "ms-warn small"}>
          <b>{t("gs.devP1")}:</b> {!p1 ? t("app.loading")
            : p1.state === "disconnected" ? t("gs.bothP1Off")
              : !p1.tara ? t("gs.bothP1NoTara")
                : P1_BUSY.includes(p1.state) ? t("gs.bothP1Running", { m: (p1.run?.length_m ?? 0).toFixed(1) })
                  : t("gs.bothP1Ready", { serial: p1.device?.serial ?? "?" })}
          {p1?.head && p1.state !== "disconnected" && <span className="muted"> · {t("gs.bothHead", { head: t(`gs.head.${p1.head}`) })}</span>}
          {p1?.simulated && <span className="gs-badge"> {t("gs.simulated")}</span>}
        </div>)}
      {!setup && !err && <p className="muted">{t("app.loading")}</p>}
      {setup && (
        <div className="ms-form">
          <label>{t("ms.box")}</label>
          <div className="ms-row">
            {noBox ? <span className="ms-warn">{setup.box_error ? errMsg(setup.box_error) : t("ms.noBox")}</span> : (
              <select value={box} onChange={(e) => { setBox(e.target.value); }} disabled={!!busy}>
                {setup.boxes.map((b) => <option key={b.name} value={b.name}>{b.name} – {b.product} ({t("ms.serial")} {b.serial})</option>)}
              </select>)}
            <button className="btn-plain" title={t("ms.rescan")} onClick={() => void load()} disabled={!!busy}>↻</button>
          </div>
          <label>{t("ms.sensor")}</label>
          {setup.sensors.length ? (
            <select value={sensor} onChange={(e) => { setSensor(e.target.value); }} disabled={!!busy}
              title={sens ? `${sens.title} – ${t("ms.calibrated")} ${sens.date}` : undefined}>
              {setup.sensors.map((x) => <option key={x.key} value={x.key}>
                {headLabel(x.head)} · {t(x.axes === 2 ? "ms.axes2" : "ms.axes1")} · {x.connector}</option>)}
            </select>) : <span className="ms-warn">{t("ms.noSensor")}</span>}
          {!both && (<>
            <label>{t("ms.folder")}</label>
            <div className="ms-row jr-seg">
              {(["dty", "aty"] as const).map((k) => (
                <button key={k} className={kind === k ? "on" : ""} disabled={!!busy} onClick={() => setKind(k)}>{k.toUpperCase()}</button>))}
            </div>

            <SecondFields sensors={setup.sensors} main={sens} second={second} setSecond={(v) => { setSecond(v); }}
              distance={distance} setDistance={setDistance} busy={!!busy} />
          </>)}

          <div className="ms-step">
            <button className="btn-plain" disabled={!box || !sens || !!busy || !setup.can_write} onClick={doZero}>
              {busy === "zero" ? t("ms.zeroBusy") : t(zero ? "ms.zeroAgain" : "ms.zero")}</button>
            <ZeroInfo zero={zero} />
          </div>

          <label>{t("ms.name")}</label>
          <div className="ms-row"><input type="text" className="ms-name" value={name} disabled={!!busy} maxLength={60}
            onChange={(e) => setName(e.target.value)} /> <span className="muted small">{t("ms.nameHint")}</span></div>
          <label>{t("ms.speed")}</label>
          <div className="ms-row"><input type="text" inputMode="decimal" value={speed} disabled={!!busy}
            onChange={(e) => setSpeed(e.target.value)} /> <span>m/min</span>
            {both && <span className="muted small">{t("gs.bothSpeedHint")}</span>}</div>
          <label>{t("ms.length")}</label>
          <div className="ms-row"><input type="text" inputMode="decimal" value={length} disabled={!!busy}
            onChange={(e) => setLength(e.target.value)} /> <span>m</span></div>
        </div>
      )}
      {!setup?.can_write && setup && <p className="ms-warn">{t("tl.writeNeeded")}</p>}
      {busy === "measure" && (
        <div className="imp-progress" role="status" aria-live="polite">
          <div className={"imp-bar" + (job && job.total > 0 ? "" : " indet")} role="progressbar" aria-valuemin={0}
            aria-valuemax={100} aria-valuenow={job && job.total > 0 ? pct : undefined}>
            <div className="imp-fill" style={job && job.total > 0 ? { width: `${Math.max(pct, 3)}%` } : undefined} />
          </div>
          <div className="imp-lines small"><span><b>{job && job.total > 0 ? `${pct} %` : ""}</b> {t("ms.measuring", { trial: name.trim() })}</span></div>
        </div>
      )}
      {result && (
        <div className="rq-ok">
          <b>{t("ms.saved")}</b> {result.file} – {result.points.toLocaleString("de-CH")} {t("ms.points")} · {result.rate.toFixed(1)} Hz
          <div className="small">{result.axes.map((a) => `${a.axis.toUpperCase()} Ø ${a.mean_um.toFixed(0)} µm`).join("   ")} · {t("ms.opened")}</div>
          <PairResult pair={result.pair} second={result.second} />
        </div>
      )}
      {both && result && busy === "measure" && <div className="small muted">{t("gs.bothWaitP1")}</div>}
      {both && result && p1Res && (
        <div className={p1Res.evaluation?.ok ? "rq-ok" : "ms-ask"}>
          <b>{t(p1Res.evaluation?.ok ? "gs.resOk" : "gs.resBad")}</b> {p1Res.file}
          <div className="small">{p1Res.length_m_live.toFixed(1)} m · {(p1Res.fixed_speed_m_min ?? 0).toFixed(0)} m/min ({t("gs.speedFixedShort")})
            {" · "}{t("gs.speedCompare", { v: p1Res.measured_speed_m_min != null ? p1Res.measured_speed_m_min.toFixed(0) : "–",
              p: p1Res.measured_ratio != null ? Math.round(p1Res.measured_ratio * 100) : "–" })}</div>
          {p1Flags.length > 0 && <div className="small ms-warn">{p1Flags
            .map((f) => t(`gs.flag.${f}`) === `gs.flag.${f}` ? f : t(`gs.flag.${f}`)).join(" · ")}</div>}
          <div className="modal-buttons">
            <button className="btn-plain" onClick={() => open(result.series_id, result.file, result.size)}>{t("gs.bothOpenSens")}</button>
            <button className="btn-plain" disabled={p1Res.series_id == null}
              onClick={() => open(p1Res.series_id, p1Res.file, p1Res.size)}>{t("gs.bothOpenP1")}</button>
          </div>
        </div>
      )}
      {err && <div className="login-error">{err}</div>}
      <div className="modal-buttons">
        {busy === "measure" && <button className="btn-plain" onClick={cancel}>{t("ms.cancel")}</button>}
        <button className="btn-plain" onClick={close}>{t("cm.close")}</button>
        <button className="btn-green" disabled={!ready} onClick={() => void doMeasure()}>
          {both ? t("gs.bothMeasure", { name: name.trim() || "…" }) : t("ms.measure", { trial: name.trim() || "…" })}</button>
      </div>
    </FloatingWindow>
  );
}
