import { useEffect, useMemo, useRef, useState } from "react";
import { request, ApiError } from "../api";
import { useI18n } from "../i18n";
import { Plot } from "../components/YarnScopeView";
import { Modal } from "../components/SeriesTools";
import { useKeptZero, ZeroInfo, serverZero, type Kept, type Zero } from "../components/SensorMeasure";

/* YarnScope Live (Nutzerwunsch 2026-11-23; desktop ui/widgets/sensor_live_window.py): continuous measurement with a
   small dashboard - start / stop by hand, every 30 m knots/m + CV per sensor and, with a second sensor + the distance,
   the measured speed. Optionally saved to the _manual folder while it runs. Server: backend/app/sensor_live_api.py on
   ui/yarnscope/sensor_live.py (desktop repo); the server talks to the box, so it must run on the laptop with the box.
   Bookmarks (Nutzerwunsch 2026-11-24): "Merken" keeps the last N m (default 100) on the server, no input while tuning;
   on a bookmark "Versuch anlegen" copies a template trial with jet / pressure / OF / speed and, only if ticked, saves
   the bookmark as that trial's TDMS (ui/yarnscope/live_trial.py); "Als Datei" writes it to _manual.
   Sensoptic + Garnsensor P1 side by side (Nutzerwunsch 2026-12-11): one box sensor and the P1 (USB) at the same time; the
   P1 measures its own speed, the box sensor uses the typed speed or the P1's. Paired tiles box | P1 | difference for
   knots/m and CV (window averages, no knot-by-knot comparison), difference chart, P1 speed. Rows are completed by the
   slower source later -> the page polls with ver= and replaces changed rows. P1 values are not calibrated yet. */

type Box = { name: string; product: string; serial: string };
type Sensor = { key: string; head: string; connector: string; axes: number; title: string; date: string };
type ErrJson = { code: string; detail: string; vars?: Record<string, string | number> };
type Setup = { can_write: boolean; boxes: Box[]; box_error: ErrJson | null; sensors: Sensor[]; window_m: number;
  window_range: [number, number]; speed_range: [number, number]; manual_dir: string; save_limit_m: number; running: boolean; default_distance_mm?: number;
  zeros?: Kept[]; machines?: { id: number; name: string }[]; p1?: P1Setup };
type P1Setup = { state: string; connected: boolean; tara: boolean; head?: string; simulated?: boolean; uncalibrated?: boolean };
type P1Live = { state: string; simulated: boolean; head: string; meters: number; speed: number | null; valid: number | null;
  started: boolean; no_yarn: boolean; uncalibrated: boolean; error: string | null; file: string | null; save_stopped: boolean };
type SensorRow = { fpm: number | null; cv: number | null; mean_um: number | null;
  /** thickness minus the empty value (2026-11-24): whole window, open (bulky) parts, knots - null without an empty value */
  d_um?: number | null; d_bulk?: number | null; d_knot?: number | null };
type Row = { i: number; from_m: number; to_m: number; t: number; sensors: (SensorRow | null)[]; corr?: number | null;
  delay_ms?: number | null; speed?: number | null; distance_from_speed_mm?: number | null;
  /** with the P1 (2026-12-11): its mean speed in this window; v = version of the row (completed later) */
  p1_speed?: number | null; v?: number };
type Bookmark = { id: number; at: string; at_m: number; length_m: number; speed: number | null; sensors: (SensorRow | null)[];
  label: string; trial: { series_id: number; vno: number; trial_id: number } | null; file: string | null };
type View = { state: string; error: ErrJson | null; rows: Row[]; n_rows: number; meters?: number; seconds?: number;
  speed?: number; window_m?: number; rate?: number; sensors?: { head: string; connector: string; axes: number; source?: string }[];
  ver?: number; speed_source?: string; p1?: P1Live | null;
  distance_mm?: number | null; save?: boolean; save_stopped?: boolean; files?: string[]; name?: string; user?: string;
  bookmarks?: Bookmark[]; bookmark_range?: [number, number]; bookmark_m?: number;
  /** a saved run loaded again (2026-11-24): file, when it was measured, exact = rows from its side file */
  loaded?: string; loaded_at?: string | null; exact?: boolean;
  /** pause / change log (2026-11-25) */
  paused?: boolean; pauses?: LivePause[]; machine?: { id: number; name: string } | null; changes?: LiveChange[] };
type LivePause = { at: string; at_m: number; until: string | null };
type LiveChange = { id: number; at: string; at_m: number; note: string;
  items: { key: string; label: string; old: string | null; new: string }[] };
type LField = { key: string; label: string; rd: boolean; rule: string | null; choices: [number, string][] | null };
/** "Air Pressure (bar) 3 → 3.4 · Jet LB-04 · note" (= ui/yarnscope/live_log.summary) */
const changeText = (c: LiveChange) => [...c.items.map((it) => it.old != null && it.old !== "" ? `${it.label} ${it.old} → ${it.new}` : `${it.label} ${it.new}`),
  ...(c.note ? [c.note] : [])].join(" · ");
type SavedRun = { file: string; at: string | null; meters: number | null; sensors: { head: string; connector: string }[] | null;
  window_m: number | null; exact: boolean; n_rows: number | null };
type Recent = { series: number; eid: string; name: string };
type TField = { key: string; label: string; rule: string | null; choices: [number, string][] | null };
type TVal = { na?: boolean; v?: number | string | null; text?: string };
type TSetup = { recent: Recent[]; series?: { id: number; name: string; eid: string }; next_no?: number; default?: number | null;
  trials?: { id: number; vno: number }[]; fields?: TField[]; source?: Record<string, Record<string, TVal>> };
type TResult = { trial_id: number; vno: number; series_id: number; file: string | null; replaced: string | null; tdms_error: string | null };

const PREF = "tripplet.yarnscopeLive";
type Prefs = { box?: string; sensor?: string; second?: string; distance?: string; speed?: string; window?: string;
  save?: boolean; name?: string; kind?: "dty" | "aty"; auto?: boolean; bmLen?: string; bmName?: string; bmSeries?: string;
  machine?: string; span?: string; spanAll?: boolean; src?: "none" | "box" | "p1"; speedSrc?: "fixed" | "p1" };
const loadPrefs = (): Prefs => { try { return JSON.parse(localStorage.getItem(PREF) || "{}"); } catch { return {}; } };
const savePrefs = (p: Prefs) => { try { localStorage.setItem(PREF, JSON.stringify(p)); } catch { /* storage blocked */ } };
const headLabel = (h: string) => { const p = h.split("_"); return p.length >= 3 ? `${p[0]} ${p[1]}-${p[2]}` : h; };
const fmt = (v: number | null | undefined, d = 1) => (v == null ? "–" : v.toFixed(d));
const num = (s: string) => Number(String(s).replace(",", "."));
const COLORS = ["#1d983a", "#2a78d6"];
const DIFF_COLORS = ["#c0392b", "#8e44ad"];
/** difference P1 vs box in % of the box value */
const diffPct = (a: number | null | undefined, b: number | null | undefined) =>
  a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b) || a === 0 ? null : (b - a) / Math.abs(a) * 100;
const fmtPct = (v: number | null) => (v == null ? "–" : `${v > 0 ? "+" : ""}${v.toFixed(1)} %`);
const vlabel = (vno: number) => `V${String(vno).padStart(3, "0")}`;

export default function YarnScopeLive() {
  const { t } = useI18n();
  const prefs = useRef(loadPrefs());
  const [setup, setSetup] = useState<Setup | null>(null);
  const [box, setBox] = useState("");
  const [sensor, setSensor] = useState("");
  const [second, setSecond] = useState(prefs.current.second ?? "");
  const [distance, setDistance] = useState(prefs.current.distance ?? "");
  const [speed, setSpeed] = useState(prefs.current.speed ?? "");
  const [win, setWin] = useState(prefs.current.window ?? "30");
  const [save, setSave] = useState(prefs.current.save ?? true);
  const [name, setName] = useState(prefs.current.name ?? "99999_live");
  const [kind, setKind] = useState<"dty" | "aty">(prefs.current.kind ?? "dty");
  const [auto, setAuto] = useState(prefs.current.auto ?? true);
  // second source (2026-12-11): nothing, a second sensor on the box, or the Garnsensor P1
  const [src, setSrc] = useState<"none" | "box" | "p1">(prefs.current.src ?? (prefs.current.second ? "box" : "none"));
  const [speedSrc, setSpeedSrc] = useState<"fixed" | "p1">(prefs.current.speedSrc ?? "p1");
  const [p1Busy, setP1Busy] = useState("");
  const [p1Sim, setP1Sim] = useState(false);
  const [p1Ports, setP1Ports] = useState<{ port: string }[]>([]);
  const [view, setView] = useState<View | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bmLen, setBmLen] = useState(prefs.current.bmLen ?? "100");
  const [machine, setMachine] = useState(prefs.current.machine ?? "");
  // charts: all data or only the last N m, rolling (Nutzerwunsch 2026-11-26) - per browser, also for loaded runs
  const [spanAll, setSpanAll] = useState(prefs.current.spanAll ?? true);
  const [span, setSpan] = useState(prefs.current.span ?? "300");
  useEffect(() => { prefs.current = { ...prefs.current, span, spanAll }; savePrefs(prefs.current); }, [span, spanAll]);
  const [changeOpen, setChangeOpen] = useState(false);
  const [bmSel, setBmSel] = useState<number | null>(null);
  const [bmMsg, setBmMsg] = useState<string | null>(null);
  const [dlg, setDlg] = useState<{ kind: "trial"; bm: Bookmark | null } | { kind: "file"; bm: Bookmark } | null>(null);
  const [big, setBig] = useState<number | null>(null);      // chart shown at full size (2026-11-24)
  useEffect(() => {
    if (big == null) return;
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") setBig(null); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [big]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const errMsg = (e: ErrJson | unknown): string => {
    const j: ErrJson | null = e instanceof ApiError ? { code: e.code ?? "", detail: e.message, vars: (e.data?.vars as ErrJson["vars"]) }
      : e && typeof e === "object" && "code" in e ? (e as ErrJson) : null;
    if (!j) return String(e);
    for (const k of [`yl.err.${j.code}`, `ms.err.${j.code}`]) {
      const v = t(k, { detail: j.detail, ...(j.vars ?? {}) });
      if (v !== k) return v;
    }
    return j.detail;
  };

  const loadSetup = async () => {
    try {
      const s = await request<Setup>("GET", "/api/yarnscope-live/setup");
      if (!alive.current) return;
      setSetup(s);
      if (prefs.current.distance == null && s.default_distance_mm) setDistance(String(s.default_distance_mm));
      setBox((cur) => cur && s.boxes.some((b) => b.name === cur) ? cur : (s.boxes.find((b) => b.name === prefs.current.box) ?? s.boxes[0])?.name ?? "");
      setSensor((cur) => cur && s.sensors.some((x) => x.key === cur) ? cur : (s.sensors.find((x) => x.key === prefs.current.sensor) ?? s.sensors[0])?.key ?? "");
    } catch (e) { if (alive.current) setErr(errMsg(e)); }
  };
  useEffect(() => { void loadSetup(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const loadP1 = async () => {
    try {
      const g = await request<{ simulation: boolean; ports?: { port: string }[] }>("GET", "/api/garnsensor/status");
      if (alive.current) { setP1Sim(!!g.simulation); setP1Ports(g.ports ?? []); }
    } catch { /* no P1 package */ }
  };
  useEffect(() => { if (src === "p1") void loadP1(); }, [src]);
  /** connect / tara of the P1 right here (the same calls as the P1 panel of the measure window) */
  const p1Call = async (what: "connect" | "sim" | "tara") => {
    setP1Busy(what); setErr(null);
    try {
      let head: string | null = null;
      try { head = localStorage.getItem("tripplet.garnsensor.head"); } catch { /* storage blocked */ }
      if (what === "tara") await request("POST", "/api/garnsensor/tara");
      else await request("POST", "/api/garnsensor/connect", { simulate: what === "sim", port: null, sim_yarn: true,
        sim_speed: num(speed) || 600, head });
      await loadSetup();
    } catch (e) { setErr(errMsg(e)); } finally { if (alive.current) setP1Busy(""); }
  };

  // poll the running session (also one started from another tab / by the desktop of the same server)
  const running = view?.state === "running" || view?.state === "stopping";
  const nRows = useRef(0);
  const verRef = useRef<number | null>(null);
  const loadedRef = useRef(false);          // a saved run is shown: the live polling stays out of it
  const [loadOpen, setLoadOpen] = useState(false);
  const showLoaded = (v: View) => {
    loadedRef.current = true;
    setView(v); setRows(v.rows); nRows.current = v.rows.length; setBig(null); setBmMsg(null); setLoadOpen(false);
  };
  const backToLive = () => { loadedRef.current = false; setView(null); setRows([]); nRows.current = 0; verRef.current = null; };
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      if (loadedRef.current) return;
      try {
        const vq = verRef.current != null ? `&ver=${verRef.current}` : "";
        const v = await request<View>("GET", `/api/yarnscope-live/state?since=${nRows.current}${vq}`);
        if (stop || !alive.current) return;
        if (v.state === "none") { setView(null); return; }
        setView(v);
        if (v.ver != null) verRef.current = v.ver;
        if (v.rows.length) {
          setRows((cur) => {
            // rows of two sources are completed later (2026-12-11): replace a known row, append a new one
            const byI = new Map(v.rows.map((r) => [r.i, r]));
            const next = cur.map((r) => byI.get(r.i) ?? r);
            const known = new Set(cur.map((r) => r.i));
            next.push(...v.rows.filter((r) => !known.has(r.i)));
            next.sort((a, b) => a.i - b.i);
            nRows.current = next.length ? next[next.length - 1].i + 1 : 0;
            return next;
          });
        }
      } catch { /* next tick */ }
    };
    void tick();
    const id = window.setInterval(() => void tick(), running || busy ? 1000 : 5000);
    return () => { stop = true; window.clearInterval(id); };
  }, [running, busy]);

  const sens = setup?.sensors.find((x) => x.key === sensor);
  const others = (setup?.sensors ?? []).filter((x) => sens && x.connector !== sens.connector && x.head !== sens.head);
  const useP1 = src === "p1";
  const sec = !useP1 && src === "box" && others.some((x) => x.key === second) ? second : "";
  const autoOn = !useP1 && auto && !!sec && num(distance) > 0;       // TrippleT measures the speed itself
  const p1Speed = useP1 && speedSrc === "p1";                         // box sensor placed with the P1's speed
  const p1 = setup?.p1;
  const p1Ready = !!p1?.connected && !!p1?.tara;
  // empty value before the start (2026-11-24) - the same remembered value as the measure window
  const [zero, storeZero] = useKeptZero(setup?.zeros, box, sens as never, setup?.sensors.find((x) => x.key === sec) as never);
  const [zeroBusy, setZeroBusy] = useState(false);
  const doZero = async () => {
    setZeroBusy(true); setErr(null);
    try { storeZero(await request<Zero>("POST", "/api/yarnscope-live/zero", { box, sensor, second: sec || undefined })); }
    catch (e) { setErr(errMsg(e)); } finally { setZeroBusy(false); }
  };

  const start = async () => {
    loadedRef.current = false;
    if (!setup) return;
    const [lo, hi] = setup.speed_range;
    if (!autoOn && !p1Speed && !(num(speed) >= lo && num(speed) <= hi)) { setErr(t("ms.err.bad_speed", { lo, hi })); return; }
    if (useP1 && !p1Ready) { setErr(t("yl.err.p1_not_ready")); return; }
    const zNow = zero ?? await serverZero("/api/yarnscope-live/setup", box, sens, setup.sensors.find((x) => x.key === sec));
    if (!zNow && !window.confirm(t("yl.noZeroAsk"))) return;
    prefs.current = { ...prefs.current, box, sensor, second, distance, speed, window: win, save, name, kind, auto, machine, src, speedSrc };
    savePrefs(prefs.current);
    setBusy(true); setErr(null);
    try {
      const v = await request<View>("POST", "/api/yarnscope-live/start", { box, sensor, second: sec || undefined,
        speed: autoOn || p1Speed ? undefined : num(speed), auto_speed: autoOn, distance: sec && num(distance) > 0 ? num(distance) : undefined,
        window: num(win) || 30, save, name: name.trim(), kind, machine_id: machine ? Number(machine) : undefined,
        p1: useP1, speed_source: useP1 ? speedSrc : undefined });
      nRows.current = 0;
      verRef.current = null;
      setRows([]);
      setView(v);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const bookmarks = view?.bookmarks ?? [];
  const refresh = async () => {
    try { const v = await request<View>("GET", `/api/yarnscope-live/state?since=${nRows.current}`); if (alive.current && v.state !== "none") setView(v); } catch { /* next tick */ }
  };
  const mark = async () => {
    prefs.current = { ...prefs.current, bmLen };
    savePrefs(prefs.current);
    setErr(null);
    try {
      const b = await request<Bookmark>("POST", "/api/yarnscope-live/bookmark", { length: num(bmLen) || undefined });
      setBmMsg(t("yl.marked", { id: b.id, len: b.length_m.toFixed(0) }));
      setBmSel(b.id);
      await refresh();
    } catch (e) { setErr(errMsg(e)); }
  };
  const unmark = async (b: Bookmark) => {
    try { await request("DELETE", `/api/yarnscope-live/bookmark/${b.id}`); if (bmSel === b.id) setBmSel(null); await refresh(); }
    catch (e) { setErr(errMsg(e)); }
  };
  const pauseIt = async (on: boolean) => {
    try { setView(await request<View>("POST", on ? "/api/yarnscope-live/pause" : "/api/yarnscope-live/resume")); await refresh(); }
    catch (e) { setErr(errMsg(e)); }
  };
  const delChange = async (c: LiveChange) => {
    try { await request("DELETE", `/api/yarnscope-live/change/${c.id}`); await refresh(); } catch (e) { setErr(errMsg(e)); }
  };
  const stopIt = async () => {
    setBusy(true);
    try { setView(await request<View>("POST", "/api/yarnscope-live/stop")); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  const two = (view?.sensors?.length ?? 0) > 1;
  const hasP1 = (view?.sensors ?? []).some((x) => x.source === "p1");
  const pair = two && !hasP1;                 // two sensors on the box: delay, match, measured speed
  const last = rows[rows.length - 1];
  /** newest values of sensor i (with the P1 the two sources finish a window at different times) */
  const lastOf = (i: number): SensorRow | null => {
    for (let k = rows.length - 1; k >= 0; k--) { const v = rows[k].sensors[i]; if (v) return v; }
    return null;
  };
  const lastFull = useMemo(() => [...rows].reverse().find((r) => r.sensors.length > 1 && r.sensors.every(Boolean)) ?? null, [rows]);
  const spanM = Math.max(10, num(span) || 300);
  const endM = last?.to_m ?? 0;
  const fromM = spanAll ? -Infinity : endM - spanM;
  const crows = spanAll ? rows : rows.filter((r) => r.to_m >= fromM);
  const x = crows.map((r) => r.to_m);
  // full-size chart: the change texts next to the triangles
  const changeLabels = (view?.changes ?? []).filter((c) => c.at_m >= fromM).map((c, k) => ({ x: c.at_m, y: 0.93 - (k % 3) * 0.08,
    yref: "paper", text: changeText(c).length > 40 ? changeText(c).slice(0, 39) + "…" : changeText(c), showarrow: false,
    font: { size: 11, color: "#2a78d6" }, xanchor: "left", bgcolor: "rgba(255,255,255,0.75)", hovertext: changeText(c) }));
  const charts = useMemo(() => {
    const rows = crows;
    const inSpan = (m: number) => m >= fromM;
    const line = (y: (number | null | undefined)[], i: number, nm: string) =>
      ({ type: "scatter", mode: "lines+markers", x, y, name: nm, line: { color: COLORS[i], width: 2 }, marker: { size: 5 } });
    // y axis with a MINIMUM span around the values, so 0.5 knots more does not look like a jump (user 2026-11-23):
    // knots/m at least +-10 % of the mean, CV at least 0..40 %, speed at least +-3 %
    const range = (vals: (number | null | undefined)[], rel: number, floor?: [number, number]): [number, number] | undefined => {
      const v = vals.filter((x): x is number => x != null && Number.isFinite(x));
      if (!v.length) return floor;
      let lo = Math.min(...v), hi = Math.max(...v);
      if (floor) { lo = Math.min(lo, floor[0]); hi = Math.max(hi, floor[1]); }
      const mid = (lo + hi) / 2, half = Math.max((hi - lo) / 2 * 1.15, Math.abs(v.reduce((a, b) => a + b, 0) / v.length) * rel);
      return [floor ? Math.max(floor[0], mid - half) : mid - half, mid + half];
    };
    // difference chart: symmetric around 0, at least +-10 %
    const symRange = (vals: (number | null)[]): [number, number] => {
      const m = Math.max(10, ...vals.filter((x): x is number => x != null && Number.isFinite(x)).map((x) => Math.abs(x) * 1.15));
      return [-m, m];
    };
    const vline = (xv: number, color: string, dash: string) => ({ type: "line", x0: xv, x1: xv, yref: "paper", y0: 0, y1: 1,
      line: { color, width: 2, dash } });
    const bms = (view?.bookmarks ?? []).filter((b) => inSpan(b.at_m));
    const chs = (view?.changes ?? []).filter((c) => inSpan(c.at_m));
    const pzs = (view?.pauses ?? []).filter((pz) => inSpan(pz.at_m));
    const shapes = [...bms.map((b) => vline(b.at_m, "#e0a100", "dot")),
      ...chs.map((c) => ({ ...vline(c.at_m, "rgba(42,120,214,0.35)", "dot"), line: { color: "rgba(42,120,214,0.35)", width: 1, dash: "dot" } })),
      ...pzs.map((pz) => vline(pz.at_m, "#999999", "dash"))];
    const notes = [...bms.map((b) => ({ x: b.at_m, y: 1, yref: "paper", text: `📌${b.id}`, showarrow: false,
      font: { size: 10 }, yanchor: "bottom" })),
      // a setting was changed: small triangle at the top (Nutzerwunsch 2026-11-26), the text on hover
      ...chs.map((c) => ({ x: c.at_m, y: 1, yref: "paper", text: "▼", showarrow: false, yanchor: "top",
        font: { size: 13, color: "#2a78d6" }, hovertext: changeText(c), captureevents: true })),
      ...pzs.map((pz) => ({ x: pz.at_m, y: 0.02, yref: "paper", text: "⏸", showarrow: false, font: { size: 11 },
        yanchor: "bottom" }))];
    const lay = (title: string, yr?: [number, number]) => ({ margin: { l: 46, r: 8, t: 30, b: 34 },
      title: { text: title, font: { size: 12 }, y: 0.97 }, showlegend: two, legend: { orientation: "h", y: -0.28, font: { size: 10 } },
      xaxis: { title: { text: "m", standoff: 2 }, ...(spanAll ? {} : { range: [Math.max(0, endM - spanM), endM] }) }, yaxis: yr ? { range: yr } : {}, shapes, annotations: notes });
    const names = (view?.sensors ?? []).map((s) => `${headLabel(s.head)} ${s.connector}`);
    const fpm = rows.flatMap((r) => r.sensors.map((s) => s?.fpm));
    const cv = rows.flatMap((r) => r.sensors.map((s) => s?.cv));
    const sp = rows.map((r) => (hasP1 ? r.p1_speed : r.speed) ?? null);
    const dF = rows.map((r) => diffPct(r.sensors[0]?.fpm, r.sensors[1]?.fpm));
    const dC = rows.map((r) => diffPct(r.sensors[0]?.cv, r.sensors[1]?.cv));
    const dv = rows.flatMap((r) => r.sensors.flatMap((s) => [s?.d_bulk, s?.d_knot]));
    const hasD = dv.some((v) => v != null);
    const dline = (y: (number | null | undefined)[], i: number, nm: string, dash: boolean) =>
      ({ ...line(y, i, nm), line: { color: COLORS[i], width: 2, dash: dash ? "dot" : "solid" } });
    return [
      { data: names.map((nm, i) => line(rows.map((r) => r.sensors[i]?.fpm), i, nm)), layout: lay(t("yl.fpm"), range(fpm, 0.10)) },
      { data: names.map((nm, i) => line(rows.map((r) => r.sensors[i]?.cv), i, nm)), layout: lay(t("yl.cv"), range(cv, 0, [0, 40])) },
      // P1 next to the box (2026-12-11): difference P1 vs box in % (knots/m, CV) around a zero line
      ...(hasP1 ? [{ data: [{ ...line(dF, 0, t("yl.diffFpm")), line: { color: DIFF_COLORS[0], width: 2 } },
        { ...line(dC, 1, t("yl.diffCv")), line: { color: DIFF_COLORS[1], width: 2, dash: "dot" } }],
        layout: { ...lay(t("yl.diffTitle"), symRange([...dF, ...dC])), showlegend: true,
          shapes: [...shapes, { type: "line", xref: "paper", x0: 0, x1: 1, y0: 0, y1: 0, line: { color: "#999", width: 1 } }] } }] : []),
      ...(two ? [{ data: [{ ...line(sp, hasP1 ? 1 : 0, hasP1 ? "P1 m/min" : "m/min") }],
        layout: { ...lay(hasP1 ? t("yl.p1SpeedTitle") : t("yl.speed"), range(sp, 0.03)), showlegend: false } }] : []),
      // thickness: open (bulky) parts solid, knots dotted, per sensor (2026-11-24)
      ...(hasD ? [{ data: names.flatMap((nm, i) => [dline(rows.map((r) => r.sensors[i]?.d_bulk), i, `${nm} ${t("yl.bulk")}`, false),
        dline(rows.map((r) => r.sensors[i]?.d_knot), i, `${nm} ${t("yl.knot")}`, true)]),
        layout: { ...lay(`${t("yl.thick")} µm`, range(dv, 0.05)), showlegend: true } }] : []),
    ];
  }, [rows, view?.sensors, view?.bookmarks, view?.changes, view?.pauses, two, hasP1, t, spanAll, spanM]); // eslint-disable-line react-hooks/exhaustive-deps

  const lock = running || busy;
  return (
    <div className="page yl-page">
      <div className="page-head"><h1>{t("nav./tools/yarnscope-live")}</h1>
        <button className="btn-plain" disabled={running} onClick={() => setLoadOpen(true)}>{t("yl.loadBtn")}</button></div>
      {view?.state === "loaded" && (
        <div className="yl-loaded">
          <span>{t("yl.loadedBanner", { file: view.loaded ?? "", at: (view.loaded_at ?? "").replace("T", " ").slice(0, 16) })}
            {!view.exact && <span className="muted small"> · {t("yl.loadedRebuilt")}</span>}</span>
          <button className="btn-plain" onClick={backToLive}>{t("yl.backLive")}</button>
        </div>)}
      {loadOpen && <LoadDialog kind={kind} errMsg={errMsg} onClose={() => setLoadOpen(false)} onLoaded={showLoaded} />}
      {changeOpen && view && <ChangeDialog view={view} machines={setup?.machines ?? []} errMsg={errMsg} onClose={() => setChangeOpen(false)}
        onDone={() => { setChangeOpen(false); void refresh(); }} />}
      <p className="muted">{t("yl.info")}</p>
      <div className="yl-grid">
        <div className="card yl-form">
          {!setup && !err && <p className="muted">{t("app.loading")}</p>}
          {setup && (<div className="ms-form">
            <label>{t("ms.box")}</label>
            <div className="ms-row">
              {!setup.boxes.length ? <span className="ms-warn">{setup.box_error ? errMsg(setup.box_error) : t("ms.noBox")}</span> : (
                <select value={box} onChange={(e) => setBox(e.target.value)} disabled={lock}>
                  {setup.boxes.map((b) => <option key={b.name} value={b.name}>{b.name} – {b.product} ({t("ms.serial")} {b.serial})</option>)}
                </select>)}
              <button className="btn-plain" title={t("ms.rescan")} onClick={() => void loadSetup()} disabled={lock}>↻</button>
            </div>
            <label>{t("ms.sensor")}</label>
            <select value={sensor} onChange={(e) => setSensor(e.target.value)} disabled={lock}>
              {setup.sensors.map((s) => <option key={s.key} value={s.key}>{headLabel(s.head)} · {t(s.axes === 2 ? "ms.axes2" : "ms.axes1")} · {s.connector}</option>)}
            </select>
            <label>{t("yl.source2")}</label>
            <select value={src} disabled={lock} aria-label={t("yl.source2")}
              onChange={(e) => setSrc(e.target.value as "none" | "box" | "p1")}>
              {(["none", "box", "p1"] as const).map((k) => <option key={k} value={k}>{t(`yl.src.${k}`)}</option>)}
            </select>
            {src === "box" && (<><label>{t("ms.second")}</label>
              <select value={sec} onChange={(e) => setSecond(e.target.value)} disabled={lock || !others.length}>
                <option value="">{t("ms.secondNone")}</option>
                {others.map((s) => <option key={s.key} value={s.key}>{headLabel(s.head)} · {t(s.axes === 2 ? "ms.axes2" : "ms.axes1")} · {s.connector}</option>)}
              </select></>)}
            {useP1 && (<><label>Garnsensor P1</label>
              <div className="yl-p1box">
                <div className="small">
                  {p1Ready ? <b className="yl-ok">✓ {t("yl.p1Ready", { head: p1?.head ?? "" })}</b>
                    : p1?.connected ? <span className="ms-warn">{t("yl.p1NoTara")}</span>
                    : <span className="ms-warn">{p1?.state === "unavailable" ? t("yl.p1Unavailable") : t("yl.p1NotConnected")}</span>}
                  {p1?.simulated && <span className="muted"> · {t("yl.p1Sim")}</span>}
                  {p1?.uncalibrated && <span className="yl-uncal" title={t("yl.uncalTip")}> {t("yl.uncal")}</span>}
                </div>
                {!lock && setup.can_write && p1?.state !== "unavailable" && (<div className="ms-row">
                  {!p1?.connected && <button className="btn-plain" disabled={!!p1Busy || !p1Ports.length}
                    title={p1Ports.length ? "" : t("yl.p1NoPort")} onClick={() => void p1Call("connect")}>
                    {p1Busy === "connect" ? t("gs.connecting") : t("gs.connect")}</button>}
                  {!p1?.connected && p1Sim && <button className="btn-plain" disabled={!!p1Busy} onClick={() => void p1Call("sim")}>
                    {t("gs.simConnect")}</button>}
                  {p1?.connected && <button className="btn-plain" disabled={!!p1Busy} title={t("yl.p1TaraTip")}
                    onClick={() => void p1Call("tara")}>{p1Busy === "tara" ? "…" : t(p1?.tara ? "yl.p1TaraAgain" : "yl.p1Tara")}</button>}
                  <button className="btn-plain" title={t("ms.rescan")} disabled={!!p1Busy} onClick={() => { void loadSetup(); void loadP1(); }}>↻</button>
                </div>)}
              </div>
              <label>{t("yl.boxSpeed")}</label>
              <div>
                <span className="jr-seg" role="group" aria-label={t("yl.boxSpeed")}>
                  {(["p1", "fixed"] as const).map((k) => (
                    <button key={k} className={speedSrc === k ? "on" : ""} aria-pressed={speedSrc === k} disabled={lock}
                      onClick={() => setSpeedSrc(k)}>{t(`yl.speedSrc.${k}`)}</button>))}
                </span>
                <div className="muted small">{t(`yl.speedSrcHint.${speedSrc}`)}</div>
              </div></>)}
            {sec && (<><label>{t("ms.distance")}</label>
              <div className="ms-row"><input type="text" inputMode="decimal" value={distance} disabled={lock} placeholder="–"
                onChange={(e) => setDistance(e.target.value)} /> <span>mm</span></div></>)}
            {sec && num(distance) > 0 && (<><label>{t("yl.auto")}</label>
              <div className="ms-row"><input type="checkbox" checked={auto} disabled={lock} onChange={(e) => setAuto(e.target.checked)} />
                <span className="muted small">{t("yl.autoHint")}</span></div></>)}
            <label>{t("ms.speed")}</label>
            <div className="ms-row"><input type="text" inputMode="decimal" value={autoOn || p1Speed ? "" : speed}
              placeholder={autoOn ? t("yl.autoPh") : p1Speed ? t("yl.p1SpeedPh") : ""}
              disabled={lock || autoOn || p1Speed} onChange={(e) => setSpeed(e.target.value)} /> <span>m/min</span></div>
            <label>{t("yl.window")}</label>
            <div className="ms-row"><input type="text" inputMode="decimal" value={win} disabled={lock} onChange={(e) => setWin(e.target.value)} /> <span>m</span></div>
            <label>{t("yl.save")}</label>
            <div className="ms-row"><input type="checkbox" checked={save} disabled={lock} onChange={(e) => setSave(e.target.checked)} />
              {save && <><input type="text" className="ms-name" value={name} disabled={lock} maxLength={60} onChange={(e) => setName(e.target.value)} />
                <span className="jr-seg">{(["dty", "aty"] as const).map((k) => <button key={k} className={kind === k ? "on" : ""} disabled={lock} onClick={() => setKind(k)}>{k.toUpperCase()}</button>)}</span></>}
            </div>
            <label>{t("yl.machine")}</label>
            <select value={machine} disabled={lock} onChange={(e) => setMachine(e.target.value)} title={t("yl.machineHint")}>
              <option value="">{t("yl.machineNone")}</option>
              {(setup.machines ?? []).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </div>)}
          {save && setup && <p className="muted small">{t("yl.saveHint", { dir: setup.manual_dir, max: setup.save_limit_m })}</p>}
          {setup && (<div className="ms-step">
            <button className="btn-plain" disabled={!box || !sens || lock || zeroBusy || !setup.can_write} onClick={() => void doZero()}>
              {zeroBusy ? t("ms.zeroBusy") : t(zero ? "ms.zeroAgain" : "ms.zero")}</button>
            <ZeroInfo zero={zero} />
          </div>)}
          <div className="modal-buttons">
            {!running ? <button className="btn-green" disabled={!setup?.can_write || !box || !sens || busy || (useP1 && !p1Ready)} onClick={() => void start()}>▶ {t("yl.start")}</button>
              : <>
                <button className="btn-plain" disabled={busy || view?.state === "stopping"} onClick={() => void pauseIt(!view?.paused)}>
                  {view?.paused ? `▶ ${t("yl.resume")}` : `⏸ ${t("yl.pause")}`}</button>
                <button className="btn-red" disabled={busy || view?.state === "stopping"} onClick={() => void stopIt()}>■ {t("yl.stop")}</button>
              </>}
          </div>
          {setup && !setup.can_write && <p className="ms-warn">{t("tl.writeNeeded")}</p>}
          {err && <div className="login-error">{err}</div>}
          {view?.error && <div className="login-error">{errMsg(view.error)}</div>}
        </div>

        <div className="yl-dash">
          <div className="yl-status small">
            {view ? <>
              <b>{t(`yl.state.${view.state}`)}</b>{view.paused && <b className="yl-paused"> · ⏸ {t("yl.pausedState")}</b>}
              {" · "}{fmt(view.meters, 0)} m · {fmt(view.seconds, 0)} s · {fmt(view.rate, 1)} Hz
              {view.machine && <> · {view.machine.name}</>}
              {view.user ? ` · ${view.user}` : ""}
              {view.save_stopped && <span className="ms-warn"> · {t("yl.saveStopped")}</span>}
              {!!view.files?.length && <div>{t("yl.saved", { files: view.files.join(", ") })}</div>}
            </> : <span className="muted">{t("yl.idle")}</span>}
          </div>
          {hasP1 && view?.p1 && (
            <div className="yl-p1status small">
              <b>P1</b> · {t(`yl.p1State.${view.p1.state}`)} · {fmt(view.p1.meters, 0)} m
              {view.p1.speed != null && <> · {fmt(view.p1.speed, 1)} m/min</>}
              {view.p1.valid != null && <> · {t("yl.p1Valid", { p: Math.round(view.p1.valid * 100) })}</>}
              {view.p1.no_yarn && <span className="ms-warn"> · {t("yl.p1NoYarn")}</span>}
              {view.state === "running" && !view.p1.started && <span className="muted"> · {t("yl.p1Waiting")}</span>}
              {view.p1.simulated && <span className="muted"> · {t("yl.p1Sim")}</span>}
              {view.p1.uncalibrated && <span className="yl-uncal" title={t("yl.uncalTip")}> {t("yl.uncal")}</span>}
              {view.p1.error && <span className="ms-warn"> · {view.p1.error}</span>}
            </div>)}
          {hasP1 && (<div className="yl-tiles">
            {(["fpm", "cv"] as const).map((key) => {
              const a = lastFull?.sensors[0]?.[key], b = lastFull?.sensors[1]?.[key];
              const s0 = view?.sensors?.[0];
              return (
                <div key={key} className="yl-tile yl-cmp">
                  <div className="yl-tile-h">{key === "fpm" ? t("yl.fpm") : t("yl.cv")}{lastFull ? ` · ${lastFull.from_m}–${lastFull.to_m} m` : ""}</div>
                  <div className="yl-cmp-row">
                    <div style={{ borderColor: COLORS[0] }}><span className="small">{s0 ? headLabel(s0.head) : ""}</span>
                      <b>{fmt(a, 1)}</b></div>
                    <div style={{ borderColor: COLORS[1] }}><span className="small">P1</span><b>{fmt(b, 1)}</b></div>
                    <div className="yl-cmp-d"><span className="small">Δ</span><b>{fmtPct(diffPct(a, b))}</b></div>
                  </div>
                  <div className="small muted">{key === "fpm" ? t("yl.fpmUnit") : "%"}</div>
                </div>);
            })}
            <div className="yl-tile" style={{ borderColor: COLORS[1] }}>
              <div className="yl-tile-h">{t("yl.p1SpeedTitle")}</div>
              <div className="yl-big">{fmt(view?.p1?.speed ?? last?.p1_speed ?? null, 1)}<span> m/min</span></div>
              <div className="small muted">{view?.speed_source === "p1" ? t("yl.speedSrcUsed.p1") : t("yl.speedSrcUsed.fixed", { v: fmt(view?.speed, 0) })}</div>
            </div>
          </div>)}
          <div className="yl-tiles">
            {(view?.sensors ?? []).map((s, i) => hasP1 ? [
              <div key={s.connector + "d"} className="yl-tile" style={{ borderColor: COLORS[i] }} title={t("yl.thickNote")}>
                <div className="yl-tile-h">{headLabel(s.head)} · {s.connector} · {t(s.source === "p1" ? "yl.diam" : "yl.thick")}</div>
                {lastOf(i)?.d_um != null ? (<>
                  <div className="yl-big">{fmt(lastOf(i)!.d_um, 0)}<span> µm</span></div>
                  <div className="small">{t("yl.bulk")} {fmt(lastOf(i)!.d_bulk, 0)} · {t("yl.knot")} {fmt(lastOf(i)!.d_knot, 0)} µm</div>
                </>) : <div className="small muted">{rows.length && s.source !== "p1" ? t("yl.thickNoZero") : "–"}</div>}
              </div>] : [
              <div key={s.connector + "f"} className="yl-tile" style={{ borderColor: COLORS[i] }}>
                <div className="yl-tile-h">{headLabel(s.head)} · {s.connector} · {t("yl.fpm")}</div>
                <div className="yl-big">{fmt(lastOf(i)?.fpm, 1)}<span> {t("yl.fpmUnit")}</span></div>
              </div>,
              // CV is important for the user (2026-11-24): its own card, as large as knots/m
              <div key={s.connector + "c"} className="yl-tile" style={{ borderColor: COLORS[i] }}>
                <div className="yl-tile-h">{headLabel(s.head)} · {s.connector} · {t("yl.cv")}</div>
                <div className="yl-big">{fmt(lastOf(i)?.cv, 1)}<span> %</span></div>
              </div>,
              <div key={s.connector + "d"} className="yl-tile" style={{ borderColor: COLORS[i] }} title={t("yl.thickNote")}>
                <div className="yl-tile-h">{headLabel(s.head)} · {s.connector} · {t("yl.thick")}</div>
                {lastOf(i)?.d_um != null ? (<>
                  <div className="yl-big">{fmt(lastOf(i)!.d_um, 0)}<span> µm</span></div>
                  <div className="small">{t("yl.bulk")} {fmt(lastOf(i)!.d_bulk, 0)} · {t("yl.knot")} {fmt(lastOf(i)!.d_knot, 0)} µm</div>
                </>) : <div className="small muted">{rows.length ? t("yl.thickNoZero") : "–"}</div>}
              </div>])}
            {pair && (<div className="yl-tile">
              <div className="yl-tile-h">{t("yl.speed")}</div>
              <div className="yl-big">{fmt(last?.speed, 1)}<span> m/min</span></div>
              <div className="small muted">{last?.delay_ms != null ? `${t("ms.pairDelay", { ms: last.delay_ms.toFixed(3) })} · ${t("ms.pairCorr", { c: last.corr ?? "–" })}` : t("yl.noMatch")}
                {last?.speed == null && last?.distance_from_speed_mm != null ? ` · ${t("ms.pairDistance", { mm: last.distance_from_speed_mm.toFixed(1) })}` : ""}</div>
            </div>)}
          </div>
          {setup && (
            <div className="yl-marks card">
              <div className="yl-markbar">
                <button className="btn-green" disabled={!setup?.can_write || !(running || view?.state === "done")} onClick={() => void mark()}
                  title={t("yl.markTip")}>📌 {t("yl.mark")}</button>
                <span className="small">{t("yl.markLast")}</span>
                <input type="text" inputMode="decimal" className="yl-marklen" value={bmLen} onChange={(e) => setBmLen(e.target.value)}
                  aria-label={t("yl.markLen")} /> <span className="small">m</span>
                {bmMsg && <span className="small muted">{bmMsg}</span>}
                {/* a trial without a bookmark - never a TDMS (Nutzerwunsch 2026-11-24) */}
                <button className="btn-plain yl-newtrial" disabled={!setup?.can_write} title={t("yl.newTrialTip")}
                  onClick={() => setDlg({ kind: "trial", bm: null })}>{t("yl.newTrial")}</button>
              </div>
              {!bookmarks.length ? <p className="muted small">{t("yl.bmNone")}</p> : (
                <div className="yl-table-wrap"><table className="yl-table yl-bmtable">
                  <thead><tr><th>#</th><th>{t("yl.bmTime")}</th><th>{t("yl.bmAt")}</th><th>{t("yl.bmLen")}</th><th>{t("yl.fpmUnit")}</th>
                    <th>CV %</th>{hasP1 && <><th>P1 {t("yl.fpmUnit")}</th><th>P1 CV %</th></>}<th>m/min</th><th>{t("yl.bmResult")}</th><th /></tr></thead>
                  <tbody>{bookmarks.map((b) => (
                    <tr key={b.id} className={bmSel === b.id ? "on" : ""} onClick={() => setBmSel(b.id)}>
                      <td>📌{b.id}{b.label ? ` ${b.label}` : ""}</td><td>{b.at.slice(11, 16)}</td><td>{fmt(b.at_m, 0)}</td><td>{fmt(b.length_m, 0)} m</td>
                      <td>{fmt(b.sensors[0]?.fpm, 1)}</td><td>{fmt(b.sensors[0]?.cv, 1)}</td>
                      {hasP1 && <><td>{fmt(b.sensors[1]?.fpm, 1)}</td><td>{fmt(b.sensors[1]?.cv, 1)}</td></>}<td>{fmt(b.speed, 1)}</td>
                      <td className="small">{b.trial ? `${b.trial.series_id} ${vlabel(b.trial.vno)}` : ""}{b.file ? ` · ${b.file}` : ""}</td>
                      <td className="yl-bmact">
                        <button className="btn-plain" disabled={!setup?.can_write || view?.state === "loaded"} onClick={(e) => { e.stopPropagation(); setDlg({ kind: "trial", bm: b }); }}>{t("yl.bmTrial")}</button>
                        <button className="btn-plain" disabled={!setup?.can_write || view?.state === "loaded"} onClick={(e) => { e.stopPropagation(); setDlg({ kind: "file", bm: b }); }}>{t("yl.bmFile")}</button>
                        <button className="btn-plain" title={t("yl.bmDelete")} aria-label={t("yl.bmDelete")} disabled={view?.state === "loaded"} onClick={(e) => { e.stopPropagation(); void unmark(b); }}>✕</button>
                      </td></tr>))}</tbody>
                </table></div>)}
            </div>)}
          {view && (
            <div className="yl-log card">
              <div className="yl-markbar">
                <b>{t("yl.log")}</b>
                <button className="btn-plain" disabled={!setup?.can_write || view.state === "loaded" || !(running || view.state === "done")}
                  onClick={() => setChangeOpen(true)}>✎ {t("yl.change")}</button>
                <span className="small muted">{t("yl.logHint")}</span>
              </div>
              {!(view.changes?.length || view.pauses?.length) ? <p className="muted small">{t("yl.logNone")}</p> : (
                <div className="yl-table-wrap"><table className="yl-table yl-logtable"><tbody>
                  {[...(view.changes ?? []).map((c) => ({ at: c.at, m: c.at_m, c, pz: null as LivePause | null })),
                    ...(view.pauses ?? []).map((pz) => ({ at: pz.at, m: pz.at_m, c: null as LiveChange | null, pz }))]
                    .sort((a, b) => a.at.localeCompare(b.at)).map((e, k) => (
                      <tr key={k}><td>{e.at.slice(11, 16)}</td><td>{fmt(e.m, 0)} m</td>
                        <td className={e.c ? "yl-logchange" : "muted"}>{e.c ? changeText(e.c)
                          : t("yl.pauseRow", { from: e.pz!.at.slice(11, 16), to: e.pz!.until ? e.pz!.until.slice(11, 16) : "…" })}</td>
                        <td>{e.c && view.state !== "loaded" && setup?.can_write && (
                          <button className="btn-plain" title={t("yl.changeDelete")} aria-label={t("yl.changeDelete")} onClick={() => void delChange(e.c!)}>✕</button>)}</td>
                      </tr>))}
                </tbody></table></div>)}
            </div>)}
          {rows.length > 0 && (
            <div className="yl-span" role="group" aria-label={t("yl.span")}>
              <span className="small muted">{t("yl.span")}</span>
              <div className="jr-seg">
                <button className={spanAll ? "on" : ""} aria-pressed={spanAll} onClick={() => setSpanAll(true)}>{t("yl.spanAll")}</button>
                <button className={!spanAll ? "on" : ""} aria-pressed={!spanAll} onClick={() => setSpanAll(false)}>{t("yl.spanLast")}</button>
              </div>
              <input type="number" min={10} step={10} value={span} aria-label={t("yl.spanM")} className="yl-span-m"
                onChange={(e) => { setSpan(e.target.value); setSpanAll(false); }} /> m
            </div>)}
          {rows.length > 0 && <div className="yl-charts">{charts.map((c, i) => (
            <div key={i} className="yl-chart">
              <button className="yl-chart-max" title={t("yl.enlarge")} aria-label={t("yl.enlarge")} onClick={() => setBig(i)}>⤢</button>
              <Plot data={c.data} layout={c.layout} />
            </div>))}</div>}
          {big != null && charts[big] && (
            <div className="yl-bigchart" role="dialog" aria-modal="true">
              <div className="yl-bigchart-bar">
                <b>{String((charts[big].layout as { title?: { text?: string } }).title?.text ?? "")}</b>
                <button className="btn-plain" onClick={() => setBig(null)}>✕ {t("yl.shrink")}</button>
              </div>
              <div className="yl-bigchart-plot"><Plot data={charts[big].data}
                layout={{ ...charts[big].layout, title: undefined, margin: { l: 60, r: 20, t: 20, b: 50 },
                  annotations: [...((charts[big].layout as { annotations?: object[] }).annotations ?? []), ...changeLabels] }} /></div>
            </div>)}
          {rows.length > 0 && (
            <div className="yl-table-wrap"><table className="yl-table">
              <thead><tr><th>m</th>{(view?.sensors ?? []).map((s) => <th key={s.connector} colSpan={5}>{headLabel(s.head)} {s.connector}</th>)}
                {hasP1 && <th colSpan={2}>Δ P1</th>}{two && <th>{t(hasP1 ? "yl.p1SpeedTitle" : "yl.speed")}</th>}{pair && <th>{t("yl.match")}</th>}</tr>
                <tr><th />{(view?.sensors ?? []).map((s) => [<th key={s.connector + "f"}>{t("yl.fpmUnit")}</th>, <th key={s.connector + "c"}>CV %</th>,
                  <th key={s.connector + "d"}>{t("yl.thick")} µm</th>, <th key={s.connector + "b"}>{t("yl.bulk")}</th>, <th key={s.connector + "k"}>{t("yl.knot")}</th>])}
                  {hasP1 && <><th>{t("yl.fpmUnit")}</th><th>CV</th></>}{two && <th>m/min</th>}{pair && <th />}</tr></thead>
              <tbody>{[...rows].reverse().map((r) => (
                <tr key={r.i}><td>{r.from_m}–{r.to_m}</td>
                  {r.sensors.map((s, i) => [<td key={i + "f"}>{fmt(s?.fpm, 1)}</td>, <td key={i + "c"}>{fmt(s?.cv, 1)}</td>,
                    <td key={i + "d"}>{fmt(s?.d_um, 0)}</td>, <td key={i + "b"}>{fmt(s?.d_bulk, 0)}</td>, <td key={i + "k"}>{fmt(s?.d_knot, 0)}</td>])}
                  {hasP1 && <><td>{fmtPct(diffPct(r.sensors[0]?.fpm, r.sensors[1]?.fpm))}</td><td>{fmtPct(diffPct(r.sensors[0]?.cv, r.sensors[1]?.cv))}</td></>}
                  {two && <td>{fmt(hasP1 ? r.p1_speed : r.speed, 1)}</td>}{pair && <td>{fmt(r.corr, 2)}</td>}</tr>))}</tbody>
            </table></div>)}
        </div>
      </div>
      {dlg?.kind === "trial" && <LiveTrialDialog bm={dlg.bm} bookmarks={bookmarks} prefs={prefs} errMsg={errMsg} onClose={() => setDlg(null)}
        onDone={(msg) => { setDlg(null); setBmMsg(msg); void refresh(); }} />}
      {dlg?.kind === "file" && <BookmarkFileDialog bm={dlg.bm} prefs={prefs} errMsg={errMsg} onClose={() => setDlg(null)}
        onDone={(msg) => { setDlg(null); setBmMsg(msg); void refresh(); }} />}
    </div>
  );
}

/** "Versuche anlegen": series (recent or typed), template trial (default: highest number) and one COLUMN per new trial
 *  (Nutzerwunsch 2026-11-24: e.g. jet plate 1 and plate 2 at once) with the copy fields shown by default, filled from the
 *  template; "+ Versuch" copies the last column. Per column optionally a bookmark as that trial's TDMS (each bookmark once).
 *  Only changed values are sent; the server checks everything before the first copy (live_trial.create_many). */
type TCol = { vals: Record<string, string>; bm: number | null };
function LiveTrialDialog({ bm, bookmarks, prefs, errMsg, onClose, onDone }: {
  bm: Bookmark | null; bookmarks: Bookmark[]; prefs: { current: Prefs }; errMsg: (e: unknown) => string;
  onClose: () => void; onDone: (msg: string) => void }) {
  const { t } = useI18n();
  const [series, setSeries] = useState(prefs.current.bmSeries ?? "");
  const [st, setSt] = useState<TSetup | null>(null);
  const [tpl, setTpl] = useState<number | null>(null);
  const [orig, setOrig] = useState<Record<string, string>>({});
  const [cols, setCols] = useState<TCol[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fill = (s: TSetup, id: number | null) => {
    const src = id != null ? s.source?.[String(id)] ?? {} : {};
    const o: Record<string, string> = {};
    for (const f of s.fields ?? []) {
      const v = src[f.key];
      if (!v || v.na) continue;
      o[f.key] = f.choices ? (v.v == null ? "" : String(v.v)) : (v.text ?? "");
    }
    setOrig(o);
    setCols((cur) => (cur.length ? cur : [{ vals: {}, bm: null }]).map((c) => ({ ...c, vals: { ...o } })));
  };
  const load = async (sid?: string) => {
    const want = (sid ?? series).trim();
    setErr(null);
    try {
      const s = await request<TSetup>("GET", `/api/yarnscope-live/trial-setup${/^\d+$/.test(want) ? `?series=${want}` : ""}`);
      setSt(s);
      if (s.series) {
        const id = s.default ?? null;
        setTpl(id); fill(s, id);
        prefs.current = { ...prefs.current, bmSeries: String(s.series.id) };
        savePrefs(prefs.current);
      }
    } catch (e) { setErr(errMsg(e)); setSt((cur) => cur ? { recent: cur.recent } : null); }
  };
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const changedOf = (c: TCol) => Object.fromEntries(Object.entries(c.vals).filter(([k, v]) => v.trim() !== (orig[k] ?? ""))
    .map(([k, v]) => [k, v.trim()]));
  const setVal = (ci: number, key: string, v: string) => setCols((cur) => cur.map((c, i) => i === ci ? { ...c, vals: { ...c.vals, [key]: v } } : c));
  const setBm = (ci: number, v: number | null) => setCols((cur) => cur.map((c, i) => i === ci ? { ...c, bm: v } : c));
  const addCol = () => setCols((cur) => [...cur, { vals: { ...(cur[cur.length - 1]?.vals ?? orig) }, bm: null }]);
  const removeCol = (ci: number) => setCols((cur) => cur.length > 1 ? cur.filter((_c, i) => i !== ci) : cur);
  const next = st?.next_no ?? 1;
  const names = cols.map((_c, i) => vlabel(next + i));

  const create = async () => {
    if (!st?.series || tpl == null || !cols.length) return;
    setBusy(true); setErr(null);
    try {
      const r = await request<{ trials: TResult[] }>("POST", "/api/yarnscope-live/trials",
        { series_id: st.series.id, template_id: tpl, items: cols.map((c) => ({ values: changedOf(c), bookmark: c.bm })) });
      const parts = r.trials.map((x) => `${x.series_id} ${vlabel(x.vno)}` + (x.file ? ` (${x.file}${x.replaced ? ", " + t("yl.replaced", { dir: "_replaced" }) : ""})` : "")
        + (x.tdms_error ? ` – ${t("yl.tdmsFailed", { detail: x.tdms_error })}` : ""));
      onDone(t("yl.createdMany", { list: parts.join(", ") }));
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const s0 = bm?.sensors[0];
  const fields = (st?.fields ?? []).filter((f) => f.key in orig);
  const bmLabel = (b: Bookmark) => `📌${b.id}${b.label ? " " + b.label : ""} · ${fmt(b.length_m, 0)} m · ${fmt(b.sensors[0]?.fpm, 1)} ${t("yl.fpmUnit")}`;
  return (
    <Modal title={bm ? t("yl.trialTitle", { id: bm.id }) : t("yl.trialTitleFree")} onClose={onClose} wide>
      <p className="muted small">{bm ? t("yl.trialInfo", { len: fmt(bm.length_m, 0), m: fmt(bm.at_m, 0), fpm: fmt(s0?.fpm, 1), cv: fmt(s0?.cv, 1), speed: fmt(bm.speed, 1) })
        : t("yl.trialInfoFree")}</p>
      <div className="ms-form">
        <label htmlFor="yl-series">{t("yl.series")}</label>
        <div className="ms-row">
          <input id="yl-series" type="text" inputMode="numeric" list="yl-recent" value={series} placeholder={t("yl.seriesPh")}
            onChange={(e) => setSeries(e.target.value.split(" ")[0])} onKeyDown={(e) => { if (e.key === "Enter") void load(); }} />
          <datalist id="yl-recent">{(st?.recent ?? []).map((r) => <option key={r.series} value={String(r.series)}>{`${r.eid} ${r.name}`}</option>)}</datalist>
          <button className="btn-plain" onClick={() => void load()}>{t("yl.load")}</button>
        </div>
        {st?.series && (<>
          <label />
          <span className="small muted">{st.series.eid} · {st.series.name}</span>
          <label htmlFor="yl-tpl">{t("yl.template")}</label>
          {st.trials?.length ? (
            <select id="yl-tpl" value={tpl ?? ""} onChange={(e) => { const id = Number(e.target.value); setTpl(id); fill(st, id); }}>
              {st.trials.map((x) => <option key={x.id} value={x.id}>{vlabel(x.vno)}</option>)}
            </select>) : <span className="ms-warn">{t("yl.noTemplate")}</span>}
        </>)}
      </div>
      {st?.series && !!st.trials?.length && (
        <div className="yl-cols-wrap">
          <table className="yl-cols">
            <thead><tr><th />{names.map((nm, ci) => (
              <th key={ci}>{nm}{cols.length > 1 && <button className="yl-colx" title={t("yl.removeTrial")} aria-label={t("yl.removeTrial")}
                onClick={() => removeCol(ci)}>✕</button>}</th>))}
              <th><button className="btn-plain" onClick={addCol} disabled={cols.length >= 20}>{t("yl.addTrial")}</button></th></tr></thead>
            <tbody>
              {fields.map((f) => (
                <tr key={f.key}><th>{f.label}</th>{cols.map((c, ci) => {
                  const v = c.vals[f.key] ?? "";
                  const cls = v.trim() !== (orig[f.key] ?? "") ? "yl-changed" : "";
                  const id = `yl-f-${ci}-${f.key.replace(/[^A-Za-z0-9]/g, "_")}`;
                  return <td key={ci}>{f.choices ? (
                    <select id={id} aria-label={`${names[ci]} ${f.label}`} value={v} className={cls} onChange={(e) => setVal(ci, f.key, e.target.value)}>
                      <option value="" />{f.choices.map(([k, n]) => <option key={k} value={String(k)}>{n}</option>)}
                    </select>) : <input id={id} aria-label={`${names[ci]} ${f.label}`} type="text" value={v} className={cls}
                      onChange={(e) => setVal(ci, f.key, e.target.value)} />}</td>;
                })}<td /></tr>))}
              <tr><th>{t("yl.tdmsFrom")}</th>{cols.map((c, ci) => (
                <td key={ci}><select aria-label={`${names[ci]} ${t("yl.tdmsFrom")}`} value={c.bm ?? ""}
                  onChange={(e) => setBm(ci, e.target.value === "" ? null : Number(e.target.value))} disabled={!bookmarks.length}>
                  <option value="">–</option>
                  {bookmarks.map((b) => <option key={b.id} value={b.id} disabled={cols.some((o, oi) => oi !== ci && o.bm === b.id)}>{bmLabel(b)}</option>)}
                </select></td>))}<td /></tr>
            </tbody>
          </table>
        </div>)}
      {st?.series && <p className="muted small">{t("yl.willCreate", { list: names.join(", ") })}</p>}
      {err && <div className="login-error">{err}</div>}
      <div className="modal-buttons">
        <button className="btn-plain" onClick={onClose}>{t("cm.cancel")}</button>
        <button className="btn-green" disabled={busy || !st?.series || tpl == null || !cols.length} onClick={() => void create()}>
          {cols.length > 1 ? t("yl.createMany", { n: cols.length }) : t("yl.create")}</button>
      </div>
    </Modal>
  );
}

/** "Messung laden": the saved live runs of the DTY / ATY _manual folder; with a side file at once, otherwise analysed
 *  again on the server with progress (sensor_live.load_saved). */
/** "✎ Änderung": what was changed, at the current metre - the machine's Machine Data fields (+ free ones) and a note.
 *  Does not pause the recording (user's choice 2026-11-25). Server: live_log via /api/yarnscope-live/change. */
type CRow = { key: string; value: string };
function ChangeDialog({ view, machines, errMsg, onClose, onDone }: {
  view: View; machines: { id: number; name: string }[]; errMsg: (e: unknown) => string; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const [fields, setFields] = useState<LField[] | null>(null);
  const [machineId, setMachineId] = useState(view.machine ? String(view.machine.id) : "");
  const [rows, setRows] = useState<CRow[]>([{ key: "", value: "" }]);
  const [free, setFree] = useState<{ name: string; value: string }[]>([]);
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cur: Record<string, string> = {};
  for (const c of view.changes ?? []) for (const it of c.items) cur[it.key] = it.new;
  useEffect(() => {
    if (!machineId) { setFields([]); return; }
    setFields(null);
    request<{ fields: LField[] }>("GET", `/api/yarnscope-live/fields?machine=${machineId}`).then((r) => setFields(r.fields))
      .catch((e) => { setErr(errMsg(e)); setFields([]); });
  }, [machineId]); // eslint-disable-line react-hooks/exhaustive-deps
  const chooseMachine = async (v: string) => {
    setMachineId(v); setErr(null);
    try { await request("POST", "/api/yarnscope-live/machine", { machine_id: v ? Number(v) : null }); } catch (e) { setErr(errMsg(e)); }
  };
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      await request("POST", "/api/yarnscope-live/change", { items: rows.filter((r) => r.key), free: free.filter((f) => f.name.trim() || f.value.trim()), note });
      onDone();
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const fld = (k: string) => (fields ?? []).find((f) => f.key === k);
  return (
    <Modal title={t("yl.changeTitle")} onClose={onClose} wide>
      <p className="muted small">{t("yl.changeHint", { m: fmt(view.meters, 0) })}</p>
      <div className="ms-form">
        <label htmlFor="yl-cm">{t("yl.machine")}</label>
        <select id="yl-cm" value={machineId} onChange={(e) => void chooseMachine(e.target.value)}>
          <option value="">{t("yl.machineNone")}</option>
          {machines.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </div>
      {machineId && fields === null && <p className="muted">{t("app.loading")}</p>}
      <div className="yl-cols-wrap"><table className="yl-cols"><tbody>
        {!!machineId && rows.map((r, i) => {
          const f = fld(r.key);
          return (
            <tr key={i}>
              <td><select aria-label={t("yl.changeField")} value={r.key}
                onChange={(e) => setRows((cur2) => cur2.map((x, k) => k === i ? { key: e.target.value, value: "" } : x))}>
                <option value="">{t("yl.changeField")}…</option>
                {(fields ?? []).map((ff) => <option key={ff.key} value={ff.key}>{ff.label}{ff.rd ? " (R&D)" : ""}</option>)}
              </select></td>
              <td>{f?.choices ? (
                <select aria-label={t("yl.changeValue")} value={r.value} onChange={(e) => setRows((cur2) => cur2.map((x, k) => k === i ? { ...x, value: e.target.value } : x))}>
                  <option value="" />{f.choices.map(([k, n]) => <option key={k} value={String(k)}>{n}</option>)}
                </select>) : <input aria-label={t("yl.changeValue")} type="text" value={r.value} placeholder={t("yl.changeValue")} disabled={!r.key}
                  onChange={(e) => setRows((cur2) => cur2.map((x, k) => k === i ? { ...x, value: e.target.value } : x))} />}</td>
              <td className="small muted">{r.key && cur[r.key] != null ? `${t("yl.changeNow")}: ${cur[r.key]}` : ""}</td>
              <td>{rows.length > 1 && <button className="yl-colx" aria-label={t("yl.changeDelete")}
                onClick={() => setRows((cur2) => cur2.filter((_x, k) => k !== i))}>✕</button>}</td>
            </tr>);
        })}
        {free.map((f, i) => (
          <tr key={"f" + i}>
            <td><input aria-label={t("yl.freeName")} type="text" maxLength={40} value={f.name} placeholder={t("yl.freeName")}
              onChange={(e) => setFree((cur2) => cur2.map((x, k) => k === i ? { ...x, name: e.target.value } : x))} /></td>
            <td><input aria-label={t("yl.changeValue")} type="text" maxLength={60} value={f.value} placeholder={t("yl.changeValue")}
              onChange={(e) => setFree((cur2) => cur2.map((x, k) => k === i ? { ...x, value: e.target.value } : x))} /></td>
            <td className="small muted">{f.name && cur["free:" + f.name.trim()] != null ? `${t("yl.changeNow")}: ${cur["free:" + f.name.trim()]}` : ""}</td>
            <td><button className="yl-colx" aria-label={t("yl.changeDelete")} onClick={() => setFree((cur2) => cur2.filter((_x, k) => k !== i))}>✕</button></td>
          </tr>))}
      </tbody></table></div>
      <div className="ms-row">
        {!!machineId && <button className="btn-plain" onClick={() => setRows((cur2) => [...cur2, { key: "", value: "" }])}>{t("yl.changeAdd")}</button>}
        <button className="btn-plain" onClick={() => setFree((cur2) => [...cur2, { name: "", value: "" }])}>{t("yl.changeFree")}</button>
      </div>
      <div className="ms-form">
        <label htmlFor="yl-cnote">{t("yl.changeNote")}</label>
        <textarea id="yl-cnote" rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      {err && <div className="login-error">{err}</div>}
      <div className="modal-buttons">
        <button className="btn-plain" onClick={onClose}>{t("cm.cancel")}</button>
        <button className="btn-green" disabled={busy} onClick={() => void save()}>{t("yl.changeSave")}</button>
      </div>
    </Modal>
  );
}

function LoadDialog({ kind: kind0, errMsg, onClose, onLoaded }: {
  kind: "dty" | "aty"; errMsg: (e: unknown) => string; onClose: () => void; onLoaded: (v: View) => void }) {
  const { t } = useI18n();
  const [kind, setKind] = useState<"dty" | "aty">(kind0);
  const [runs, setRuns] = useState<SavedRun[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    setRuns(null); setErr(null);
    request<{ runs: SavedRun[] }>("GET", `/api/yarnscope-live/saved?kind=${kind}`).then((r) => { if (alive.current) setRuns(r.runs); })
      .catch((e) => { if (alive.current) setErr(errMsg(e)); });
  }, [kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const load = async (r: SavedRun) => {
    setErr(null); setBusy({ done: 0, total: 0 });
    try {
      const res = await request<{ view?: View; job_id?: string }>("POST", "/api/yarnscope-live/saved/load", { file: r.file, kind });
      if (res.view) { onLoaded(res.view); return; }
      for (;;) {
        await new Promise((ok) => setTimeout(ok, 700));
        if (!alive.current) return;
        const j = await request<{ done: number; total: number; finished: boolean; view: View | null; error: ErrJson | null }>(
          "GET", `/api/yarnscope-live/saved/job/${res.job_id}`);
        if (!alive.current) return;
        setBusy({ done: j.done, total: j.total });
        if (j.finished) {
          if (j.view) onLoaded(j.view); else setErr(errMsg(j.error));
          break;
        }
      }
    } catch (e) { setErr(errMsg(e)); } finally { if (alive.current) setBusy(null); }
  };
  const pct = busy && busy.total ? Math.round(busy.done / busy.total * 100) : 0;
  return (
    <Modal title={t("yl.loadTitle")} onClose={onClose} wide>
      <div className="ms-row jr-seg">{(["dty", "aty"] as const).map((k) => (
        <button key={k} className={kind === k ? "on" : ""} disabled={!!busy} onClick={() => setKind(k)}>{k.toUpperCase()}</button>))}</div>
      {!runs && !err && <p className="muted">{t("app.loading")}</p>}
      {runs && !runs.length && <p className="muted">{t("yl.loadNone")}</p>}
      {runs && !!runs.length && (
        <div className="yl-table-wrap"><table className="yl-table yl-bmtable">
          <thead><tr><th>{t("yl.bmTime")}</th><th>{t("yl.loadFile")}</th><th>m</th><th>{t("ms.sensor")}</th><th /></tr></thead>
          <tbody>{runs.map((r) => (
            <tr key={r.file} onClick={() => { if (!busy) void load(r); }}>
              <td>{(r.at ?? "").replace("T", " ").slice(0, 16)}</td><td>{r.file}</td><td>{r.meters != null ? fmt(r.meters, 0) : "–"}</td>
              <td>{(r.sensors ?? []).map((x) => `${headLabel(x.head ?? "")} ${x.connector ?? ""}`).join(", ")}</td>
              <td className="small">{r.exact ? t("yl.loadExact") : t("yl.loadRebuild")}</td></tr>))}</tbody>
        </table></div>)}
      {busy && <div className="imp-progress" role="status"><div className={"imp-bar" + (busy.total ? "" : " indet")}>
        <div className="imp-fill" style={busy.total ? { width: `${Math.max(pct, 3)}%` } : undefined} /></div>
        <div className="small">{t("yl.loadBusy", { pct })}</div></div>}
      {err && <div className="login-error">{err}</div>}
      <div className="modal-buttons"><button className="btn-plain" onClick={onClose}>{t("cm.close")}</button></div>
    </Modal>
  );
}

/** "Als Datei": the bookmark to _manual under a free name (counts up), no trial. */
function BookmarkFileDialog({ bm, prefs, errMsg, onClose, onDone }: {
  bm: Bookmark; prefs: { current: Prefs }; errMsg: (e: unknown) => string; onClose: () => void; onDone: (msg: string) => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(prefs.current.bmName ?? "99999_1");
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setErr(null);
    try {
      const r = await request<{ file: string; files: string[]; next_name: string }>("POST", `/api/yarnscope-live/bookmark/${bm.id}/file`, { name: name.trim() });
      prefs.current = { ...prefs.current, bmName: r.next_name };
      savePrefs(prefs.current);
      onDone(t("yl.fileSaved", { files: r.files.join(", ") }));
    } catch (e) { setErr(errMsg(e)); }
  };
  return (
    <Modal title={t("yl.fileTitle", { id: bm.id })} onClose={onClose}>
      <p className="muted small">{t("yl.fileHint", { dir: "_manual" })}</p>
      <div className="ms-form">
        <label htmlFor="yl-fname">{t("ms.name")}</label>
        <input id="yl-fname" type="text" className="ms-name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void save(); }} />
      </div>
      {err && <div className="login-error">{err}</div>}
      <div className="modal-buttons">
        <button className="btn-plain" onClick={onClose}>{t("cm.cancel")}</button>
        <button className="btn-green" disabled={!name.trim()} onClick={() => void save()}>{t("yl.fileSave")}</button>
      </div>
    </Modal>
  );
}
