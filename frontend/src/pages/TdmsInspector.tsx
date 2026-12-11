import { useEffect, useRef, useState } from "react";
import { request, ApiError } from "../api";
import { useI18n } from "../i18n";
import YarnScopeView from "../components/YarnScopeView";
import YarnScopeAty from "../components/YarnScopeAty";
import { FreeMeasureDialog } from "../components/SensorMeasure";

/* TDMS Inspector (desktop ui/screen_tdms_inspector.py): any .tdms file from this computer through the DTY and/or
   ATY YarnScope - no experiment, nothing read from or written to the database. The file is uploaded
   (app/tdms_inspector.py, kept one day) and gets a negative "series" number the YarnScope views use as usual;
   Save / Batch / Compare are not offered (like the desktop).
   TrippleT measurement files (.h5 since 2026-12-11) keep raw data + speed curve: "Neu berechnen" computes the 0.25 mm
   profile again with a corrected speed (factor or new m/min; always from the measured curve, "Original" undoes it). */

type Info = { measure_file: boolean; has_raw?: boolean; speed_mode?: string; speed?: number; measured_speed?: number;
  length_m?: number; rate_hz?: number; factor?: number; speed_override?: number | null; can_write?: boolean };

/** speed of a TrippleT .h5 and computing its profile again */
function ReprofileBar({ id, onDone }: { id: number; onDone: () => void }) {
  const { t } = useI18n();
  const [info, setInfo] = useState<Info | null>(null);
  const [mode, setMode] = useState<"factor" | "speed">("speed");
  const [val, setVal] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    request<Info>("GET", `/api/tdms-inspector/${id}/info`).then((i) => { if (live) setInfo(i); }).catch(() => { /* not shown */ });
    return () => { live = false; };
  }, [id]);
  if (!info?.measure_file) return null;
  const run = async (body: { factor?: number; speed?: number }) => {
    setBusy(true); setMsg(null);
    try {
      setInfo(await request<Info>("POST", `/api/tdms-inspector/${id}/reprofile`, body));
      setVal(""); onDone();
    } catch (e) {
      setMsg(e instanceof ApiError && e.code ? t(`ti.rp.err.${e.code}`) : String(e));
    } finally { setBusy(false); }
  };
  const n = Number(val.replace(",", "."));
  const changed = (info.factor ?? 1) !== 1 || info.speed_override != null;
  return (
    <div className="ti-rp card">
      <div className="small">
        <b>{t("ti.rp.speed")}</b> {info.speed?.toFixed(1)} m/min · {t(`ti.rp.mode.${info.speed_mode ?? "fixed"}`)}
        {changed && <span className="ms-warn"> · {t("ti.rp.changed", { v: info.measured_speed?.toFixed(1) ?? "–" })}</span>}
        {" · "}{info.length_m?.toFixed(1)} m · {Math.round(info.rate_hz ?? 0).toLocaleString()} Hz
      </div>
      {!info.has_raw ? <div className="small muted">{t("ti.rp.noRaw")}</div> : info.can_write && (
        <div className="ms-row">
          <span className="jr-seg">
            <button className={mode === "speed" ? "on" : ""} onClick={() => setMode("speed")}>m/min</button>
            <button className={mode === "factor" ? "on" : ""} onClick={() => setMode("factor")}>{t("ti.rp.factor")}</button>
          </span>
          <input type="text" inputMode="decimal" value={val} placeholder={mode === "speed" ? "764" : "1.015"}
            onChange={(e) => setVal(e.target.value)} style={{ width: 90 }} />
          <button className="btn-plain" disabled={busy || !(n > 0)}
            onClick={() => void run(mode === "speed" ? { speed: n } : { factor: n })}>{busy ? "…" : t("ti.rp.run")}</button>
          {changed && <button className="btn-plain" disabled={busy} onClick={() => void run({ factor: 1 })}>{t("ti.rp.original")}</button>}
          <span className="small muted">{t("ti.rp.hint")}</span>
        </div>)}
      {msg && <div className="mj-msg err">{msg}</div>}
    </div>);
}

export default function TdmsInspector() {
  const { t } = useI18n();
  const [file, setFile] = useState<{ id: number; name: string; size: number } | null>(null);
  const [tab, setTab] = useState<"dty" | "aty">("dty");
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [measure, setMeasure] = useState(false);
  const [rev, setRev] = useState(0);            // the profile was computed again: views reload
  const input = useRef<HTMLInputElement | null>(null);

  const upload = (f: File | undefined) => {
    if (!f) return;
    setErr(null); setBusy(0);
    const fd = new FormData();
    fd.append("file", f);
    const xhr = new XMLHttpRequest();          // XHR for the upload progress of big files
    xhr.open("POST", "/api/tdms-inspector/upload");
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) setBusy(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => {
      setBusy(null);
      try {
        const j = JSON.parse(xhr.responseText);
        if (xhr.status >= 400) { setErr(j.code ? t(`ti.err.${j.code}`) : j.detail); return; }
        setFile({ id: j.series_id, name: j.name, size: j.size });
      } catch { setErr(t("ti.err.failed")); }
    };
    xhr.onerror = () => { setBusy(null); setErr(t("ti.err.failed")); };
    xhr.send(fd);
  };

  return (
    <div className="page ti-page">
      <div className="page-head"><h1>{t("ti.title")}</h1></div>
      <p className="muted">{t("ti.info")}</p>
      <div className="ti-top">
        <button className="btn-green" disabled={busy !== null} onClick={() => input.current?.click()}>📂 {t("ti.open")}</button>
        <input ref={input} type="file" accept=".tdms,.h5" hidden onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ""; }} />
        <button className="btn-plain" disabled={busy !== null} title={t("ti.measureTip")} onClick={() => setMeasure(true)}>{t("ti.measure")}</button>
        <span className="muted">{busy !== null ? t("ti.uploading", { p: busy }) : file ? `${file.name} (${(file.size / 1024 / 1024).toFixed(1)} MB)` : t("ti.none")}</span>
      </div>
      {err && <div className="mj-msg err">{err}</div>}
      {/* "📏 Messen…": a measurement with own name + speed is opened here as soon as it is saved */}
      {measure && <FreeMeasureDialog onClose={() => setMeasure(false)}
        onMeasured={(r) => { setErr(null); setFile({ id: r.series_id, name: r.file, size: r.size }); }} />}
      {file && (<>
        <div className="se-tabs" role="tablist">
          <button role="tab" className={"se-tab" + (tab === "dty" ? " on" : "")} onClick={() => setTab("dty")}>YarnScope DTY</button>
          <button role="tab" className={"se-tab" + (tab === "aty" ? " on" : "")} onClick={() => setTab("aty")}>YarnScope ATY</button>
        </div>
        <ReprofileBar key={file.id} id={file.id} onDone={() => setRev((r) => r + 1)} />
        {tab === "dty" ? <YarnScopeView key={"d" + file.id + "_" + rev} seriesId={file.id} canWrite={false} inspector />
          : <YarnScopeAty key={"a" + file.id + "_" + rev} seriesId={file.id} canWrite={false} inspector />}
      </>)}
    </div>
  );
}
