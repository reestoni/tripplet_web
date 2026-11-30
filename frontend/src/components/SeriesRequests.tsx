import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { request, ApiError } from "../api";
import { useI18n } from "../i18n";
import { Overlay } from "./RequestPopup";

/* Series Requests below an Experiment Request (the "bracket", user decision 2026-11-30).
 * Rules live in db/series_requests.py; the page sends IDs and values only. */

type Field = { name: string; label: string; type: "text" | "multiline" | "date" | "fk"; choices?: [unknown, string][] };
type Series = { id: number; name: string; stamp: string; current: boolean; outcome: string | null };
type Pending = { id: number; kind: string; reason: string; label: string; values: Vals; by: string; at: string | null };
export type SrItem = {
  id: number; code: string; title: string; yarn_id: number | null; yarn: string; jet_id: number | null; jet: string;
  notes: string; overrides: Record<string, unknown>; status: "open" | "approved" | "denied" | "closed"; phase: string;
  denial_reason: string; outcome: string | null; outcome_note: string; version: string; series: Series[]; pending: Pending | null;
};
type Summary = { total: number; active: number; closed: number; achieved: number; done: boolean };
type Data = { ready: boolean; items: SrItem[]; summary: Summary; fields: Field[]; bracket: Record<string, string>;
  can_edit: boolean; is_superuser: boolean; is_requester: boolean };
type Master = { id: number; name: string; group: string };
type Masters = { yarns: Master[]; jets: Master[] };
type Vals = { title: string; yarn_id: number | null; jet_id: number | null; notes: string; overrides: Record<string, unknown> };
type Draft = Vals & { key: number };

const empty = (): Vals => ({ title: "", yarn_id: null, jet_id: null, notes: "", overrides: {} });
const valsOf = (i: SrItem): Vals => ({ title: i.title, yarn_id: i.yarn_id, jet_id: i.jet_id, notes: i.notes, overrides: { ...i.overrides } });
const same = (a: Vals, b: Vals) => JSON.stringify(a) === JSON.stringify(b);
let draftKey = 1;

const PHASE_CLS: Record<string, string> = { open: "muted", denied: "bad", approved: "ok", in_work: "ok", result: "warn", closed: "ink" };

export default function SeriesRequests({ requestId }: { requestId: number }) {
  const { t } = useI18n();
  const [data, setData] = useState<Data | null>(null);
  const [masters, setMasters] = useState<Masters | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [edits, setEdits] = useState<Record<number, Vals>>({});
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dlg, setDlg] = useState<
    | { kind: "overrides"; target: { draft: number } | { id: number } | { change: true } }
    | { kind: "change"; ids: number[] }
    | { kind: "close"; id: number } | { kind: "deny"; id: number } | { kind: "versions"; id: number }
    | { kind: "combos" } | { kind: "paste" } | null>(null);
  const [changeVals, setChangeVals] = useState<Vals>(empty());

  const errText = useCallback((e: unknown) => {
    if (e instanceof ApiError) {
      const k = `srq.err.${e.code}`;
      const v = t(k, (e.data?.vars as Record<string, string | number>) ?? {});
      return v === k ? e.message : v;
    }
    return String(e);
  }, [t]);

  const load = useCallback(() => request<Data>("GET", `/api/requests/${requestId}/series-requests`)
    .then((d) => { setData(d); setSel(new Set()); })
    .catch((e) => setMsg({ kind: "err", text: errText(e) })), [requestId, errText]);
  useEffect(() => { load(); }, [load]);
  const needMasters = () => { if (!masters) request<Masters>("GET", "/api/series-requests/masters").then(setMasters).catch(() => setMasters({ yarns: [], jets: [] })); };
  useEffect(() => { if (data?.can_edit) needMasters(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [data?.can_edit]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true); setMsg(null);
    try { await fn(); if (ok) setMsg({ kind: "ok", text: ok }); setDlg(null); await load(); window.dispatchEvent(new Event("tripplet:nav-changed")); }
    catch (e) { setMsg({ kind: "err", text: errText(e) }); }
    finally { setBusy(false); }
  };

  const fieldLabel = (f: Field) => { const k = `rqf.${f.name}`; const v = t(k); return v === k ? f.label : v; };
  const yarnName = (id: number | null) => (id == null ? "" : masters?.yarns.find((y) => y.id === id)?.name ?? `#${id}`);
  const jetName = (id: number | null) => (id == null ? "" : masters?.jets.find((j) => j.id === id)?.name ?? `#${id}`);

  if (!data) return msg ? <div className="card srq"><div className="login-error">{msg.text}</div></div> : null;
  if (!data.ready) return <div className="card srq muted">{t("srq.notReady")}</div>;

  const items = data.items;
  const dirtyEdits = Object.entries(edits).filter(([id, v]) => { const it = items.find((i) => i.id === +id); return it && !same(v, valsOf(it)); });
  const unsaved = drafts.length > 0 || dirtyEdits.length > 0;
  const selApproved = items.filter((i) => sel.has(i.id) && i.status === "approved");
  const selOpen = items.filter((i) => sel.has(i.id) && (i.status === "open" || i.status === "denied"));
  const openCount = items.filter((i) => i.status === "open" || i.pending).length;

  const saveAll = () => act(async () => {
    if (drafts.length) await request("POST", `/api/requests/${requestId}/series-requests`, { items: drafts.map(({ key: _k, ...v }) => v) });
    for (const [id, v] of dirtyEdits) await request("PUT", `/api/series-requests/${id}`, { values: v });
    setDrafts([]); setEdits({});
  }, t("srq.saved"));

  const addRow = (copy: boolean) => {
    const last = drafts[drafts.length - 1] ?? (items.length ? valsOf(items[items.length - 1]) : null);
    setDrafts((d) => [...d, { ...(copy && last ? { ...last, overrides: { ...last.overrides }, title: last.title } : empty()), key: draftKey++ }]);
  };

  /* one editable row (draft or not yet approved series request) */
  const editRow = (v: Vals, set: (v: Vals) => void, overridesBtn: () => void) => (
    <>
      <td><input className="search" value={v.title} placeholder={t("srq.titlePh")} onChange={(e) => set({ ...v, title: e.target.value })} /></td>
      <td><NamePick list={masters?.yarns ?? []} id={v.yarn_id} onChange={(id) => set({ ...v, yarn_id: id })} ph={t("srq.inherit")} /></td>
      <td><NamePick list={masters?.jets ?? []} id={v.jet_id} onChange={(id) => set({ ...v, jet_id: id })} ph={t("srq.inherit")} /></td>
      <td><input className="search" value={v.notes} onChange={(e) => set({ ...v, notes: e.target.value })} /></td>
      <td><button className="btn-plain srq-own" onClick={overridesBtn}>{t("srq.ownBtn", { n: Object.keys(v.overrides).length })}</button></td>
    </>
  );

  const fillDown = (col: "yarn_id" | "jet_id" | "notes") => setDrafts((d) => d.map((r) => ({ ...r, [col]: d[0]?.[col] ?? r[col] })));

  return (
    <div className="card srq">
      <div className="at-head srq-head">
        <div>
          <h3>{t("srq.title")}</h3>
          <div className="muted srq-sub">{t("srq.sub")}</div>
        </div>
        <div className="srq-progress">
          {items.length > 0 && <span className={"srq-pill " + (data.summary.done ? "ink" : "ok")}>
            {data.summary.done ? t("srq.done", { a: data.summary.achieved, n: data.summary.active }) : t("srq.progress", { a: data.summary.achieved, c: data.summary.closed, n: data.summary.active })}
          </span>}
          {data.is_superuser && openCount > 0 && (
            <button className="btn-green" disabled={busy || unsaved} title={unsaved ? t("srq.saveFirst") : ""}
              onClick={() => act(() => request("POST", `/api/requests/${requestId}/series-requests/approve`, { ids: null }), t("srq.approvedMsg"))}>{t("srq.approveAll")}</button>
          )}
        </div>
      </div>

      {items.length === 0 && drafts.length === 0 && <p className="muted">{t("srq.empty")}</p>}

      {(items.length > 0 || drafts.length > 0) && (
        <div className="srq-wrap">
          <table className="grid srq-table">
            <thead><tr>
              <th />
              <th>{t("srq.col.code")}</th><th>{t("srq.col.title")}</th><th>{t("srq.col.yarn")}</th><th>{t("srq.col.jet")}</th>
              <th>{t("srq.col.notes")}</th><th>{t("srq.col.own")}</th><th>{t("srq.col.state")}</th><th>{t("srq.col.series")}</th><th />
            </tr></thead>
            <tbody>
              {items.map((it) => {
                const editable = data.can_edit && (it.status === "open" || it.status === "denied");
                const v = edits[it.id] ?? valsOf(it);
                const set = (nv: Vals) => setEdits((e) => ({ ...e, [it.id]: nv }));
                return (
                  <Fragment key={it.id}>
                    <tr className={sel.has(it.id) ? "srq-sel" : ""}>
                      <td><input type="checkbox" checked={sel.has(it.id)} aria-label={it.code}
                        onChange={() => setSel((s) => { const n = new Set(s); if (n.has(it.id)) n.delete(it.id); else n.add(it.id); return n; })} /></td>
                      <td className="srq-code">{it.code}</td>
                      {editable ? editRow(v, set, () => setDlg({ kind: "overrides", target: { id: it.id } })) : (
                        <>
                          <td><b>{it.title}</b></td><td>{it.yarn || <span className="muted">{t("srq.inherit")}</span>}</td>
                          <td>{it.jet || <span className="muted">{t("srq.inherit")}</span>}</td><td className="note-text">{it.notes}</td>
                          <td>{Object.keys(it.overrides).length > 0
                            ? <button className="link-btn" onClick={() => setDlg({ kind: "overrides", target: { id: it.id } })}>{t("srq.ownBtn", { n: Object.keys(it.overrides).length })}</button>
                            : <span className="muted">–</span>}</td>
                        </>
                      )}
                      <td>
                        <span className={"srq-pill " + (it.status === "closed" ? (it.outcome === "achieved" ? "done" : it.outcome === "not_achieved" ? "bad" : "muted") : PHASE_CLS[it.phase] ?? "muted")}
                          title={it.denial_reason || it.outcome_note || ""}>
                          {it.status === "closed" ? t(`srq.out.${it.outcome}`) : t(`srq.phase.${it.phase}`)}
                        </span>
                        {it.status !== "open" && it.status !== "denied" && <span className="srq-stamp">{it.version}</span>}
                        {it.status === "denied" && it.denial_reason && <div className="srq-reason">{it.denial_reason}</div>}
                      </td>
                      <td>
                        <div className="srq-series">
                          {it.series.map((s) => (
                            <Link key={s.id} to={`/series/${s.id}`} className={"srq-chip" + (s.current ? "" : " old")} title={s.name}>
                              {s.name.split(" ")[0] || s.id}<span>{s.stamp}</span>
                              {s.outcome && <i className={"srq-dot " + s.outcome} />}
                            </Link>
                          ))}
                        </div>
                      </td>
                      <td className="srq-actions">
                        {data.is_superuser && (it.status === "open" || it.status === "denied") && <>
                          <button className="btn-plain" disabled={busy || unsaved}
                            onClick={() => act(() => request("POST", `/api/requests/${requestId}/series-requests/approve`, { ids: [it.id] }), t("srq.approvedMsg"))}>{t("srq.approve")}</button>
                          {it.status === "open" && <button className="btn-plain" onClick={() => setDlg({ kind: "deny", id: it.id })}>{t("srq.deny")}</button>}
                        </>}
                        {data.can_edit && it.status === "approved" && <>
                          <button className="btn-plain" onClick={() => { needMasters(); setChangeVals(valsOf(it)); setDlg({ kind: "change", ids: [it.id] }); }}>{t("srq.change")}</button>
                          <button className="btn-plain" onClick={() => setDlg({ kind: "close", id: it.id })}>{t("srq.close")}</button>
                        </>}
                        {data.can_edit && it.status === "closed" && <button className="btn-plain" disabled={busy}
                          onClick={() => act(() => request("POST", `/api/series-requests/${it.id}/reopen`))}>{t("srq.reopen")}</button>}
                        {it.status !== "open" && it.status !== "denied" && <button className="link-btn" onClick={() => setDlg({ kind: "versions", id: it.id })}>{t("srq.history")}</button>}
                        {editable && it.series.length === 0 && <button className="link-btn danger" disabled={busy}
                          onClick={() => window.confirm(t("srq.deleteQ", { code: it.code })) && act(() => request("DELETE", `/api/series-requests/${it.id}`))}>{t("srq.delete")}</button>}
                      </td>
                    </tr>
                    {it.pending && (
                      <tr className="srq-pending"><td /><td colSpan={9}>
                        <div className="srq-pend">
                          <b>{t(it.pending.kind === "refine" ? "srq.pendRefine" : "srq.pendCorrection", { label: it.pending.label })}</b>
                          <span className="muted"> · {it.pending.by} {it.pending.at ?? ""}</span>
                          {it.pending.reason && <div>{t("srq.reason")}: {it.pending.reason}</div>}
                          <Diff before={valsOf(it)} after={it.pending.values} fields={data.fields} yarnName={yarnName} jetName={jetName} label={fieldLabel} />
                          {data.is_superuser && <div className="srq-pend-btns">
                            <button className="btn-plain" disabled={busy} onClick={() => act(() => request("POST", `/api/series-requests/versions/${it.pending!.id}/reject`, { reason: "" }))}>{t("rq.reject")}</button>
                            <button className="btn-green" disabled={busy} onClick={() => act(() => request("POST", `/api/series-requests/versions/${it.pending!.id}/approve`), t("srq.approvedMsg"))}>{t("rq.accept")}</button>
                          </div>}
                        </div>
                      </td></tr>
                    )}
                  </Fragment>
                );
              })}
              {drafts.map((d, k) => (
                <tr key={d.key} className="srq-draft">
                  <td><button className="link-btn" title={t("srq.removeRow")} onClick={() => setDrafts((ds) => ds.filter((x) => x.key !== d.key))}>✕</button></td>
                  <td className="srq-code muted">{t("srq.new")}</td>
                  {editRow(d, (nv) => setDrafts((ds) => ds.map((x, j) => (j === k ? { ...nv, key: x.key } : x))), () => setDlg({ kind: "overrides", target: { draft: d.key } }))}
                  <td colSpan={3} className="muted">{t("srq.unsavedRow")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.can_edit && (
        <div className="srq-tools">
          <button className="btn-plain" onClick={() => addRow(false)}>{t("srq.addRow")}</button>
          <button className="btn-plain" onClick={() => addRow(true)} disabled={!drafts.length && !items.length}>{t("srq.copyRow")}</button>
          <button className="btn-plain" onClick={() => { needMasters(); setDlg({ kind: "combos" }); }}>{t("srq.combos")}</button>
          <button className="btn-plain" onClick={() => { needMasters(); setDlg({ kind: "paste" }); }}>{t("srq.paste")}</button>
          {drafts.length > 1 && <span className="srq-fill">{t("srq.fillDown")}:
            <button className="link-btn" onClick={() => fillDown("yarn_id")}>{t("srq.col.yarn")}</button>
            <button className="link-btn" onClick={() => fillDown("jet_id")}>{t("srq.col.jet")}</button>
            <button className="link-btn" onClick={() => fillDown("notes")}>{t("srq.col.notes")}</button></span>}
          <span style={{ flex: 1 }} />
          {selApproved.length > 0 && <button className="btn-plain" onClick={() => { needMasters(); setChangeVals(empty()); setDlg({ kind: "change", ids: selApproved.map((i) => i.id) }); }}>
            {t("srq.refineSel", { n: selApproved.length })}</button>}
          {data.is_superuser && selOpen.length > 0 && <button className="btn-plain" disabled={busy || unsaved}
            onClick={() => act(() => request("POST", `/api/requests/${requestId}/series-requests/approve`, { ids: selOpen.map((i) => i.id) }), t("srq.approvedMsg"))}>
            {t("srq.approveSel", { n: selOpen.length })}</button>}
          {unsaved && <button className="btn-green" disabled={busy} onClick={saveAll}>{t("srq.save")}</button>}
        </div>
      )}
      {msg && <div className={msg.kind === "err" ? "login-error" : "rq-ok"} style={{ whiteSpace: "pre-wrap" }}>{msg.text}</div>}

      {dlg?.kind === "overrides" && (() => {
        const tg = dlg.target;
        const isDraft = "draft" in tg;
        const isChange = "change" in tg;
        const it = !isDraft && !isChange ? items.find((i) => i.id === (tg as { id: number }).id) : undefined;
        const readOnly = !!it && !(data.can_edit && (it.status === "open" || it.status === "denied"));
        const cur: Record<string, unknown> = isDraft ? drafts.find((d) => d.key === (tg as { draft: number }).draft)?.overrides ?? {}
          : isChange ? changeVals.overrides : (edits[it!.id] ?? valsOf(it!)).overrides;
        return (
          <OverridesDialog fields={data.fields} bracket={data.bracket} value={cur} readOnly={readOnly} label={fieldLabel}
            onClose={() => setDlg(isChange ? { kind: "change", ids: (dlgStack.ids) } : null)}
            onSave={(ov) => {
              if (isDraft) setDrafts((ds) => ds.map((d) => (d.key === (tg as { draft: number }).draft ? { ...d, overrides: ov } : d)));
              else if (isChange) setChangeVals((c) => ({ ...c, overrides: ov }));
              else setEdits((e) => ({ ...e, [it!.id]: { ...(e[it!.id] ?? valsOf(it!)), overrides: ov } }));
              setDlg(isChange ? { kind: "change", ids: dlgStack.ids } : null);
            }} />
        );
      })()}

      {dlg?.kind === "change" && (
        <ChangeDialog multi={dlg.ids.length > 1} codes={items.filter((i) => dlg.ids.includes(i.id)).map((i) => i.code)} vals={changeVals}
          setVals={setChangeVals} masters={masters} busy={busy}
          onOwn={() => { dlgStack.ids = dlg.ids; setDlg({ kind: "overrides", target: { change: true } }); }}
          onClose={() => setDlg(null)}
          onSave={(kind, reason) => act(async () => {
            if (dlg.ids.length === 1) {
              const r = await request<{ kind: string }>("PUT", `/api/series-requests/${dlg.ids[0]}`, { values: changeVals, kind, reason });
              setMsg({ kind: "ok", text: r.kind === "unchanged" ? t("rq.unchanged") : r.kind === "approved" ? t("srq.approvedMsg") : t("srq.proposalMsg") });
            } else {
              const change: Record<string, unknown> = {};
              if (changeVals.yarn_id != null) change.yarn_id = changeVals.yarn_id;
              if (changeVals.jet_id != null) change.jet_id = changeVals.jet_id;
              if (changeVals.notes.trim()) change.notes = changeVals.notes;
              if (Object.keys(changeVals.overrides).length) change.overrides = changeVals.overrides;
              const r = await request<{ kind: string }>("POST", `/api/requests/${requestId}/series-requests/refine`, { ids: dlg.ids, change, kind, reason });
              setMsg({ kind: "ok", text: r.kind === "unchanged" ? t("rq.unchanged") : r.kind === "approved" ? t("srq.approvedMsg") : t("srq.proposalMsg") });
            }
          })} />
      )}

      {dlg?.kind === "close" && <CloseDialog busy={busy} code={items.find((i) => i.id === dlg.id)?.code ?? ""} onClose={() => setDlg(null)}
        onSave={(outcome, note) => act(() => request("POST", `/api/series-requests/${dlg.id}/close`, { outcome, note }))} />}
      {dlg?.kind === "deny" && <ReasonDialog title={t("srq.denyTitle")} busy={busy} onClose={() => setDlg(null)}
        onSave={(reason) => act(() => request("POST", `/api/series-requests/${dlg.id}/deny`, { reason }))} />}
      {dlg?.kind === "versions" && <VersionsDialog id={dlg.id} fields={data.fields} label={fieldLabel} yarnName={yarnName} jetName={jetName} onClose={() => setDlg(null)} />}
      {dlg?.kind === "combos" && <CombosDialog masters={masters} onClose={() => setDlg(null)}
        onAdd={(rows) => { setDrafts((d) => [...d, ...rows.map((r) => ({ ...r, key: draftKey++ }))]); setDlg(null); }} />}
      {dlg?.kind === "paste" && <PasteDialog masters={masters} onClose={() => setDlg(null)}
        onAdd={(rows) => { setDrafts((d) => [...d, ...rows.map((r) => ({ ...r, key: draftKey++ }))]); setDlg(null); }} />}
    </div>
  );
}

// the change dialog hands its ids to the "own values" dialog and gets them back
const dlgStack: { ids: number[] } = { ids: [] };

/* ------------------------------------------------------------------ pieces */
function NamePick({ list, id, onChange, ph }: { list: Master[]; id: number | null; onChange: (id: number | null) => void; ph?: string }) {
  const name = id == null ? "" : list.find((m) => m.id === id)?.name ?? "";
  const [text, setText] = useState(name);
  useEffect(() => { setText(name); }, [name]);
  const listId = useMemo(() => `np-${Math.random().toString(36).slice(2)}`, []);
  const bad = text.trim() !== "" && !list.some((m) => m.name === text);
  return (
    <>
      <input className={"search" + (bad ? " rq-missing" : "")} list={listId} value={text} placeholder={ph}
        onChange={(e) => {
          setText(e.target.value);
          const m = list.find((x) => x.name === e.target.value);
          if (m) onChange(m.id); else if (!e.target.value.trim()) onChange(null);
        }} />
      <datalist id={listId}>{list.slice(0, 3000).map((m) => <option key={m.id} value={m.name}>{m.group}</option>)}</datalist>
    </>
  );
}

function shown(f: Field, v: unknown): string {
  if (v == null || v === "") return "";
  if (f.type === "fk") return String((f.choices ?? []).find(([k]) => String(k) === String(v))?.[1] ?? v);
  return String(v);
}

function Diff({ before, after, fields, yarnName, jetName, label }: { before: Vals; after: Vals; fields: Field[];
  yarnName: (id: number | null) => string; jetName: (id: number | null) => string; label: (f: Field) => string }) {
  const { t } = useI18n();
  const rows: [string, string, string][] = [];
  if (before.title !== after.title) rows.push([t("srq.col.title"), before.title, after.title]);
  if (before.yarn_id !== after.yarn_id) rows.push([t("srq.col.yarn"), yarnName(before.yarn_id), yarnName(after.yarn_id)]);
  if (before.jet_id !== after.jet_id) rows.push([t("srq.col.jet"), jetName(before.jet_id), jetName(after.jet_id)]);
  if ((before.notes || "") !== (after.notes || "")) rows.push([t("srq.col.notes"), before.notes, after.notes]);
  for (const f of fields) {
    const a = shown(f, before.overrides?.[f.name]), b = shown(f, after.overrides?.[f.name]);
    if (a !== b) rows.push([label(f), a || t("srq.inherit"), b || t("srq.inherit")]);
  }
  if (!rows.length) return null;
  return (
    <table className="grid srq-diff"><tbody>
      {rows.map(([n, a, b]) => <tr key={n}><td>{n}</td><td className="struck-cell">{a}</td><td className="rq-new">{b}</td></tr>)}
    </tbody></table>
  );
}

function OverridesDialog({ fields, bracket, value, readOnly, label, onClose, onSave }: {
  fields: Field[]; bracket: Record<string, string>; value: Record<string, unknown>; readOnly: boolean;
  label: (f: Field) => string; onClose: () => void; onSave: (v: Record<string, unknown>) => void }) {
  const { t } = useI18n();
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(value).map(([k, x]) => [k, x == null ? "" : String(x)])));
  return (
    <Overlay onClose={onClose} wide="srq-dlg-wide">
      <h2>{t("srq.ownTitle")}</h2>
      <p className="muted">{t("srq.ownHint")}</p>
      <div className="srq-own-grid">
        {fields.map((f) => {
          const inh = bracket[f.name] || "–";
          const common = { id: `ov-${f.name}`, value: v[f.name] ?? "", disabled: readOnly, className: "search",
            placeholder: t("srq.fromBracket", { v: inh.length > 80 ? inh.slice(0, 80) + "…" : inh }),
            onChange: (e: { target: { value: string } }) => setV((o) => ({ ...o, [f.name]: e.target.value })) };
          return (
            <label key={f.name} className={"rq-field" + (f.type === "multiline" ? " wide" : "")}>
              <span>{label(f)}{v[f.name] ? <b className="srq-ownmark"> · {t("srq.own")}</b> : null}</span>
              {f.type === "multiline" ? <textarea rows={2} {...common} />
                : f.type === "date" ? <input type="date" {...common} />
                : f.type === "fk" ? <select {...common}><option value="">{t("srq.fromBracket", { v: inh })}</option>
                    {(f.choices ?? []).map(([k, l]) => <option key={String(k)} value={String(k)}>{l}</option>)}</select>
                : <input {...common} />}
            </label>
          );
        })}
      </div>
      <div className="modal-buttons">
        <button className="btn-plain" onClick={onClose}>{t(readOnly ? "srq.btnClose" : "srq.cancel")}</button>
        {!readOnly && <button className="btn-green" onClick={() => onSave(Object.fromEntries(Object.entries(v).filter(([, x]) => x.trim() !== "")))}>{t("srq.ok")}</button>}
      </div>
    </Overlay>
  );
}

function ChangeDialog({ multi, codes, vals, setVals, masters, busy, onOwn, onClose, onSave }: {
  multi: boolean; codes: string[]; vals: Vals; setVals: (v: Vals) => void; masters: Masters | null; busy: boolean;
  onOwn: () => void; onClose: () => void; onSave: (kind: "correction" | "refine", reason: string) => void }) {
  const { t } = useI18n();
  const [kind, setKind] = useState<"correction" | "refine">("refine");
  const [reason, setReason] = useState("");
  return (
    <Overlay onClose={onClose} wide="srq-dlg">
      <h2>{t(multi ? "srq.refineTitleMulti" : "srq.changeTitle", { codes: codes.join(", ") })}</h2>
      <div className="srq-kind">
        <label><input type="radio" checked={kind === "refine"} onChange={() => setKind("refine")} /> <b>{t("srq.kind.refine")}</b> <span className="muted">{t("srq.kind.refineHint")}</span></label>
        <label><input type="radio" checked={kind === "correction"} onChange={() => setKind("correction")} /> <b>{t("srq.kind.correction")}</b> <span className="muted">{t("srq.kind.correctionHint")}</span></label>
      </div>
      {multi && <p className="muted">{t("srq.multiHint")}</p>}
      <div className="srq-change-grid">
        {!multi && <label className="rq-field"><span>{t("srq.col.title")}</span>
          <input className="search" value={vals.title} onChange={(e) => setVals({ ...vals, title: e.target.value })} /></label>}
        <label className="rq-field"><span>{t("srq.col.yarn")}</span>
          <NamePick list={masters?.yarns ?? []} id={vals.yarn_id} onChange={(id) => setVals({ ...vals, yarn_id: id })} ph={multi ? t("srq.unchanged") : t("srq.inherit")} /></label>
        <label className="rq-field"><span>{t("srq.col.jet")}</span>
          <NamePick list={masters?.jets ?? []} id={vals.jet_id} onChange={(id) => setVals({ ...vals, jet_id: id })} ph={multi ? t("srq.unchanged") : t("srq.inherit")} /></label>
        <label className="rq-field wide"><span>{t("srq.col.notes")}</span>
          <input className="search" value={vals.notes} placeholder={multi ? t("srq.unchanged") : ""} onChange={(e) => setVals({ ...vals, notes: e.target.value })} /></label>
        <div className="rq-field wide"><button className="btn-plain" onClick={onOwn}>{t("srq.ownBtn", { n: Object.keys(vals.overrides).length })}</button></div>
        <label className="rq-field wide"><span>{t("srq.reason")}{kind === "refine" && <b className="rq-req"> *</b>}</span>
          <textarea rows={2} className="search" value={reason} placeholder={t("srq.reasonPh")} onChange={(e) => setReason(e.target.value)} /></label>
      </div>
      <div className="modal-buttons">
        <button className="btn-plain" onClick={onClose}>{t("srq.cancel")}</button>
        <button className="btn-green" disabled={busy || (kind === "refine" && !reason.trim())} onClick={() => onSave(kind, reason)}>{t("srq.propose")}</button>
      </div>
    </Overlay>
  );
}

function CloseDialog({ code, busy, onClose, onSave }: { code: string; busy: boolean; onClose: () => void; onSave: (o: string, note: string) => void }) {
  const { t } = useI18n();
  const [o, setO] = useState("achieved");
  const [note, setNote] = useState("");
  return (
    <Overlay onClose={onClose}>
      <h2>{t("srq.closeTitle", { code })}</h2>
      <div className="srq-kind">
        {["achieved", "not_achieved", "discarded"].map((k) => (
          <label key={k}><input type="radio" checked={o === k} onChange={() => setO(k)} /> {t(`srq.out.${k}`)}</label>
        ))}
      </div>
      <textarea rows={3} className="search" style={{ width: "100%" }} value={note} placeholder={t("srq.closeNote")} onChange={(e) => setNote(e.target.value)} />
      <div className="modal-buttons">
        <button className="btn-plain" onClick={onClose}>{t("srq.cancel")}</button>
        <button className="btn-green" disabled={busy} onClick={() => onSave(o, note)}>{t("srq.close")}</button>
      </div>
    </Overlay>
  );
}

function ReasonDialog({ title, busy, onClose, onSave }: { title: string; busy: boolean; onClose: () => void; onSave: (r: string) => void }) {
  const { t } = useI18n();
  const [r, setR] = useState("");
  return (
    <Overlay onClose={onClose}>
      <h2>{title}</h2>
      <textarea rows={3} className="search" style={{ width: "100%" }} value={r} placeholder={t("srq.reasonVisible")} onChange={(e) => setR(e.target.value)} />
      <div className="modal-buttons">
        <button className="btn-plain" onClick={onClose}>{t("srq.cancel")}</button>
        <button className="btn-green" disabled={busy || !r.trim()} onClick={() => onSave(r)}>{t("srq.ok")}</button>
      </div>
    </Overlay>
  );
}

type Version = { id: number; label: string; kind: string; state: string; reason: string; values: Vals; by: string; at: string | null;
  decided_by: string; decided_at: string | null; current: boolean };

function VersionsDialog({ id, fields, label, yarnName, jetName, onClose }: { id: number; fields: Field[]; label: (f: Field) => string;
  yarnName: (id: number | null) => string; jetName: (id: number | null) => string; onClose: () => void }) {
  const { t } = useI18n();
  const [vs, setVs] = useState<Version[] | null>(null);
  useEffect(() => { request<{ versions: Version[] }>("GET", `/api/series-requests/${id}/versions`).then((d) => setVs(d.versions)).catch(() => setVs([])); }, [id]);
  return (
    <Overlay onClose={onClose} wide="srq-dlg-wide">
      <h2>{t("srq.history")}</h2>
      {!vs ? <p className="muted">{t("app.loading")}</p> : (
        <div className="srq-versions">
          {vs.map((v, k) => {
            const older = vs.slice(k + 1).find((x) => x.state === "approved");
            return (
              <div key={v.id} className={"srq-version " + v.state}>
                <div><b>{v.label}</b> · {t(`srq.kind.${v.kind}`)} · {t(`srq.vstate.${v.state}`)}{v.current && <span className="srq-pill ok"> {t("srq.current")}</span>}</div>
                <div className="muted">{v.by} {v.at ?? ""}{v.decided_by ? ` · ${t("srq.decided")}: ${v.decided_by} ${v.decided_at ?? ""}` : ""}</div>
                {v.reason && <div>{t("srq.reason")}: {v.reason}</div>}
                {older && <Diff before={older.values} after={v.values} fields={fields} yarnName={yarnName} jetName={jetName} label={label} />}
              </div>
            );
          })}
        </div>
      )}
      <div className="modal-buttons"><button className="btn-plain" onClick={onClose}>{t("srq.btnClose")}</button></div>
    </Overlay>
  );
}

function MultiPick({ list, picked, setPicked, title }: { list: Master[]; picked: number[]; setPicked: (p: number[]) => void; title: string }) {
  const { t } = useI18n();
  const [q, setQ] = useState("");
  const shownList = list.filter((m) => !q || m.name.toLowerCase().includes(q.toLowerCase())).slice(0, 200);
  return (
    <div className="srq-multi">
      <b>{title} ({picked.length})</b>
      <input className="search" value={q} placeholder={t("srq.filter")} onChange={(e) => setQ(e.target.value)} />
      <div className="srq-multi-list">
        {shownList.map((m) => (
          <label key={m.id}><input type="checkbox" checked={picked.includes(m.id)}
            onChange={() => setPicked(picked.includes(m.id) ? picked.filter((x) => x !== m.id) : [...picked, m.id])} /> {m.name}</label>
        ))}
      </div>
    </div>
  );
}

function CombosDialog({ masters, onClose, onAdd }: { masters: Masters | null; onClose: () => void; onAdd: (rows: Vals[]) => void }) {
  const { t } = useI18n();
  const [ys, setYs] = useState<number[]>([]);
  const [js, setJs] = useState<number[]>([]);
  const yN = (id: number) => masters?.yarns.find((y) => y.id === id)?.name ?? "";
  const jN = (id: number) => masters?.jets.find((j) => j.id === id)?.name ?? "";
  const rows: Vals[] = [];
  for (const y of ys.length ? ys : [null]) for (const j of js.length ? js : [null]) {
    if (y == null && j == null) continue;
    rows.push({ ...empty(), yarn_id: y, jet_id: j, title: [y != null ? yN(y) : "", j != null ? jN(j) : ""].filter(Boolean).join(" × ") });
  }
  return (
    <Overlay onClose={onClose} wide="srq-dlg-wide">
      <h2>{t("srq.combosTitle")}</h2>
      <p className="muted">{t("srq.combosHint")}</p>
      {!masters ? <p className="muted">{t("app.loading")}</p> : (
        <div className="srq-combos">
          <MultiPick list={masters.yarns} picked={ys} setPicked={setYs} title={t("srq.col.yarn")} />
          <MultiPick list={masters.jets} picked={js} setPicked={setJs} title={t("srq.col.jet")} />
        </div>
      )}
      <div className="modal-buttons">
        <span className="muted" style={{ marginRight: "auto" }}>{t("srq.combosCount", { n: rows.length })}</span>
        <button className="btn-plain" onClick={onClose}>{t("srq.cancel")}</button>
        <button className="btn-green" disabled={!rows.length || rows.length > 60} onClick={() => onAdd(rows)}>{t("srq.addRows", { n: rows.length })}</button>
      </div>
    </Overlay>
  );
}

function PasteDialog({ masters, onClose, onAdd }: { masters: Masters | null; onClose: () => void; onAdd: (rows: Vals[]) => void }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const find = (list: Master[] | undefined, s: string) => {
    const n = s.trim().toLowerCase();
    return n ? list?.find((m) => m.name.toLowerCase() === n)?.id ?? null : null;
  };
  const parsed = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    const [title = "", yarn = "", jet = "", notes = ""] = l.split("\t");
    const yid = find(masters?.yarns, yarn), jid = find(masters?.jets, jet);
    return { v: { ...empty(), title: title.trim() || yarn.trim(), yarn_id: yid, jet_id: jid, notes: notes.trim() },
      miss: (yarn.trim() && yid == null ? 1 : 0) + (jet.trim() && jid == null ? 1 : 0) };
  });
  const misses = parsed.reduce((s, p) => s + p.miss, 0);
  return (
    <Overlay onClose={onClose} wide="srq-dlg-wide">
      <h2>{t("srq.pasteTitle")}</h2>
      <p className="muted">{t("srq.pasteHint")}</p>
      <textarea rows={8} className="search" style={{ width: "100%", fontFamily: "monospace" }} value={text} onChange={(e) => setText(e.target.value)} />
      {misses > 0 && <div className="note-warn">{t("srq.pasteMiss", { n: misses })}</div>}
      <div className="modal-buttons">
        <span className="muted" style={{ marginRight: "auto" }}>{t("srq.combosCount", { n: parsed.length })}</span>
        <button className="btn-plain" onClick={onClose}>{t("srq.cancel")}</button>
        <button className="btn-green" disabled={!parsed.length || parsed.length > 60} onClick={() => onAdd(parsed.map((p) => p.v))}>{t("srq.addRows", { n: parsed.length })}</button>
      </div>
    </Overlay>
  );
}

/* ------------------------------------------------------------------ Show Experiment: stamp of the series */
type Stamp = { id: number; request_id: number; code: string; title: string; stamp: string; current_label: string; outdated: boolean };
type Opt = { id: number; label: string };

export function SeriesRequestStamp({ seriesId }: { seriesId: number }) {
  const { t } = useI18n();
  const [d, setD] = useState<{ ready: boolean; current: Stamp | null; options: Opt[]; request_id: number | null; can_edit: boolean } | null>(null);
  const [edit, setEdit] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(() => request<NonNullable<typeof d>>("GET", `/api/series/${seriesId}/series-request`).then(setD).catch(() => setD(null)), [seriesId]);
  useEffect(() => { load(); }, [load]);
  if (!d || !d.ready || d.request_id == null) return null;
  const set = async (v: string) => {
    setErr("");
    try { await request("PUT", `/api/series/${seriesId}/series-request`, { sr_id: v ? Number(v) : null }); setEdit(false); load(); }
    catch (e) { setErr(e instanceof ApiError ? (t(`srq.err.${e.code}`) === `srq.err.${e.code}` ? e.message : t(`srq.err.${e.code}`)) : String(e)); }
  };
  return (
    <span className="sx-sr">
      <b>{t("srq.sx.label")}:</b>
      {edit ? (
        <select autoFocus value={d.current?.id ?? ""} onChange={(e) => set(e.target.value)} onBlur={() => setEdit(false)}>
          <option value="">{t("srq.sx.unlink")}</option>
          {d.current && !d.options.some((o) => o.id === d.current!.id) && <option value={d.current.id}>{d.current.stamp} · {d.current.title}</option>}
          {d.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
      ) : d.current ? (
        <Link to={`/requests/${d.request_id}`} title={d.current.title}><span className="srq-stamp">{d.current.stamp}</span> {d.current.title}</Link>
      ) : <span className="muted">{t("srq.sx.none")}</span>}
      {d.current?.outdated && !edit && <span className="srq-pill warn">{t("srq.sx.outdated", { v: d.current.current_label })}</span>}
      {d.can_edit && !edit && (d.options.length > 0 || d.current) && <button className="link-btn" title={t("srq.sx.pick")} onClick={() => setEdit(true)}>✎</button>}
      {err && <span className="login-error">{err}</span>}
    </span>
  );
}

/* ------------------------------------------------------------------ read-only list (request popup) */
export function SeriesRequestsReadOnly({ requestId, onNavigate }: { requestId: number; onNavigate?: () => void }) {
  const { t } = useI18n();
  const [d, setD] = useState<Data | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    request<Data>("GET", `/api/requests/${requestId}/series-requests`).then((x) => alive && setD(x)).catch(() => alive && setD(null));
    return () => { alive = false; };
  }, [requestId]);
  if (!d || !d.ready || d.items.length === 0) return null;
  const label = (f: Field) => { const k = `rqf.${f.name}`; const v = t(k); return v === k ? f.label : v; };
  return (
    <div className="rqp-srq">
      <div className="rqp-srq-head">
        <h3>{t("srq.title")}</h3>
        <span className={"srq-pill " + (d.summary.done ? "ink" : "ok")}>
          {d.summary.done ? t("srq.done", { a: d.summary.achieved, n: d.summary.active }) : t("srq.progress", { a: d.summary.achieved, c: d.summary.closed, n: d.summary.active })}
        </span>
      </div>
      <div className="srq-wrap">
        <table className="grid srq-table">
          <thead><tr><th>{t("srq.col.code")}</th><th>{t("srq.col.title")}</th><th>{t("srq.col.yarn")}</th><th>{t("srq.col.jet")}</th>
            <th>{t("srq.col.notes")}</th><th>{t("srq.col.state")}</th><th>{t("srq.col.series")}</th></tr></thead>
          <tbody>
            {d.items.map((it) => {
              const own = d.fields.filter((f) => it.overrides[f.name] != null && it.overrides[f.name] !== "");
              return (
                <Fragment key={it.id}>
                  <tr>
                    <td className="srq-code">{it.code}</td>
                    <td><b>{it.title}</b>{own.length > 0 && <> <button className="link-btn" onClick={() => setOpen(open === it.id ? null : it.id)}>{t("srq.ownBtn", { n: own.length })}</button></>}</td>
                    <td>{it.yarn || <span className="muted">{t("srq.inherit")}</span>}</td>
                    <td>{it.jet || <span className="muted">{t("srq.inherit")}</span>}</td>
                    <td className="note-text">{it.notes}</td>
                    <td>
                      <span className={"srq-pill " + (it.status === "closed" ? (it.outcome === "achieved" ? "done" : it.outcome === "not_achieved" ? "bad" : "muted") : PHASE_CLS[it.phase] ?? "muted")}
                        title={it.denial_reason || it.outcome_note || ""}>
                        {it.status === "closed" ? t(`srq.out.${it.outcome}`) : t(`srq.phase.${it.phase}`)}
                      </span>
                      {it.status !== "open" && it.status !== "denied" && <span className="srq-stamp">{it.version}</span>}
                      {it.pending && <div className="srq-reason" style={{ color: "#6b3ba8" }}>{t(it.pending.kind === "refine" ? "srq.pendRefine" : "srq.pendCorrection", { label: it.pending.label })}</div>}
                    </td>
                    <td><div className="srq-series">{it.series.map((s) => (
                      <Link key={s.id} to={`/series/${s.id}`} onClick={onNavigate} className={"srq-chip" + (s.current ? "" : " old")} title={s.name}>
                        {s.name.split(" ")[0] || s.id}<span>{s.stamp}</span>{s.outcome && <i className={"srq-dot " + s.outcome} />}
                      </Link>))}</div></td>
                  </tr>
                  {open === it.id && (
                    <tr><td /><td colSpan={6}>
                      <div className="rqp-grid">{own.map((f) => (
                        <div key={f.name} className="rqp-row"><div className="rqp-k">{label(f)}</div><div className="rqp-v multi">{shown(f, it.overrides[f.name])}</div></div>
                      ))}</div>
                    </td></tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
