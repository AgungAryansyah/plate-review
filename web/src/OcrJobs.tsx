import { useCallback, useEffect, useRef, useState } from "react";
import { api, json } from "./api";
import type { BoxClip } from "./box-contracts";
import "./OcrJobs.css";

export interface OcrCrop { frame: number; timestamp_ms: number; box: [number, number, number, number]; sharpness: number; text: string; confidence: number }
export interface OcrSuggestion {
  id: string;
  text: string;
  confidence: number;
  crops: OcrCrop[];
  mfsr_data_url?: string;
  mfsr_text?: string;
  mfsr_confidence?: number;
  best_crop_index?: number;
  readability_score?: number;
  lighting?: "dark" | "day";
  mean_luma?: number;
}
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

const DEFAULT_VISIBLE_CROPS = 2;
const ocrPrefetchCache = new Map<string, Promise<OcrResult>>();

function preloadOcrCrops(clipId: string, result: OcrResult) {
  if (typeof Image === "undefined" || result.stale || !result.suggestions?.length) return;
  let count = 0;
  for (const suggestion of result.suggestions) {
    for (const crop of suggestion.crops.slice(0, DEFAULT_VISIBLE_CROPS)) {
      if (count >= 6) return;
      const [x1, y1, x2, y2] = crop.box;
      const params = new URLSearchParams({
        timestamp_ms: String(Math.round(crop.timestamp_ms)),
        x1: String(Math.floor(x1)),
        y1: String(Math.floor(y1)),
        x2: String(Math.ceil(x2)),
        y2: String(Math.ceil(y2)),
      });
      const img = new Image();
      img.decoding = "async";
      img.src = `/api/boxes/clips/${encodeURIComponent(clipId)}/frame?${params.toString()}`;
      count++;
    }
  }
}

export function prefetchOcr(id: string, model: string) {
  if (!id || !model) return;
  const key = `${id}:${model}`;
  if (ocrPrefetchCache.has(key)) return;
  if (ocrPrefetchCache.size >= 6) {
    const oldest = ocrPrefetchCache.keys().next().value;
    if (oldest) ocrPrefetchCache.delete(oldest);
  }
  const req = api<OcrResult>(`/api/boxes/clips/${encodeURIComponent(id)}/ocr?model=${encodeURIComponent(model)}`)
    .then((res) => {
      preloadOcrCrops(id, res);
      return res;
    })
    .catch((err) => {
      ocrPrefetchCache.delete(key);
      throw err;
    });
  ocrPrefetchCache.set(key, req);
  void req.catch(() => {});
}

export function useOcr(id: string | null, model: string) {
  const currentRequest = useRef({ id, model });
  currentRequest.current = { id, model };
  const [result, setResult] = useState<OcrResult | null>(null);
  const [error, setError] = useState("");
  const refresh = useCallback(async (usePrefetch = false) => {
    if (!id || !model) return;
    try {
      const key = `${id}:${model}`;
      const prefetched = usePrefetch ? ocrPrefetchCache.get(key) : undefined;
      if (prefetched) ocrPrefetchCache.delete(key);
      const next = prefetched
        ? await prefetched
        : await api<OcrResult>(`/api/boxes/clips/${encodeURIComponent(id)}/ocr?model=${encodeURIComponent(model)}`);
      if (currentRequest.current.id === id && currentRequest.current.model === model) { setResult(next); setError(""); }
    } catch (reason) { if (currentRequest.current.id === id && currentRequest.current.model === model) setError(reason instanceof Error ? reason.message : "Could not load OCR status"); }
  }, [id, model]);
  useEffect(() => { setResult(null); setError(""); if (!id || !model) return; void refresh(true); }, [id, model, refresh]);
  const jobStatus = result?.job?.status;
  useEffect(() => {
    if (!id || !model || (jobStatus !== "queued" && jobStatus !== "running")) return;
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [id, model, jobStatus, refresh]);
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

function formatDuration(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds)) return "Unknown";
  const value = Math.max(0, Math.round(seconds));
  if (value < 60) return `${value}s`;
  return `${Math.floor(value / 60)}m ${String(value % 60).padStart(2, "0")}s`;
}

function jobState(result: OcrResult | null | undefined) {
  if (result === undefined) return "loading";
  if (result === null) return "unavailable";
  if (result.stale) return "stale";
  return result.job?.status ?? "waiting";
}

function JobStatus({ result }: { result: OcrResult | null | undefined }) {
  const state = jobState(result);
  const labels: Record<string, string> = { loading: "Loading", unavailable: "Status unavailable", waiting: "Not queued", queued: "Queued", running: "Running", complete: "Complete", failed: "Failed", stale: "Results out of date" };
  const job = result?.job;
  const percent = Math.max(0, Math.min(100, Math.round((job?.progress ?? 0) * 100)));
  return <div className="ocr-job-status"><div className="ocr-job-status-head"><span className={`ocr-state ocr-state-${state}`}>{labels[state] ?? state}</span>{job && <strong>{percent}%</strong>}</div>
    {job && <><progress aria-label="OCR progress" max="100" value={percent} /><div className="ocr-job-phase">{job.phase || job.status}</div><div className="ocr-job-metrics"><span>{job.total > 0 ? `${job.completed ?? 0} / ${job.total} completed` : "Total unknown"}</span><span>Elapsed {formatDuration(job.elapsed_seconds)}</span><span>ETA {formatDuration(job.eta_seconds)}</span></div>{job.error && <p className="ocr-job-error" role="alert">{job.error}</p>}</>}
  </div>;
}

export function OcrQueue({ clips, models, onOpenClip }: { clips: BoxClip[]; models: ReturnType<typeof useOcrModels>; onOpenClip: (clip: BoxClip) => void }) {
  const eligible = clips.filter((clip) => clip.status === "complete");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("all");
  const [results, setResults] = useState<Record<string, OcrResult | null>>({});
  const modelRef = useRef(models.model);
  modelRef.current = models.model;
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    if (!models.model) return;
    try {
      const statuses = await api<Record<string, OcrResult>>(`/api/boxes/ocr/statuses?model=${encodeURIComponent(models.model)}`);
      if (modelRef.current === models.model) setResults(Object.fromEntries(eligible.map((clip) => [clip.id, statuses[clip.id] ?? null])));
    } catch {
      if (modelRef.current === models.model) setResults(Object.fromEntries(eligible.map((clip) => [clip.id, null])));
    }
  }, [clips, models.model]);
  useEffect(() => { setResults({}); }, [models.model]);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 5000); return () => clearInterval(timer); }, [refresh]);
  const backlog = eligible.filter((clip) => { const item = results[clip.id]; return item && (!item.job || item.job.status === "failed" || item.stale); });
  const counts = eligible.reduce<Record<string, number>>((all, clip) => { const state = jobState(results[clip.id]); all[state] = (all[state] ?? 0) + 1; return all; }, {});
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
    {message && <p role="status">{message}</p>}
    {(counts.loading ?? 0) > 0 && <p role="status">Loading job statuses…</p>}
    <div className="ocr-summary" aria-label="OCR job summary">{[["Running", counts.running], ["Queued", counts.queued], ["Complete", counts.complete], ["Need attention", (counts.failed ?? 0) + (counts.stale ?? 0) + (counts.unavailable ?? 0)], ["Not queued", counts.waiting]].map(([label, count]) => <div key={label}><strong>{count ?? 0}</strong><span>{label}</span></div>)}</div>
    <label className="ocr-filter">Show jobs <select aria-label="Filter OCR jobs" value={filter} onChange={(event) => setFilter(event.target.value)}><option value="all">All jobs</option><option value="running">Running</option><option value="queued">Queued</option><option value="complete">Complete</option><option value="attention">Need attention</option><option value="waiting">Not queued</option></select></label>
    {eligible.length === 0 ? <p>No segmented clips available.</p> : <div className="ocr-job-list">{eligible.filter((clip) => { const state = jobState(results[clip.id]); return filter === "all" || state === filter || (filter === "attention" && ["failed", "stale", "unavailable"].includes(state)); }).map((clip) => <article className="ocr-job-card" key={clip.id}><label className="ocr-job-name"><input type="checkbox" aria-label={`Select ${clip.name} for OCR`} checked={selected.has(clip.id)} disabled={busy || ["queued", "running"].includes(results[clip.id]?.job?.status ?? "")} onChange={(event) => setSelected((current) => { const next = new Set(current); if (event.target.checked) next.add(clip.id); else next.delete(clip.id); return next; })} /><strong>{clip.name}</strong></label><JobStatus result={results[clip.id]} /><button className="secondary-button ocr-review-button" type="button" onClick={() => onOpenClip(clip)}>Review clip</button></article>)}</div>}</section>;
}

export function PlateCrop({ clipId, timestampMs, box, label }: { clipId: string; width?: number; height?: number; timestampMs: number; box: [number, number, number, number]; label: string }) {
  const [failed, setFailed] = useState(false);
  const [x1, y1, x2, y2] = box;
  const cropWidth = Math.max(1, x2 - x1);
  const cropHeight = Math.max(1, y2 - y1);
  if (failed) return <p role="status">Plate image unavailable.</p>;
  const params = new URLSearchParams({
    timestamp_ms: String(Math.round(timestampMs)),
    x1: String(Math.floor(x1)),
    y1: String(Math.floor(y1)),
    x2: String(Math.ceil(x2)),
    y2: String(Math.ceil(y2)),
  });
  return <img src={`/api/boxes/clips/${encodeURIComponent(clipId)}/frame?${params.toString()}`} alt={label} loading="lazy" decoding="async" style={{ aspectRatio: `${cropWidth} / ${cropHeight}` }} onError={() => setFailed(true)} />;
}

export function OcrTrack({ clipId, width, height, suggestion, stale, disabled = false, showMissing = false, onAccept, onUnreadable }: { clipId: string; width: number; height: number; suggestion?: OcrSuggestion; stale: boolean; disabled?: boolean; showMissing?: boolean; onAccept: (text: string) => void; onUnreadable: () => void }) {
  const [showAllCrops, setShowAllCrops] = useState(false);
  useEffect(() => { setShowAllCrops(false); }, [clipId, suggestion?.id]);
  if (!suggestion && !showMissing) return null;
  const crops = suggestion ? (showAllCrops ? suggestion.crops : suggestion.crops.slice(0, DEFAULT_VISIBLE_CROPS)) : [];
  const hasMoreCrops = (suggestion?.crops.length ?? 0) > DEFAULT_VISIBLE_CROPS;
  return <div className="ocr-suggestion"><span>{suggestion ? <>OCR: {suggestion.text || "No text"} · {Math.round(suggestion.confidence * 100)}%{stale && " · out of date"}</> : "OCR suggestion unavailable"}</span>{suggestion && <div className="ocr-crops">{crops.map((crop, index) => <PlateCrop key={`${clipId}-${crop.frame}-${index}`} clipId={clipId} width={width} height={height} timestampMs={crop.timestamp_ms} box={crop.box} label={`Plate crop at frame ${crop.frame}: ${crop.text || "no text"}`} />)}</div>}{!suggestion?.crops.length && <span>OCR images unavailable</span>}<div>{hasMoreCrops && <button className="secondary-button" type="button" onClick={(event) => { event.stopPropagation(); setShowAllCrops((value) => !value); }}>{showAllCrops ? "Show fewer crops" : `Show all ${suggestion?.crops.length} crops`}</button>}<button className="secondary-button" type="button" disabled={disabled || stale || !suggestion?.text} onClick={(event) => { event.stopPropagation(); if (suggestion?.text) onAccept(suggestion.text); }}>Accept suggestion</button><button className="secondary-button" type="button" disabled={disabled} onClick={(event) => { event.stopPropagation(); onUnreadable(); }}>Unreadable</button></div></div>;
}

export function OcrStatus({ result, error, onQueue }: { result: OcrResult | null; error: string; onQueue: () => void }) {
  return <div className="ocr-status"><strong>OCR</strong> <JobStatus result={result} /> {error && <span role="alert">{error}</span>}<button className="secondary-button" type="button" disabled={!result || ["queued", "running"].includes(result.job?.status ?? "")} onClick={onQueue}>{result?.job?.status === "failed" ? "Retry OCR" : "Run OCR"}</button></div>;
}
