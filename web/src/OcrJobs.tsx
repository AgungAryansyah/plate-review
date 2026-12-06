import { useCallback, useEffect, useRef, useState } from "react";
import { api, json } from "./api";
import type { BoxClip } from "./box-contracts";
import "./OcrJobs.css";

export interface OcrCrop { frame: number; timestamp_ms: number; box: [number, number, number, number]; sharpness: number; text: string; confidence: number }
export interface OcrSuggestion { id: string; text: string; confidence: number; crops: OcrCrop[] }
interface OcrJob { id: string; model?: string; status: string; phase: string; progress: number; completed: number; total: number; elapsed_seconds: number; eta_seconds: number | null; error: string | null }
export interface OcrResult { model?: string; job: OcrJob | null; suggestions: OcrSuggestion[]; stale: boolean }

interface ModelSettings { models: { id: string; label: string }[]; default_model: string }

export function useOcrModels() {
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [model, setModel] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api<ModelSettings>("/api/boxes/ocr/models").then((value) => {
      if (active && Array.isArray(value.models)) { setSettings(value); setModel(value.default_model); }
    }).catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : "Could not load OCR models"); });
    return () => { active = false; };
  }, []);
  const saveDefault = async () => {
    try {
      const value = await api<ModelSettings>("/api/boxes/ocr/models", json("PUT", { default_model: model }));
      setSettings(value); setError("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not save default model"); }
  };
  return { settings, model, setModel, error, saveDefault };
}

export function useOcr(id: string | null, model: string) {
  const currentRequest = useRef({ id, model });
  currentRequest.current = { id, model };
  const [result, setResult] = useState<OcrResult | null>(null);
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    if (!id || !model) return;
    try {
      const next = await api<OcrResult>(`/api/boxes/clips/${encodeURIComponent(id)}/ocr?model=${encodeURIComponent(model)}`);
      if (currentRequest.current.id === id && currentRequest.current.model === model) { setResult(next); setError(""); }
    } catch (reason) { if (currentRequest.current.id === id && currentRequest.current.model === model) setError(reason instanceof Error ? reason.message : "Could not load OCR status"); }
  }, [id, model]);
  useEffect(() => { setResult(null); setError(""); if (!id || !model) return; void refresh(); const timer = window.setInterval(() => void refresh(), 3000); return () => clearInterval(timer); }, [id, model, refresh]);
  const queue = async () => {
    if (!id || !model) return;
    try {
      const next = await api<OcrResult>(`/api/boxes/clips/${encodeURIComponent(id)}/ocr`, json("POST", { model }));
      if (currentRequest.current.id === id && currentRequest.current.model === model) { setResult(next); setError(""); }
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not queue OCR"); }
  };
  return { result, error, queue };
}

export function ModelSelector({ settings, model, setModel }: { settings: ModelSettings | null; model: string; setModel: (value: string) => void }) {
  return <label>OCR model <select aria-label="OCR model" value={model} disabled={!settings} onChange={(event) => setModel(event.target.value)}>{settings?.models.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>;
}

function JobStatus({ result }: { result: OcrResult | null }) {
  if (!result?.job) return <span>Not queued</span>;
  const job = result.job;
  return <span>{result.model || job.model || "OCR"} · {job.status} · {job.phase || job.status} · {Math.round((job.progress ?? 0) * 100)}% · {job.completed ?? 0}/{job.total ?? 0} · {Math.round(job.elapsed_seconds ?? 0)}s elapsed · ETA {job.eta_seconds == null ? "unknown" : `${Math.round(job.eta_seconds)}s`}{job.error && ` · ${job.error}`}{result.stale && " · Results out of date"}</span>;
}

export function OcrQueue({ clips, models }: { clips: BoxClip[]; models: ReturnType<typeof useOcrModels> }) {
  const eligible = clips.filter((clip) => clip.status === "complete");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, OcrResult>>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    if (!models.model) return;
    const items = await Promise.all(eligible.map(async (clip) => {
      try { return [clip.id, await api<OcrResult>(`/api/boxes/clips/${encodeURIComponent(clip.id)}/ocr?model=${encodeURIComponent(models.model)}`)] as const; }
      catch { return null; }
    }));
    setResults(Object.fromEntries(items.filter((item): item is NonNullable<typeof item> => item !== null)));
  }, [clips, models.model]);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 5000); return () => clearInterval(timer); }, [refresh]);
  const backlog = eligible.filter((clip) => { const item = results[clip.id]; return item && (!item.job || item.job.status === "failed" || item.stale); });
  const run = async (ids: string[]) => {
    setBusy(true); setMessage(""); let done = 0; const failures: string[] = [];
    for (const id of ids) {
      try { await api(`/api/boxes/clips/${encodeURIComponent(id)}/ocr`, json("POST", { model: models.model })); }
      catch (reason) { failures.push(`${id}: ${reason instanceof Error ? reason.message : "queue failed"}`); }
      done++; setMessage(`Queueing OCR: ${done}/${ids.length}`);
    }
    await refresh(); setSelected(new Set()); setBusy(false);
    setMessage(failures.length ? `Could not queue ${failures.length}: ${failures.join("; ")}` : `Queued ${done} clip(s).`);
  };
  return <section className="ocr-queue"><div className="box-library-heading"><div><p className="eyebrow">TEXT RECOGNITION</p><h2>OCR jobs</h2><p>Queue segmented clips, then review each suggestion in the track editor.</p></div></div>
    <div className="ocr-model-controls"><ModelSelector settings={models.settings} model={models.model} setModel={models.setModel} /><button className="secondary-button" disabled={!models.model || models.model === models.settings?.default_model} onClick={() => void models.saveDefault()}>Set as default</button><span>Default: {models.settings?.models.find((item) => item.id === models.settings?.default_model)?.label ?? "Loading…"}</span>{models.error && <span role="alert">{models.error}</span>}</div>
    <div className="box-batch-actions"><button className="secondary-button" disabled={busy || !backlog.length} onClick={() => setSelected(new Set(backlog.map((clip) => clip.id)))}>Select backlog / failed</button><button className="primary-button" disabled={busy || !models.model || !selected.size} onClick={() => void run([...selected])}>Queue {selected.size} selected</button><button className="secondary-button" disabled={busy || !models.model || !backlog.length} onClick={() => void run(backlog.map((clip) => clip.id))}>Queue backlog / retry failed</button></div>
    {message && <p role="status">{message}</p>}{eligible.length === 0 ? <p>No segmented clips available.</p> : <div className="ocr-job-list">{eligible.map((clip) => <label key={clip.id}><input type="checkbox" checked={selected.has(clip.id)} disabled={busy || ["queued", "running"].includes(results[clip.id]?.job?.status ?? "")} onChange={(event) => setSelected((current) => { const next = new Set(current); if (event.target.checked) next.add(clip.id); else next.delete(clip.id); return next; })} /><strong>{clip.name}</strong><JobStatus result={results[clip.id] ?? null} /></label>)}</div>}</section>;
}

export function OcrTrack({ clipId, width, height, suggestion, stale, onAccept, onUnreadable }: { clipId: string; width: number; height: number; suggestion?: OcrSuggestion; stale: boolean; onAccept: (text: string) => void; onUnreadable: () => void }) {
  if (!suggestion) return null;
  return <div className="ocr-suggestion"><span>OCR: {suggestion.text || "No text"} · {Math.round(suggestion.confidence * 100)}%{stale && " · out of date"}</span><div className="ocr-crops">{suggestion.crops.map((crop, index) => { const [x1, y1, x2, y2] = crop.box; return <svg key={`${crop.frame}-${index}`} viewBox={`${x1} ${y1} ${Math.max(1, x2 - x1)} ${Math.max(1, y2 - y1)}`} role="img" aria-label={`Plate crop at frame ${crop.frame}: ${crop.text || "no text"}`}><image href={`/api/boxes/clips/${encodeURIComponent(clipId)}/frame?timestamp_ms=${Math.round(crop.timestamp_ms)}`} width={width} height={height} preserveAspectRatio="none" /></svg>; })}</div><div><button type="button" disabled={stale || !suggestion.text} onClick={(event) => { event.stopPropagation(); onAccept(suggestion.text); }}>Accept suggestion</button><button type="button" onClick={(event) => { event.stopPropagation(); onUnreadable(); }}>Unreadable</button></div></div>;
}

export function OcrStatus({ result, error, onQueue }: { result: OcrResult | null; error: string; onQueue: () => void }) {
  return <div className="ocr-status"><strong>OCR</strong> <JobStatus result={result} /> {error && <span role="alert">{error}</span>}<button type="button" disabled={!result || ["queued", "running"].includes(result.job?.status ?? "")} onClick={onQueue}>{result?.job?.status === "failed" ? "Retry OCR" : "Run OCR"}</button></div>;
}
