import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { api, json } from "./api";
import { clearBoxDraft, readBoxDraft, writeBoxDraft } from "./box-draft";
import type { BoxDraft } from "./box-draft";
import type { BoxClip, BoxClipDetail, BoxDoneResult, BoxSaveResult, BoxSettings, BoxTrack, Detection } from "./box-contracts";
import "./BoxReview.css";
import { ModelSelector, OcrQueue, OcrStatus, OcrTrack, PlateCrop, prefetchOcr, useOcr, useOcrModels } from "./OcrJobs";
import {
  NationwideDeck,
  NationwideProgressBar,
  extractNationwideLighting,
  extractNationwideQuality,
  pickDiverseNextNationwideClip,
} from "./NationwideDeck";

const CANDIDATES_PER_PAGE = 24;
const PLAYBACK_RATES = [0.25, 0.5, 1, 2, 4] as const;
const PREVIEW_FPS_OPTIONS = [2, 5, 10, 15] as const;
const AUTO_ACCEPT_MIN_CONFIDENCE = 0.85;
const cameraCollator = new Intl.Collator(undefined, { numeric: true });

function isAutoClip(clip: BoxClip): boolean {
  return clip.export_job_id.startsWith("autolabel-");
}

function isNationwideClip(clip: BoxClip): boolean {
  return clip.export_job_id.startsWith("nationwide-");
}

function autoSourceOf(clip: BoxClip): "codex" | "student" {
  return clip.export_job_id.startsWith("autolabel-codex") ? "codex" : "student";
}

function extractCameraId(name: string): string | null {
  const nw = /^nw-([a-z0-9-]+?)_/i.exec(name);
  if (nw) return nw[1].toLowerCase();
  const match = /^camera-(\d+)/i.exec(name);
  return match ? `camera-${match[1]}` : null;
}

function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function size(bytes: number) { return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`; }
function median(values: number[]) { return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]; }

function filteredDetections(track: BoxTrack, settings: BoxSettings, width: number, height: number): Detection[] {
  const raw = track.detections.filter((d) => d.confidence >= settings.min_confidence &&
    (d.x_max - d.x_min) * (d.y_max - d.y_min) <= width * height * settings.max_area_fraction)
    .slice().sort((a, b) => a.frame - b.frame);
  if (raw.length < settings.minimum_frames) return [];
  let left = 0, right = 0;
  const filtered = raw.flatMap((d) => {
    while (left < raw.length && raw[left].frame < d.frame - settings.smoothing_radius) left++;
    while (right < raw.length && raw[right].frame <= d.frame + settings.smoothing_radius) right++;
    const near = raw.slice(left, right);
    const box = [d.x_min, d.y_min, d.x_max - d.x_min, d.y_max - d.y_min];
    const med = [
      median(near.map((other) => other.x_min)), median(near.map((other) => other.y_min)),
      median(near.map((other) => other.x_max - other.x_min)), median(near.map((other) => other.y_max - other.y_min)),
    ];
    const tooLargeOrSmall = near.length >= 3 && (
      box[2] > med[2] * settings.max_size_ratio || box[3] > med[3] * settings.max_size_ratio ||
      box[2] * settings.max_size_ratio < med[2] || box[3] * settings.max_size_ratio < med[3]);
    if (tooLargeOrSmall) return [];
    if (settings.smoothing_radius > 0 && settings.jitter_px > 0 && box.every((v, i) => Math.abs(v - med[i]) <= settings.jitter_px)) {
      return [{ ...d, x_min: med[0], y_min: med[1], x_max: med[0] + med[2], y_max: med[1] + med[3] }];
    }
    return [d];
  });
  return filtered.length >= settings.minimum_frames ? filtered : [];
}

function editableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

function toTrackChoices(tracks: Pick<BoxTrack, "id" | "selected" | "plate_text">[]): BoxDraft["tracks"] {
  return tracks.map(({ id, selected, plate_text }) => ({ id, selected, plate_text }));
}

export default function BoxReview({
  onBack,
  mode = "boxes",
  keybindings = false,
  libraryResetSeq = 0,
  onDetailChange,
}: {
  onBack: () => void;
  mode?: "boxes" | "auto" | "nationwide";
  keybindings?: boolean;
  libraryResetSeq?: number;
  onDetailChange?: (hasDetail: boolean, clipName: string | null) => void;
}) {
  const isAutoMode = mode === "auto";
  const isNationwideMode = mode === "nationwide";
  const isAutoLikeMode = isAutoMode || isNationwideMode;
  const [clips, setClips] = useState<BoxClip[]>([]);
  const [libraryView, setLibraryView] = useState<"clips" | "ocr">("clips");
  const [statusFilter, setStatusFilter] = useState<"all" | "complete" | "closed_without_export" | "need_label" | "failed" | "unsegmented" | "processing">(isAutoLikeMode ? "need_label" : "all");
  const [sourceFilter, setSourceFilter] = useState<"all" | "student" | "codex">("all");
  const [cameraFilter, setCameraFilter] = useState<string>("all");
  const [clipSearch, setClipSearch] = useState("");
  const [dashboardOpen, setDashboardOpen] = useState(isAutoLikeMode);
  const [dashboardScope, setDashboardScope] = useState<"all" | "tab">(isNationwideMode ? "tab" : "all");
  const [selectedClipIds, setSelectedClipIds] = useState<Set<string>>(new Set());
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [detail, setDetail] = useState<BoxClipDetail | null>(null);
  const [nationwideDeckOpen, setNationwideDeckOpen] = useState(isNationwideMode);
  const [diverseNextClipId, setDiverseNextClipId] = useState<string | null>(null);
  const ocrModels = useOcrModels();
  const ocr = useOcr(detail?.clip.id ?? null, ocrModels.model);
  const [tracksExpanded, setTracksExpanded] = useState(false);
  const [returnToCandidates, setReturnToCandidates] = useState(false);
  const [candidatePage, setCandidatePage] = useState(0);
  const candidateReturn = useRef<{ trackId: string | null; page: number; scrollTop: number; windowY: number } | null>(null);
  const pendingRestoreReturn = useRef(false);
  const pendingFocusTrack = useRef<{ trackId: string; focusInput: boolean; selectInput: boolean; block: ScrollLogicalPosition } | null>(null);
  const candidateScreenRef = useRef<HTMLElement>(null);
  const [selectedTrack, setSelectedTrack] = useState<string | null>(null);
  const [settings, setSettings] = useState<BoxSettings>({ min_confidence: 0.45, jitter_px: 3, smoothing_radius: 2, minimum_frames: 2, max_area_fraction: 0.08, max_size_ratio: 3 });
  const [tracks, setTracks] = useState<BoxTrack[]>([]);
  const [currentMs, setCurrentMs] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [reviewMessage, setReviewMessage] = useState("");
  const [draftWarning, setDraftWarning] = useState("");
  const [draftConflict, setDraftConflict] = useState<BoxDraft | null>(null);
  const [invalidDraft, setInvalidDraft] = useState(false);
  const draftVersions = useRef<Record<string, number>>({});
  const liveDrafts = useRef<Record<string, BoxDraft>>({});
  const draftStorageFailed = useRef<Record<string, boolean>>({});
  const activeClip = useRef<string | null>(null);
  const [doneMessage, setDoneMessage] = useState("");
  const [error, setError] = useState("");
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [bgSyncError, setBgSyncError] = useState("");
  const detailPrefetchRef = useRef<Map<string, Promise<BoxClipDetail>>>(new Map());
  const inFlightSavesRef = useRef<Map<string, Promise<void>>>(new Map());
  const [videoFailed, setVideoFailed] = useState(false);
  const [framePreview, setFramePreview] = useState(false);
  const [decodedFrame, setDecodedFrame] = useState<{ src: string; clipId: string; timestampMs: number } | null>(null);
  const [frameLoading, setFrameLoading] = useState(false);
  const [showBoxes, setShowBoxes] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [previewFps, setPreviewFps] = useState<number>(5);
  const [jobLogOpen, setJobLogOpen] = useState(false);
  const framePreviewTime = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const trackInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const trackRowRefs = useRef<Record<string, HTMLElement | null>>({});
  const panOrigin = useRef<{ x: number; y: number; panX: number; panY: number; trackId: string | null } | null>(null);
  const didPan = useRef(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const requestSeq = useRef(0);

  const refreshClips = useCallback(async () => {
    try { setClips(await api<BoxClip[]>("/api/boxes/clips")); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load clips"); }
  }, []);

  const updateClipInList = useCallback((clipId: string, patch: Partial<BoxClip>) => {
    setClips((current) => current.map((item) => (item.id === clipId ? { ...item, ...patch } : item)));
  }, []);

  const scopedClips = useMemo(
    () => clips.filter((clip) => (
      isNationwideMode
        ? isNationwideClip(clip)
        : isAutoMode
          ? isAutoClip(clip)
          : !isAutoClip(clip) && !isNationwideClip(clip)
    )),
    [clips, isAutoMode, isNationwideMode],
  );
  const availableCameras = useMemo(() => {
    const cams = new Set<string>();
    for (const clip of scopedClips) {
      const cam = extractCameraId(clip.name);
      if (cam) cams.add(cam);
    }
    return [...cams].sort((a, b) => cameraCollator.compare(a, b));
  }, [scopedClips]);
  const queueableIds = scopedClips.filter((clip) => clip.status === "unsegmented" || clip.status === "failed").map((clip) => clip.id);
  const reviewState = (clip: BoxClip) => clip.status === "complete" ? clip.review_state ?? "need_label" : clip.status === "queued" || clip.status === "running" ? "processing" : clip.status;
  const filteredClips = useMemo(() => {
    const query = clipSearch.trim().toLowerCase();
    return scopedClips.filter((clip) => {
      if (statusFilter !== "all" && reviewState(clip) !== statusFilter) return false;
      if (isAutoMode && sourceFilter !== "all" && autoSourceOf(clip) !== sourceFilter) return false;
      if (cameraFilter !== "all" && extractCameraId(clip.name) !== cameraFilter) return false;
      if (isAutoLikeMode && query && !clip.name.toLowerCase().includes(query)) return false;
      return true;
    });
  }, [cameraFilter, clipSearch, isAutoLikeMode, isAutoMode, scopedClips, sourceFilter, statusFilter]);
  const autoSourceCounts = useMemo(() => {
    let student = 0;
    let codex = 0;
    for (const clip of scopedClips) {
      if (autoSourceOf(clip) === "codex") codex++;
      else student++;
    }
    return { student, codex };
  }, [scopedClips]);
  const cameraDistribution = useMemo(() => {
    const source = dashboardScope === "all" ? clips : scopedClips;
    const byCam = new Map<string, { camera: string; total: number; complete: number; unreadable: number; needLabel: number; other: number; manual: number; auto: number }>();
    for (const clip of source) {
      const cam = extractCameraId(clip.name) ?? "other";
      let entry = byCam.get(cam);
      if (!entry) {
        entry = { camera: cam, total: 0, complete: 0, unreadable: 0, needLabel: 0, other: 0, manual: 0, auto: 0 };
        byCam.set(cam, entry);
      }
      entry.total++;
      if (isAutoClip(clip)) entry.auto++; else entry.manual++;
      const st = reviewState(clip);
      if (st === "complete") entry.complete++;
      else if (st === "closed_without_export") entry.unreadable++;
      else if (st === "need_label") entry.needLabel++;
      else entry.other++;
    }
    const rows = [...byCam.values()].sort((a, b) => cameraCollator.compare(a.camera, b.camera));
    const maxTotal = rows.reduce((m, r) => Math.max(m, r.total), 1);
    const totals = rows.reduce(
      (acc, r) => ({
        total: acc.total + r.total,
        complete: acc.complete + r.complete,
        unreadable: acc.unreadable + r.unreadable,
        needLabel: acc.needLabel + r.needLabel,
        manual: acc.manual + r.manual,
        auto: acc.auto + r.auto,
      }),
      { total: 0, complete: 0, unreadable: 0, needLabel: 0, manual: 0, auto: 0 },
    );
    return { rows, maxTotal, totals };
  }, [clips, dashboardScope, scopedClips]);
  const autoCounts = useMemo(() => {
    let complete = 0;
    let needLabel = 0;
    let closed = 0;
    for (const clip of scopedClips) {
      const state = reviewState(clip);
      if (state === "complete") complete++;
      else if (state === "closed_without_export") closed++;
      else if (state === "need_label") needLabel++;
    }
    return { complete, needLabel, closed };
  }, [scopedClips]);
  const runBatch = async (ids: string[]) => {
    if (!ids.length || batchProgress) return;
    setBatchProgress({ done: 0, total: ids.length }); setError("");
    let done = 0;
    const failures: string[] = [];
    for (const id of ids) {
      try {
        await api(`/api/boxes/clips/${encodeURIComponent(id)}/segment`, json("POST", {}));
        setClips((current) => current.map((clip) => clip.id === id ? { ...clip, status: "queued", progress: 0, error: null } : clip));
      } catch (reason) {
        failures.push(`${id}: ${reason instanceof Error ? reason.message : "could not queue"}`);
      }
      done++;
      setBatchProgress({ done, total: ids.length });
    }
    setSelectedClipIds(new Set());
    await refreshClips();
    setBatchProgress(null);
    if (failures.length) setError(`Could not queue ${failures.length} clip(s): ${failures.join("; ")}`);
  };

  const toggleClipSelection = (id: string) => setSelectedClipIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const setZoomAt = useCallback((nextZoom: number, x = 0, y = 0) => {
    const next = Math.max(1, Math.min(8, Number(nextZoom.toFixed(2))));
    if (next === 1) { setPan({ x: 0, y: 0 }); setZoom(next); return; }
    const ratio = next / zoom;
    setPan((current) => ({ x: x - ratio * (x - current.x), y: y - ratio * (y - current.y) }));
    setZoom(next);
  }, [zoom]);
  const focusTrackInput = useCallback((trackId: string) => {
    setSelectedTrack(trackId);
    const index = tracks.findIndex((track) => track.id === trackId);
    const targetPage = index >= 0 ? Math.floor(index / CANDIDATES_PER_PAGE) : 0;
    if (targetPage !== Math.min(candidatePage, Math.max(0, Math.ceil(tracks.length / CANDIDATES_PER_PAGE) - 1))) {
      pendingFocusTrack.current = { trackId, focusInput: true, selectInput: false, block: "center" };
      setCandidatePage(targetPage);
      return;
    }
    trackRowRefs.current[trackId]?.scrollIntoView?.({ block: "center" });
    const input = trackInputRefs.current[trackId];
    if (input && !input.disabled) {
      input.focus();
      const len = input.value.length;
      input.setSelectionRange?.(len, len);
    }
  }, [candidatePage, tracks]);
  const onStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointerButton = (event as ReactPointerEvent<HTMLDivElement> & { button?: number }).button;
    if (zoom <= 1 || (pointerButton !== undefined && pointerButton !== 0)) return;
    const trackGroup = (event.target as Element).closest<SVGGElement>("[data-track-id]");
    panOrigin.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y, trackId: trackGroup?.dataset.trackId ?? null };
    didPan.current = false;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = panOrigin.current;
    if (!origin) return;
    const dx = event.clientX - origin.x, dy = event.clientY - origin.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) didPan.current = true;
    setPan({ x: origin.panX + dx, y: origin.panY + dy });
  };
  const onStagePointerUp = () => {
    const origin = panOrigin.current;
    panOrigin.current = null;
    if (origin && !didPan.current && origin.trackId) focusTrackInput(origin.trackId);
    if (didPan.current) window.setTimeout(() => { didPan.current = false; }, 120);
  };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      setZoomAt(zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12), event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
    };
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [setZoomAt, zoom]);

  const loadDetail = useCallback(async (id: string, quiet = false) => {
    const seq = ++requestSeq.current;
    if (!quiet) { setLoading(true); setError(""); }
    try {
      const pendingSave = inFlightSavesRef.current.get(id);
      if (pendingSave) await pendingSave;
      if (seq !== requestSeq.current) return;
      const prefetched = !quiet ? detailPrefetchRef.current.get(id) : undefined;
      if (prefetched) detailPrefetchRef.current.delete(id);
      const loaded = prefetched
        ? await prefetched
        : await api<BoxClipDetail>(`/api/boxes/clips/${encodeURIComponent(id)}`);
      if (seq !== requestSeq.current) return;
      setDetail(loaded);
      activeClip.current = id;
      const result = readBoxDraft(id);
      const draft = draftStorageFailed.current[id] && liveDrafts.current[id] ? liveDrafts.current[id] : result.status === "ok" ? result.draft : null;
      const sameTracks = draft && draft.tracks.length === loaded.tracks.length && loaded.tracks.every((track) => draft.tracks.some((choice) => choice.id === track.id));
      const restored = draft && draft.revision === loaded.revision && sameTracks ? draft : null;
      const choices = new Map(restored?.tracks.map((track) => [track.id, track]) ?? []);
      const nextTracks = loaded.tracks.map((track) => ({ ...track, ...choices.get(track.id) }));
      const nextSettings = restored?.settings ?? loaded.settings;
      setTracks(nextTracks); setSettings(nextSettings);
      liveDrafts.current[id] = { revision: loaded.revision, tracks: toTrackChoices(nextTracks), settings: nextSettings };
      setDraftConflict(draft && !restored ? draft : null);
      setInvalidDraft(result.status === "invalid");
      setDraftWarning(draftStorageFailed.current[id] ? "Browser draft could not be saved. Save your review to the server before leaving." : result.status === "unavailable" ? "Browser draft storage is unavailable. Save your review to the server before leaving." : result.status === "invalid" ? "The local draft could not be read. It has been kept in this browser; editing is paused to protect it." : "");
      setSelectedTrack((current) => current && loaded.tracks.some((track) => track.id === current) ? current : loaded.tracks[0]?.id ?? null);
      setVideoFailed(false);
    } catch (reason) { if (!quiet) setError(reason instanceof Error ? reason.message : "Could not open this clip"); }
    finally { if (!quiet && seq === requestSeq.current) setLoading(false); }
  }, []);

  useEffect(() => { void refreshClips(); }, [refreshClips]);
  useEffect(() => {
    if (detail) return;
    const hasActive = clips.some((item) => item.status === "queued" || item.status === "running");
    const timer = window.setInterval(() => void refreshClips(), hasActive ? 5000 : 60000);
    return () => clearInterval(timer);
  }, [clips, detail, refreshClips]);
  useEffect(() => {
    if (pendingSyncCount === 0) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [pendingSyncCount]);
  useEffect(() => {
    if (!detail || (detail.clip.status !== "queued" && detail.clip.status !== "running")) return;
    const timer = window.setInterval(() => { void refreshClips(); void loadDetail(detail.clip.id, true); }, 1200);
    return () => clearInterval(timer);
  }, [detail, loadDetail, refreshClips]);

  const overlayTimestampMs = framePreview || videoFailed
    ? decodedFrame && detail && decodedFrame.clipId === detail.clip.id ? decodedFrame.timestampMs : null
    : currentMs;
  const activeDetection = (usable: Detection[]): Detection | undefined => {
    if (!detail || overlayTimestampMs === null || !usable.length) return undefined;
    const nearest = usable.reduce((best, item) => Math.abs(item.timestamp_ms - overlayTimestampMs) < Math.abs(best.timestamp_ms - overlayTimestampMs) ? item : best);
    return Math.abs(nearest.timestamp_ms - overlayTimestampMs) <= 500 / detail.meta.fps + 2 ? nearest : undefined;
  };

  const filteredDetectionsById = useMemo(() => {
    if (!detail) return new Map<string, Detection[]>();
    return new Map(detail.tracks.map((track) => [track.id, filteredDetections(track, settings, detail.meta.width, detail.meta.height)]));
  }, [detail?.tracks, settings, detail?.meta.width, detail?.meta.height]);
  const suggestionsById = useMemo(
    () => new Map((ocr.result?.suggestions ?? []).map((item) => [item.id, item])),
    [ocr.result],
  );
  const totalCandidatePages = Math.max(1, Math.ceil(tracks.length / CANDIDATES_PER_PAGE));
  const safeCandidatePage = Math.min(candidatePage, totalCandidatePages - 1);
  const candidatePageStart = safeCandidatePage * CANDIDATES_PER_PAGE;
  const pagedTracks = useMemo(
    () => tracks.slice(candidatePageStart, candidatePageStart + CANDIDATES_PER_PAGE),
    [candidatePageStart, tracks],
  );
  const jobIsActive = detail?.clip.status === "queued" || detail?.clip.status === "running";
  const persistDraft = (id: string, draft: BoxDraft) => {
    liveDrafts.current[id] = draft;
    draftVersions.current[id] = (draftVersions.current[id] ?? 0) + 1;
    draftStorageFailed.current[id] = !writeBoxDraft(id, draft);
    if (draftStorageFailed.current[id]) setDraftWarning("Browser draft could not be saved. Save your review to the server before leaving.");
    else setDraftWarning("");
  };
  const updateTrack = (id: string, change: Partial<BoxTrack>) => {
    if (!detail || draftConflict || invalidDraft || finalizing) return;
    setReviewMessage("");
    const current = liveDrafts.current[detail.clip.id];
    const choiceMap = current ? new Map(current.tracks.map((choice) => [choice.id, choice])) : null;
    const next = tracks.map((track) => {
      const choice = choiceMap?.get(track.id);
      return track.id === id ? { ...track, ...choice, ...change } : choice ? { ...track, ...choice } : track;
    });
    const choices = (current?.tracks ?? toTrackChoices(tracks)).map((track) => track.id === id ? { ...track, ...change } : track);
    persistDraft(detail.clip.id, { revision: current?.revision ?? detail.revision, tracks: choices, settings: current?.settings ?? settings });
    setTracks(next);
  };
  const updateSetting = (key: keyof BoxSettings, value: number) => {
    if (!detail || draftConflict || invalidDraft || finalizing) return;
    const current = liveDrafts.current[detail.clip.id];
    const next = { ...(current?.settings ?? settings), [key]: value };
    persistDraft(detail.clip.id, { revision: current?.revision ?? detail.revision, tracks: current?.tracks ?? toTrackChoices(tracks), settings: next });
    setSettings(next);
  };
  const highConfidenceFillableCount = useMemo(() => {
    if (ocr.result?.stale) return 0;
    let count = 0;
    for (const track of tracks) {
      if (track.plate_text.trim()) continue;
      const suggestion = suggestionsById.get(track.id);
      if (suggestion?.text?.trim() && suggestion.confidence >= AUTO_ACCEPT_MIN_CONFIDENCE) count++;
    }
    return count;
  }, [ocr.result?.stale, suggestionsById, tracks]);
  const acceptHighConfidenceOcr = () => {
    if (!detail || draftConflict || invalidDraft || finalizing || jobIsActive || ocr.result?.stale) return;
    const current = liveDrafts.current[detail.clip.id];
    const choiceMap = current ? new Map(current.tracks.map((choice) => [choice.id, choice])) : null;
    let filled = 0;
    const next = tracks.map((track) => {
      const base = choiceMap?.get(track.id) ? { ...track, ...choiceMap.get(track.id) } : track;
      if (base.plate_text.trim()) return base;
      const suggestion = suggestionsById.get(track.id);
      if (suggestion?.text?.trim() && suggestion.confidence >= AUTO_ACCEPT_MIN_CONFIDENCE) {
        filled++;
        return { ...base, plate_text: suggestion.text.trim(), selected: true };
      }
      return base;
    });
    if (!filled) return;
    persistDraft(detail.clip.id, { revision: current?.revision ?? detail.revision, tracks: toTrackChoices(next), settings: current?.settings ?? settings });
    setTracks(next);
    setReviewMessage(`Filled ${filled} high-confidence OCR suggestion${filled === 1 ? "" : "s"}. Review before clicking Done.`);
  };

  useEffect(() => {
    if ((!framePreview && !videoFailed) || !playing || !detail) { framePreviewTime.current = null; return; }
    const stepMs = Math.max(1, Math.round(1000 / previewFps));
    const pollMs = Math.max(16, Math.min(50, Math.floor(stepMs / 2)));
    let timer: number;
    const tick = () => {
      const now = performance.now();
      if (framePreviewTime.current === null) framePreviewTime.current = now;
      const elapsed = now - framePreviewTime.current;
      if (elapsed >= stepMs) {
        const delta = Math.max(stepMs, Math.floor(elapsed / stepMs) * stepMs);
        framePreviewTime.current = now;
        setCurrentMs((ms) => {
          const next = Math.min(detail.clip.duration_ms, ms + delta);
          if (next >= detail.clip.duration_ms) setPlaying(false);
          return next;
        });
      }
      timer = window.setTimeout(tick, pollMs);
    };
    timer = window.setTimeout(tick, pollMs);
    return () => clearTimeout(timer);
  }, [detail, framePreview, previewFps, videoFailed, playing]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
  }, [detail?.clip.id, playbackRate]);

  const changePlaybackRate = useCallback((nextRate: number) => {
    setPlaybackRate(nextRate);
    if (videoRef.current) videoRef.current.playbackRate = nextRate;
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video?.requestVideoFrameCallback) return;
    let handle = 0;
    const tick = (_time: number, metadata: VideoFrameCallbackMetadata) => {
      if (!video.paused) setCurrentMs(metadata.mediaTime * 1000);
      handle = video.requestVideoFrameCallback(tick);
    };
    handle = video.requestVideoFrameCallback(tick);
    return () => video.cancelVideoFrameCallback(handle);
  }, [detail?.clip.id]);

  const activeJob = detail?.job;
  const duration = detail?.clip.duration_ms ?? 0;

  const seekToMs = useCallback((targetMs: number) => {
    const clamped = Math.max(0, Math.min(duration, Math.round(targetMs)));
    setCurrentMs(clamped);
    if (videoRef.current) videoRef.current.currentTime = clamped / 1000;
  }, [duration]);

  useEffect(() => {
    if (libraryResetSeq > 0) {
      requestSeq.current++;
      setJobLogOpen(false);
      setDetail(null);
    }
  }, [libraryResetSeq]);
  useEffect(() => {
    if (!detail) {
      activeClip.current = null;
      setTracksExpanded(false);
      setReturnToCandidates(false);
      setCandidatePage(0);
      candidateReturn.current = null;
      pendingRestoreReturn.current = false;
      pendingFocusTrack.current = null;
      setReviewMessage("");
      setDraftConflict(null);
      setInvalidDraft(false);
      setDraftWarning("");
    }
  }, [detail]);
  useLayoutEffect(() => {
    if (pendingRestoreReturn.current && tracksExpanded && candidateScreenRef.current && candidateReturn.current) {
      pendingRestoreReturn.current = false;
      candidateScreenRef.current.scrollTop = candidateReturn.current.scrollTop;
      if (candidateReturn.current.windowY || window.scrollY) window.scrollTo(0, candidateReturn.current.windowY);
    }
    const pendingFocus = pendingFocusTrack.current;
    if (pendingFocus) {
      pendingFocusTrack.current = null;
      trackRowRefs.current[pendingFocus.trackId]?.scrollIntoView?.({ block: pendingFocus.block });
      if (pendingFocus.focusInput) {
        const input = trackInputRefs.current[pendingFocus.trackId];
        if (input && !input.disabled) {
          input.focus();
          if (pendingFocus.selectInput) input.select();
          else {
            const len = input.value.length;
            input.setSelectionRange?.(len, len);
          }
        }
      }
    }
  }, [safeCandidatePage, tracksExpanded]);
  useEffect(() => {
    onDetailChange?.(!!detail, detail?.clip.name ?? null);
  }, [detail, onDetailChange]);

  const seekToTrack = useCallback((trackId: string) => {
    const visible = filteredDetectionsById.get(trackId);
    const detections = visible && visible.length > 0 ? visible : tracks.find((t) => t.id === trackId)?.detections;
    if (!detections || detections.length === 0) return;
    const sorted = [...detections].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const target = currentMs >= first.timestamp_ms && currentMs <= last.timestamp_ms
      ? sorted.reduce((best, item) => Math.abs(item.timestamp_ms - currentMs) < Math.abs(best.timestamp_ms - currentMs) ? item : best)
      : first;
    seekToMs(target.timestamp_ms);
  }, [currentMs, filteredDetectionsById, seekToMs, tracks]);

  const cycleTrack = useCallback((delta: number, focusInput = false) => {
    if (tracks.length === 0) return;
    const currentIndex = tracks.findIndex((t) => t.id === selectedTrack);
    const baseIndex = currentIndex === -1 ? (delta > 0 ? -1 : 0) : currentIndex;
    const nextIndex = (baseIndex + delta + tracks.length) % tracks.length;
    const nextId = tracks[nextIndex].id;
    const targetPage = Math.floor(nextIndex / CANDIDATES_PER_PAGE);
    setSelectedTrack(nextId);
    seekToTrack(nextId);
    if (targetPage !== safeCandidatePage) {
      pendingFocusTrack.current = { trackId: nextId, focusInput, selectInput: true, block: "nearest" };
      setCandidatePage(targetPage);
      return;
    }
    trackRowRefs.current[nextId]?.scrollIntoView?.({ block: "nearest" });
    if (focusInput) {
      const input = trackInputRefs.current[nextId];
      if (input && !input.disabled) {
        input.focus();
        input.select();
      }
    }
  }, [safeCandidatePage, seekToTrack, selectedTrack, tracks]);

  const changeCandidatePage = useCallback((nextPage: number) => {
    const clamped = Math.max(0, Math.min(totalCandidatePages - 1, nextPage));
    pendingRestoreReturn.current = false;
    setCandidatePage(clamped);
    if (tracksExpanded && candidateScreenRef.current) candidateScreenRef.current.scrollTop = 0;
  }, [totalCandidatePages, tracksExpanded]);

  const closeCandidateScreen = useCallback((trackId: string | null = selectedTrack, rememberPosition = returnToCandidates) => {
    if (rememberPosition && candidateScreenRef.current) {
      candidateReturn.current = {
        trackId,
        page: safeCandidatePage,
        scrollTop: candidateScreenRef.current.scrollTop,
        windowY: window.scrollY,
      };
    }
    setTracksExpanded(false);
  }, [returnToCandidates, safeCandidatePage, selectedTrack]);

  const save = useCallback(async () => {
    if (!detail || draftConflict || invalidDraft || saving || finalizing) return false;
    const clipId = detail.clip.id;
    const saveVersion = draftVersions.current[clipId] ?? 0;
    setSaving(true); setError(""); setReviewMessage("");
    try {
      const saved = await api<BoxSaveResult>(`/api/boxes/clips/${encodeURIComponent(clipId)}/review`, json("PUT", {
        expected_revision: detail.revision,
        tracks: tracks.map(({ id, selected, plate_text }) => ({ id, selected, plate_text })),
        settings,
      }));
      const hasNewerEdits = (draftVersions.current[clipId] ?? 0) !== saveVersion;
      const latest = liveDrafts.current[clipId];
      if (hasNewerEdits && latest) {
        const updated = { ...latest, revision: saved.revision };
        liveDrafts.current[clipId] = updated;
        draftStorageFailed.current[clipId] = !writeBoxDraft(clipId, updated);
        if (draftStorageFailed.current[clipId] && activeClip.current === clipId) {
          setDraftWarning("Browser draft could not be saved. Save your review to the server before leaving.");
        }
      } else {
        const cleared = clearBoxDraft(clipId);
        if (cleared) draftStorageFailed.current[clipId] = false;
        if (activeClip.current === clipId) {
          setDraftWarning(cleared ? "" : "The saved browser draft could not be cleared.");
          liveDrafts.current[clipId] = { revision: saved.revision, tracks: toTrackChoices(saved.tracks), settings: saved.settings };
        } else if (cleared) {
          delete liveDrafts.current[clipId];
        }
      }
      const reviewStateValue = saved.review_state ?? "need_label";
      updateClipInList(clipId, { review_state: reviewStateValue });
      if (activeClip.current === clipId) {
        setDetail((current) => current && current.clip.id === clipId ? { ...current, revision: saved.revision, clip: { ...current.clip, review_state: reviewStateValue } } : current);
        if (!hasNewerEdits) {
          const savedById = new Map(saved.tracks.map((choice) => [choice.id, choice]));
          setTracks((current) => current.map((track) => {
            const choice = savedById.get(track.id);
            return choice ? { ...track, selected: choice.selected, plate_text: choice.plate_text } : track;
          }));
          setSettings(saved.settings);
        }
        setDoneMessage(""); setReviewMessage(hasNewerEdits ? "Earlier changes saved. Newer edits remain in this browser." : "Review saved.");
      }
      return !hasNewerEdits;
    } catch (reason) {
      if (activeClip.current === clipId) setError(reason instanceof Error ? reason.message : "Review could not be saved");
      return false;
    }
    finally { setSaving(false); }
  }, [detail, draftConflict, finalizing, invalidDraft, saving, settings, tracks, updateClipInList]);

  const segment = async () => {
    if (!detail) return;
    if (!(await save())) return;
    setError("");
    try { await api(`/api/boxes/clips/${encodeURIComponent(detail.clip.id)}/segment`, json("POST", {})); await loadDetail(detail.clip.id); await refreshClips(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Segmentation could not start"); }
  };

  const markDone = useCallback(async (): Promise<boolean> => {
    if (!detail || draftConflict || invalidDraft || saving || finalizing || detail.clip.review_state === "closed_without_export") return false;
    const clipId = detail.clip.id;
    setSaving(true); setFinalizing(true); setError(""); setDoneMessage("");
    try {
      const result = await api<BoxDoneResult>(`/api/boxes/clips/${encodeURIComponent(clipId)}/done`, json("POST", {
        expected_revision: detail.revision,
        tracks: tracks.map(({ id, selected, plate_text }) => ({ id, selected, plate_text })),
        settings,
      }));
      const cleared = clearBoxDraft(clipId);
      if (cleared) draftStorageFailed.current[clipId] = false;
      if (activeClip.current === clipId) {
        liveDrafts.current[clipId] = { revision: result.clip.revision, tracks: toTrackChoices(result.clip.tracks), settings: result.clip.settings };
        setDraftWarning(cleared ? "" : "The saved browser draft could not be cleared.");
        setDetail(result.clip); setTracks(result.clip.tracks); setSettings(result.clip.settings);
        setDoneMessage(`Saved on this PC. Repeating Done replaces the prior files at ${result.saved_to}.`);
      } else if (cleared) {
        delete liveDrafts.current[clipId];
      }
      updateClipInList(clipId, result.clip.clip);
      return true;
    } catch (reason) {
      if (activeClip.current === clipId) { setError(reason instanceof Error ? reason.message : "Could not finish this clip"); await loadDetail(clipId, true); }
      await refreshClips();
      return false;
    }
    finally { setSaving(false); setFinalizing(false); }
  }, [detail, draftConflict, finalizing, invalidDraft, loadDetail, refreshClips, saving, settings, tracks, updateClipInList]);

  const closeReview = useCallback(async (clearTracks = false): Promise<boolean> => {
    if (!detail || draftConflict || invalidDraft || saving || finalizing) return false;
    const clipId = detail.clip.id;
    setSaving(true); setFinalizing(true); setError(""); setDoneMessage("");
    try {
      const saved = await api<BoxClipDetail>(`/api/boxes/clips/${encodeURIComponent(clipId)}/close`, json("POST", {
        expected_revision: detail.revision,
        tracks: tracks.map(({ id, selected, plate_text }) => clearTracks ? { id, selected: false, plate_text: "" } : { id, selected, plate_text }),
        settings,
      }));
      const cleared = clearBoxDraft(clipId);
      if (cleared) draftStorageFailed.current[clipId] = false;
      if (activeClip.current === clipId) {
        liveDrafts.current[clipId] = { revision: saved.revision, tracks: toTrackChoices(saved.tracks), settings: saved.settings };
        setDraftWarning(cleared ? "" : "The saved browser draft could not be cleared.");
        setDetail(saved); setTracks(saved.tracks); setSettings(saved.settings);
        setDoneMessage("Marked unreadable (reviewed, excluded from export).");
      } else if (cleared) {
        delete liveDrafts.current[clipId];
      }
      updateClipInList(clipId, saved.clip);
      return true;
    } catch (reason) {
      if (activeClip.current === clipId) setError(reason instanceof Error ? reason.message : "Could not mark clip unreadable");
      return false;
    }
    finally { setSaving(false); setFinalizing(false); }
  }, [detail, draftConflict, finalizing, invalidDraft, saving, settings, tracks, updateClipInList]);
  const reopenReview = async () => {
    if (!detail || draftConflict || invalidDraft || saving || finalizing) return;
    const clipId = detail.clip.id;
    setSaving(true); setError("");
    try {
      const saved = await api<BoxClipDetail>(`/api/boxes/clips/${encodeURIComponent(clipId)}/reopen`, json("POST", { expected_revision: detail.revision }));
      const current = liveDrafts.current[clipId];
      if (current) {
        const updated = { ...current, revision: saved.revision };
        liveDrafts.current[clipId] = updated;
        const existing = readBoxDraft(clipId);
        if (existing.status === "ok" || draftStorageFailed.current[clipId]) {
          draftStorageFailed.current[clipId] = !writeBoxDraft(clipId, updated);
          if (draftStorageFailed.current[clipId] && activeClip.current === clipId) {
            setDraftWarning("Browser draft could not be saved. Save your review to the server before leaving.");
          }
        }
      }
      if (activeClip.current === clipId) { setDetail(saved); setDoneMessage(""); }
      updateClipInList(clipId, saved.clip);
    } catch (reason) {
      if (activeClip.current === clipId) setError(reason instanceof Error ? reason.message : "Could not reopen review");
    }
    finally { setSaving(false); }
  };

  const selectClip = useCallback((clip: BoxClip) => {
    activeClip.current = null; setDraftConflict(null); setInvalidDraft(false); setDraftWarning("");
    setDetail(null); setTracksExpanded(false); setNationwideDeckOpen(isNationwideMode); setCandidatePage(0); setJobLogOpen(false); setCurrentMs(0); setPlaying(false); setVideoFailed(false);
    setFramePreview(false); setDecodedFrame(null); setShowBoxes(true); setZoom(1); setPan({ x: 0, y: 0 });
    void loadDetail(clip.id);
  }, [isNationwideMode, loadDetail]);

  const needLabelNationwideClips = useMemo(
    () => (isNationwideMode ? scopedClips.filter((clip) => reviewState(clip) === "need_label") : []),
    [isNationwideMode, scopedClips],
  );

  useEffect(() => {
    if (!isNationwideMode || !detail) {
      setDiverseNextClipId(null);
      return;
    }
    const pool = needLabelNationwideClips.filter((c) => c.id !== detail.clip.id);
    if (diverseNextClipId && pool.some((c) => c.id === diverseNextClipId)) return;
    const picked = pickDiverseNextNationwideClip(scopedClips, pool, detail.clip.id);
    setDiverseNextClipId(picked?.id ?? null);
  }, [detail?.clip.id, diverseNextClipId, isNationwideMode, needLabelNationwideClips, scopedClips]);

  const startSmartNationwideReview = useCallback(() => {
    const pool = needLabelNationwideClips.length ? needLabelNationwideClips : filteredClips;
    const picked = pickDiverseNextNationwideClip(scopedClips, pool);
    if (picked) selectClip(picked);
  }, [filteredClips, needLabelNationwideClips, scopedClips, selectClip]);

  const openAdjacentClip = useCallback((delta: -1 | 1) => {
    if (!detail || filteredClips.length === 0) return;
    const currentIndex = filteredClips.findIndex((clip) => clip.id === detail.clip.id);
    const target = currentIndex === -1
      ? filteredClips[0]
      : filteredClips[(currentIndex + delta + filteredClips.length) % filteredClips.length];
    if (target && target.id !== detail.clip.id) {
      selectClip(target);
    }
  }, [detail, filteredClips, selectClip]);

  const nextClipCandidate = useCallback(() => {
    if (!detail) return null;
    if (isNationwideMode) {
      if (diverseNextClipId && diverseNextClipId !== detail.clip.id) {
        const match = scopedClips.find((c) => c.id === diverseNextClipId && reviewState(c) === "need_label");
        if (match) return match;
      }
      return pickDiverseNextNationwideClip(scopedClips, needLabelNationwideClips, detail.clip.id);
    }
    const currentIndex = filteredClips.findIndex((clip) => clip.id === detail.clip.id);
    if (currentIndex === -1) return filteredClips.find((clip) => clip.id !== detail.clip.id) ?? null;
    for (let offset = 1; offset < filteredClips.length; offset++) {
      const candidate = filteredClips[(currentIndex + offset) % filteredClips.length];
      if (candidate.id !== detail.clip.id) return candidate;
    }
    return null;
  }, [detail, diverseNextClipId, filteredClips, isNationwideMode, needLabelNationwideClips, scopedClips]);

  useEffect(() => {
    if (!detail || jobIsActive) return;
    const candidate = nextClipCandidate();
    if (!candidate || candidate.id === detail.clip.id) return;
    const timer = window.setTimeout(() => {
      const nextId = candidate.id;
      if (!detailPrefetchRef.current.has(nextId) && !inFlightSavesRef.current.has(nextId)) {
        if (detailPrefetchRef.current.size >= 4) {
          const oldest = detailPrefetchRef.current.keys().next().value;
          if (oldest) detailPrefetchRef.current.delete(oldest);
        }
        const req = api<BoxClipDetail>(`/api/boxes/clips/${encodeURIComponent(nextId)}`).catch((err) => {
          detailPrefetchRef.current.delete(nextId);
          throw err;
        });
        detailPrefetchRef.current.set(nextId, req);
        void req.catch(() => {});
      }
      if (ocrModels.model) prefetchOcr(nextId, ocrModels.model);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [detail, jobIsActive, nextClipCandidate, ocrModels.model]);

  const queueBackgroundAction = useCallback((
    clipId: string,
    clipName: string,
    prevPatch: Partial<BoxClip>,
    optimisticPatch: Partial<BoxClip>,
    actionLabel: string,
    task: () => Promise<BoxClip>,
  ) => {
    detailPrefetchRef.current.delete(clipId);
    updateClipInList(clipId, optimisticPatch);
    setPendingSyncCount((count) => count + 1);
    let run!: Promise<void>;
    run = (async () => {
      try {
        let confirmed: BoxClip;
        try {
          confirmed = await task();
        } catch (firstErr) {
          const msg = firstErr instanceof Error ? firstErr.message : "";
          const isClientError = /conflict|invalid|include at least|reopen|updated in another|not found/i.test(msg);
          if (isClientError) throw firstErr;
          await new Promise((resolve) => window.setTimeout(resolve, 600));
          confirmed = await task();
        }
        clearBoxDraft(clipId);
        delete liveDrafts.current[clipId];
        draftStorageFailed.current[clipId] = false;
        updateClipInList(clipId, confirmed);
      } catch (reason) {
        updateClipInList(clipId, prevPatch);
        const detailMsg = reason instanceof Error ? reason.message : "Request failed";
        setBgSyncError(`${actionLabel} failed for ${clipName}: ${detailMsg}. Your browser draft is preserved — reopen it to retry.`);
      } finally {
        if (inFlightSavesRef.current.get(clipId) === run) inFlightSavesRef.current.delete(clipId);
        setPendingSyncCount((count) => Math.max(0, count - 1));
      }
    })();
    inFlightSavesRef.current.set(clipId, run);
  }, [updateClipInList]);

  const markDoneAndNext = useCallback(async () => {
    if (!detail || draftConflict || invalidDraft || saving || finalizing || detail.clip.review_state === "closed_without_export") return;
    const nextCandidate = nextClipCandidate();
    if (!nextCandidate) {
      await markDone();
      return;
    }
    const chosenCount = tracks.filter((track) => track.selected && track.plate_text.trim().length > 0 && (filteredDetectionsById.get(track.id)?.length ?? 0) > 0).length;
    if (chosenCount === 0) {
      setError("Include at least one box, enter its plate text, and keep detections after filtering");
      return;
    }
    const clipId = detail.clip.id;
    const clipName = detail.clip.name;
    const prevPatch: Partial<BoxClip> = { review_state: detail.clip.review_state, verified_plate_count: detail.clip.verified_plate_count };
    const optimisticPatch: Partial<BoxClip> = { review_state: "complete", verified_plate_count: chosenCount };
    const payload = {
      expected_revision: detail.revision,
      tracks: tracks.map(({ id, selected, plate_text }) => ({ id, selected, plate_text })),
      settings: { ...settings },
    };
    setError(""); setDoneMessage("");
    queueBackgroundAction(clipId, clipName, prevPatch, optimisticPatch, "Done", async () => {
      const result = await api<BoxDoneResult>(`/api/boxes/clips/${encodeURIComponent(clipId)}/done`, json("POST", payload));
      return result.clip.clip;
    });
    selectClip(nextCandidate);
  }, [detail, draftConflict, filteredDetectionsById, finalizing, invalidDraft, markDone, nextClipCandidate, queueBackgroundAction, saving, selectClip, settings, tracks]);

  const markUnreadableAndNext = useCallback(async () => {
    if (!detail || draftConflict || invalidDraft || saving || finalizing) return;
    const nextCandidate = nextClipCandidate();
    if (!nextCandidate) {
      await closeReview(true);
      return;
    }
    const clipId = detail.clip.id;
    const clipName = detail.clip.name;
    const prevPatch: Partial<BoxClip> = { review_state: detail.clip.review_state, verified_plate_count: detail.clip.verified_plate_count };
    const optimisticPatch: Partial<BoxClip> = { review_state: "closed_without_export", verified_plate_count: 0 };
    const payload = {
      expected_revision: detail.revision,
      tracks: tracks.map(({ id }) => ({ id, selected: false, plate_text: "" })),
      settings: { ...settings },
    };
    setError(""); setDoneMessage("");
    queueBackgroundAction(clipId, clipName, prevPatch, optimisticPatch, "Mark unreadable", async () => {
      const saved = await api<BoxClipDetail>(`/api/boxes/clips/${encodeURIComponent(clipId)}/close`, json("POST", payload));
      return saved.clip;
    });
    selectClip(nextCandidate);
  }, [closeReview, detail, draftConflict, finalizing, invalidDraft, nextClipCandidate, queueBackgroundAction, saving, selectClip, settings, tracks]);

  const togglePlay = useCallback(() => {
    if (framePreview || videoFailed) { setPlaying((value) => !value); return; }
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => setVideoFailed(true)); else video.pause();
  }, [framePreview, videoFailed]);

  const toggleFramePreview = useCallback(() => {
    const next = !framePreview;
    if (next) { videoRef.current?.pause(); setPlaying(false); }
    else if (videoRef.current) videoRef.current.currentTime = currentMs / 1000;
    setFramePreview(next);
  }, [currentMs, framePreview]);

  useEffect(() => {
    if (!keybindings) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest('[role="switch"]') && event.code === "Space") return;
      if (event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        if (detail && !jobIsActive && !saving) { event.preventDefault(); void save(); }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        if (detail && !jobIsActive && !saving && detail.clip.status === "complete") { event.preventDefault(); void markDone(); }
        return;
      }
      if (editableTarget(event.target) || !detail) return;
      const key = event.key.toLowerCase();
      if (event.code === "Space" || key === "k") { event.preventDefault(); togglePlay(); return; }
      const frameStepMs = Math.max(1, Math.round(1000 / (detail.meta.fps || 25)));
      if (event.key === "ArrowLeft" || event.key === ",") {
        event.preventDefault();
        seekToMs(currentMs - (event.shiftKey ? 10 : 1) * frameStepMs);
        return;
      }
      if (event.key === "ArrowRight" || event.key === ".") {
        event.preventDefault();
        seekToMs(currentMs + (event.shiftKey ? 10 : 1) * frameStepMs);
        return;
      }
      if (event.key === "ArrowDown") { event.preventDefault(); cycleTrack(1, false); return; }
      if (event.key === "ArrowUp") { event.preventDefault(); cycleTrack(-1, false); return; }
      if (/^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (idx < tracks.length) {
          event.preventDefault();
          const targetId = tracks[idx].id;
          setSelectedTrack(targetId);
          seekToTrack(targetId);
          if (safeCandidatePage !== 0) {
            pendingFocusTrack.current = { trackId: targetId, focusInput: false, selectInput: false, block: "nearest" };
            setCandidatePage(0);
          } else {
            trackRowRefs.current[targetId]?.scrollIntoView?.({ block: "nearest" });
          }
        }
        return;
      }
      if (key === "g") { if (selectedTrack) { event.preventDefault(); seekToTrack(selectedTrack); } return; }
      if (key === "x") {
        if (selectedTrack && !jobIsActive && !draftConflict && !invalidDraft && !finalizing) {
          event.preventDefault();
          const target = tracks.find((t) => t.id === selectedTrack);
          if (target) updateTrack(target.id, { selected: !target.selected });
        }
        return;
      }
      if (event.key === "Enter" || key === "e") {
        const target = event.target as HTMLElement | null;
        if (event.key === "Enter" && (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement || target?.tagName === "SUMMARY")) return;
        if (selectedTrack && !jobIsActive && !draftConflict && !invalidDraft && !finalizing) { event.preventDefault(); focusTrackInput(selectedTrack); }
        return;
      }
      if (key === "b") { event.preventDefault(); setShowBoxes((shown) => !shown); return; }
      if (key === "f") { event.preventDefault(); toggleFramePreview(); return; }
      if (key === "j" || key === "l") {
        event.preventDefault();
        const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]);
        const base = idx === -1 ? 2 : idx;
        const next = Math.max(0, Math.min(PLAYBACK_RATES.length - 1, base + (key === "j" ? -1 : 1)));
        changePlaybackRate(PLAYBACK_RATES[next]);
        return;
      }
      if (event.key === "+" || event.key === "=") { event.preventDefault(); setZoomAt(zoom * 1.25); return; }
      if (event.key === "-") { event.preventDefault(); setZoomAt(zoom / 1.25); return; }
      if (event.key === "0") { event.preventDefault(); setZoomAt(1); return; }
      if (key === "d") {
        if (!saving && !jobIsActive && detail.clip.status === "complete") { event.preventDefault(); void markDone(); }
        return;
      }
      if (key === "n") { event.preventDefault(); openAdjacentClip(1); return; }
      if (key === "p") { event.preventDefault(); openAdjacentClip(-1); return; }
      if (event.key === "Escape") {
        event.preventDefault();
        if (jobLogOpen) { setJobLogOpen(false); return; }
        if (tracksExpanded) { closeCandidateScreen(); return; }
        requestSeq.current++;
        setDetail(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keybindings, changePlaybackRate, closeCandidateScreen, currentMs, cycleTrack, detail, draftConflict, finalizing, focusTrackInput, invalidDraft, jobIsActive, jobLogOpen, markDone, openAdjacentClip, playbackRate, safeCandidatePage, save, saving, seekToMs, seekToTrack, selectedTrack, setZoomAt, toggleFramePreview, togglePlay, tracks, tracksExpanded, zoom]);

  const frameUrl = detail ? `/api/boxes/clips/${encodeURIComponent(detail.clip.id)}/frame?timestamp_ms=${Math.round(currentMs)}` : "";
  const showDecodedFrame = !!detail && (framePreview || videoFailed) && decodedFrame?.clipId === detail.clip.id;

  useEffect(() => {
    if (!detail || (!framePreview && !videoFailed)) { setFrameLoading(false); return; }
    let cancelled = false;
    setFrameLoading(true);
    const image = new Image();
    const publishDecodedImage = () => {
      if (cancelled) return;
      setDecodedFrame({ src: frameUrl, clipId: detail.clip.id, timestampMs: Math.round(currentMs) });
      setFrameLoading(false);
    };
    image.onload = () => {
      if (typeof image.decode === "function") void image.decode().then(publishDecodedImage).catch(() => { if (!cancelled) setFrameLoading(false); });
      else publishDecodedImage();
    };
    image.onerror = () => { if (!cancelled) setFrameLoading(false); };
    image.src = frameUrl;
    if (image.complete && image.naturalWidth > 0) image.onload?.(new Event("load"));
    return () => { cancelled = true; image.onload = null; image.onerror = null; };
  }, [detail, framePreview, frameUrl, videoFailed]);

  return <main className={`box-review ${detail ? "has-detail" : ""}`}>
    {!detail && <header className="box-header"><div className="box-brand"><span className={`box-mark ${isNationwideMode ? "nationwide-mark" : isAutoMode ? "auto-mark" : ""}`}>{isNationwideMode ? "NW" : isAutoMode ? "AU" : "BX"}</span><div><p className="eyebrow">{isNationwideMode ? "NATIONWIDE MULTI-REGION QUEUE" : isAutoMode ? "AUTO-LABELED QUEUE" : "PLATE REVIEW / DATASET"}</p><h1>{isNationwideMode ? "Nationwide review" : isAutoMode ? "Auto review" : "Plate boxes"}</h1></div></div><div className="box-header-actions"><button className="secondary-button" onClick={onBack}>← Clip review</button><button className="secondary-button" aria-label="Refresh clips" onClick={() => void refreshClips()}>↻ Refresh</button></div></header>}
    {error && <div className="box-error" role="status">{error}</div>}
    {bgSyncError && <div className="box-error" role="alert"><span>{bgSyncError}</span> <button type="button" className="secondary-button" onClick={() => setBgSyncError("")}>Dismiss</button></div>}
    {pendingSyncCount > 0 && <div className="done-message" role="status">Syncing {pendingSyncCount} completed clip{pendingSyncCount === 1 ? "" : "s"} in background…</div>}
    {draftWarning && <div className="box-error" role="alert">{draftWarning}</div>}
    {draftConflict && detail && <div className="box-error" role="alert">A browser draft is from a different review revision. It is retained here; editing is paused to protect it.
      <details><summary>Show saved plate text</summary>{draftConflict.tracks.map((track) => <div key={track.id}>{track.id}: {track.plate_text || "(empty)"}</div>)}</details>
      <button className="secondary-button" disabled={draftConflict.tracks.length !== tracks.length || !tracks.every((track) => draftConflict.tracks.some((choice) => choice.id === track.id))} onClick={() => {
        const restored = { ...draftConflict, revision: detail.revision };
        const nextTracks = tracks.map((track) => ({ ...track, ...restored.tracks.find((choice) => choice.id === track.id) }));
        persistDraft(detail.clip.id, restored); setTracks(nextTracks); setSettings(restored.settings); setDraftConflict(null);
      }}>Restore browser draft</button>
      <button className="secondary-button" onClick={() => {
        if (window.confirm("Discard the browser draft for this clip? This cannot be undone.")) {
          if (clearBoxDraft(detail.clip.id)) { setDraftConflict(null); setDraftWarning(""); }
          else setDraftWarning("The browser draft could not be removed.");
        }
      }}>Discard browser draft</button>
    </div>}
    {invalidDraft && detail && <div className="box-error"><button className="secondary-button" onClick={() => {
      if (window.confirm("Discard the unreadable browser draft for this clip? This cannot be undone.")) {
        if (clearBoxDraft(detail.clip.id)) { setInvalidDraft(false); setDraftWarning(""); }
        else setDraftWarning("The browser draft could not be removed.");
      }
    }}>Discard unreadable draft</button></div>}
    {!detail ? <section className="box-library">{!isAutoLikeMode && <nav className="ocr-view-nav" aria-label="Dataset views"><button type="button" aria-pressed={libraryView === "clips"} onClick={() => setLibraryView("clips")}>Plate clips</button><button type="button" aria-pressed={libraryView === "ocr"} onClick={() => setLibraryView("ocr")}>OCR jobs</button></nav>}{!isAutoLikeMode && libraryView === "ocr" ? <OcrQueue clips={scopedClips} models={ocrModels} onOpenClip={selectClip} /> : <>{isNationwideMode && <NationwideProgressBar clips={scopedClips} />}<div className="box-library-heading"><div><p className="eyebrow">{isNationwideMode ? "TEACHER V2 · MULTI-REGION PILOT" : isAutoMode ? "DISTILLED AUTO-LABELER" : "PLATE DATASET"}</p><h2>{isNationwideMode ? "Nationwide ATCS clips" : isAutoMode ? "Auto-labeled clips" : "Plate clips"}</h2><p>{isNationwideMode ? "Codec & FPS-ranked Indonesian ATCS clips screened by Teacher v2's Readability Gate. Verify 500–1,000 multi-region plates to calibrate Teacher v3." : isAutoMode ? "Pre-cut clips with detector boxes and PP-OCRv6 suggestions. Verify or fix each plate, then click Done (or Unreadable if no plate can be read)." : "Filter by review and segmentation status. Complete means a reviewer clicked Done."}</p></div><div className="box-library-heading-right">{isNationwideMode && scopedClips.length > 0 && <button type="button" className="primary-button nw-start-btn" disabled={needLabelNationwideClips.length === 0 && filteredClips.length === 0} onClick={startSmartNationwideReview}>Start smart random review ({needLabelNationwideClips.length} left)</button>}<button type="button" className={`secondary-button dashboard-toggle-btn ${dashboardOpen ? "active" : ""}`} aria-expanded={dashboardOpen} onClick={() => setDashboardOpen((open) => !open)}>{dashboardOpen ? (isNationwideMode ? "Hide region dashboard" : "Hide camera dashboard") : (isNationwideMode ? "Region dashboard" : "Camera dashboard")}</button><span className="box-count">{isAutoLikeMode ? `${autoCounts.complete} done · ${autoCounts.closed} unreadable · ${autoCounts.needLabel} to review · ${filteredClips.length} shown` : `${filteredClips.length} of ${scopedClips.length} clips`}</span></div></div>
      {dashboardOpen && <section className="camera-dashboard" aria-label={isNationwideMode ? "Region distribution dashboard" : "Camera distribution dashboard"}>
        <div className="camera-dashboard-head">
          <div>
            <p className="eyebrow">{isNationwideMode ? "REGION DISTRIBUTION" : "CAMERA DISTRIBUTION"}</p>
            <h3>{cameraDistribution.rows.length} {isNationwideMode ? (cameraDistribution.rows.length === 1 ? "region" : "regions") : (cameraDistribution.rows.length === 1 ? "camera" : "cameras")} · {cameraDistribution.totals.total} clips ({cameraDistribution.totals.complete} done · {cameraDistribution.totals.unreadable} unreadable · {cameraDistribution.totals.needLabel} need label)</h3>
          </div>
          <div className="camera-dashboard-controls">
            <div className="dashboard-scope-toggle" role="group" aria-label="Dashboard scope">
              <button type="button" aria-pressed={dashboardScope === "all"} onClick={() => setDashboardScope("all")}>All ({clips.length})</button>
              <button type="button" aria-pressed={dashboardScope === "tab"} onClick={() => setDashboardScope("tab")}>{isNationwideMode ? "Nationwide only" : isAutoMode ? "Auto only" : "Manual only"} ({scopedClips.length})</button>
            </div>
            {cameraFilter !== "all" && <button type="button" className="secondary-button" onClick={() => setCameraFilter("all")}>Clear filter ({cameraFilter})</button>}
          </div>
        </div>
        {cameraDistribution.rows.length ? <>
          <div className="camera-dist-list">
            {cameraDistribution.rows.map((row) => {
              const barWidthPct = Math.max(4, (row.total / cameraDistribution.maxTotal) * 100);
              const donePct = (row.complete / row.total) * 100;
              const unreadPct = (row.unreadable / row.total) * 100;
              const needPct = (row.needLabel / row.total) * 100;
              const active = cameraFilter === row.camera;
              return <button key={row.camera} type="button" className={`camera-dist-row ${active ? "active" : ""}`} aria-pressed={active} onClick={() => setCameraFilter((cur) => cur === row.camera ? "all" : row.camera)}>
                <span className="camera-dist-name"><strong>{row.camera}</strong>{dashboardScope === "all" && <small>{row.manual}m · {row.auto}a</small>}</span>
                <span className="camera-dist-track"><span className="camera-dist-bar" style={{ width: `${barWidthPct}%` }}>
                  {donePct > 0 && <i className="seg-done" style={{ width: `${donePct}%` }} />}
                  {unreadPct > 0 && <i className="seg-unreadable" style={{ width: `${unreadPct}%` }} />}
                  {needPct > 0 && <i className="seg-need" style={{ width: `${needPct}%` }} />}
                </span></span>
                <span className="camera-dist-counts"><b>{row.total}</b> <small>({row.complete} done · {row.unreadable} unr · {row.needLabel} left)</small></span>
              </button>;
            })}
          </div>
          <div className="camera-dist-legend">
            <span><i className="seg-done" /> Complete</span>
            <span><i className="seg-unreadable" /> Unreadable</span>
            <span><i className="seg-need" /> Need label</span>
            <span className="legend-tip">Click any camera to filter clips</span>
          </div>
        </> : <p className="camera-dist-empty">No clips available for distribution breakdown yet.</p>}
      </section>}
      <div className="box-library-controls"><div className="clip-filter-group"><label className="clip-filter"><span>Show</span><select aria-label="Filter clips by status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}><option value="all">All clips</option><option value="need_label">Need label</option><option value="complete">Complete</option><option value="closed_without_export">Unreadable</option>{!isAutoLikeMode && <><option value="failed">Failed</option><option value="unsegmented">Unsegmented</option><option value="processing">Processing (queued / running)</option></>}</select></label>{isAutoMode && <label className="clip-filter"><span>Source</span><select aria-label="Filter auto clips by source" value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value as typeof sourceFilter)}><option value="all">All sources ({scopedClips.length})</option><option value="student">Student pipeline ({autoSourceCounts.student})</option><option value="codex">Codex pseudo-label ({autoSourceCounts.codex})</option></select></label>}{availableCameras.length > 0 && <label className="clip-filter"><span>{isNationwideMode ? "Region" : "Camera"}</span><select aria-label={isNationwideMode ? "Filter nationwide clips by region" : isAutoMode ? "Filter auto clips by camera" : "Filter clips by camera"} value={cameraFilter} onChange={(event) => setCameraFilter(event.target.value)}><option value="all">{isNationwideMode ? `All regions (${availableCameras.length})` : `All cameras (${availableCameras.length})`}</option>{availableCameras.map((cam) => <option key={cam} value={cam}>{cam}</option>)}</select></label>}{isAutoLikeMode && <input className="auto-search-input" aria-label={isNationwideMode ? "Search nationwide clips" : "Search auto clips"} placeholder={isNationwideMode ? "Search city, camera, codec…" : "Search clip name…"} value={clipSearch} onChange={(event) => setClipSearch(event.target.value)} />}</div>{!isAutoLikeMode && <div className="box-batch-actions"><button className="secondary-button" disabled={!queueableIds.length || !!batchProgress} onClick={() => setSelectedClipIds(new Set(queueableIds))}>Select pending / failed</button><button className="primary-button" disabled={!selectedClipIds.size || !!batchProgress} onClick={() => void runBatch([...selectedClipIds])}>{batchProgress ? `Queueing ${batchProgress.done}/${batchProgress.total}…` : `Segment ${selectedClipIds.size} selected`}</button><button className="secondary-button" disabled={!queueableIds.length || !!batchProgress} onClick={() => void runBatch(queueableIds)}>Segment all pending / retry failed</button></div>}</div>
      {batchProgress && <div className="batch-progress" role="status"><span>Adding clips to segmentation queue one at a time</span><strong>{batchProgress.done} / {batchProgress.total}</strong><i style={{ width: `${batchProgress.done / batchProgress.total * 100}%` }} /></div>}
      {loading && <p className="box-loading">Loading clip…</p>}
      {(() => {
        const labels = { complete: "Complete", closed_without_export: "Unreadable", need_label: "Need label", failed: "Failed", unsegmented: "Unsegmented", processing: "Processing" } as const;
        return filteredClips.length ? <div className="clip-grid">{filteredClips.map((clip) => { const displayState = reviewState(clip); const displayLabel = labels[displayState as keyof typeof labels] ?? displayState; const autoSrc = isAutoMode ? autoSourceOf(clip) : null; const qualityBadge = isNationwideMode ? extractNationwideQuality(clip.name) : null; const lightingBadge = isNationwideMode ? extractNationwideLighting(clip.name) : null; return <article className="clip-card-wrap" key={clip.id}>{!isAutoLikeMode && (clip.status === "unsegmented" || clip.status === "failed") && <input className="clip-select" type="checkbox" aria-label={`Select ${clip.name} for segmentation`} checked={selectedClipIds.has(clip.id)} disabled={!!batchProgress} onChange={() => toggleClipSelection(clip.id)} />}<button className="clip-card" onClick={() => selectClip(clip)}><span className="clip-card-badges"><span className={`clip-status ${displayState}`}>{displayLabel}</span>{autoSrc && <span className={`clip-source-badge ${autoSrc}`}>{autoSrc === "codex" ? "Codex" : "Student"}</span>}{lightingBadge && lightingBadge !== "unknown" && <span className={`clip-source-badge ${lightingBadge}`}>{lightingBadge === "dark" ? "DARK" : "DAY"}</span>}{qualityBadge && <span className="clip-source-badge quality">{qualityBadge}</span>}</span><strong>{clip.name}</strong><span>{clock(clip.duration_ms)} <i>·</i> {size(clip.bytes)}</span>{clip.status === "running" || clip.status === "queued" ? <span className="clip-progress"><i style={{ width: `${Math.round(clip.progress * 100)}%` }} /></span> : null}{clip.error && <span className="clip-error">{clip.error}</span>}</button></article>;})}</div> : !loading && <div className="box-empty"><span>▧</span><h3>{scopedClips.length === 0 ? (isNationwideMode ? "No nationwide ATCS clips ingested yet" : isAutoMode ? "No auto-labeled clips ingested yet" : "No clips available") : statusFilter === "all" ? "No matching clips" : `No ${statusFilter === "need_label" ? "clips need labeling" : statusFilter === "closed_without_export" ? "unreadable clips" : statusFilter === "unsegmented" ? "unsegmented clips" : `${statusFilter} clips`}`}</h3><p>{scopedClips.length === 0 && isNationwideMode ? "Teacher v2 nationwide ATCS clips will stream here continuously from 3060-1 as readable multi-region tracks are harvested." : scopedClips.length === 0 && isAutoMode ? "Auto-labeled bundles will appear here as soon as they are ingested from the batch pipeline." : "Choose another filter to see clips in a different state."}</p></div>;
      })()}
      </>}
    </section> : isNationwideMode && nationwideDeckOpen ? <NationwideDeck
      detail={detail}
      tracks={tracks}
      suggestionsById={suggestionsById}
      ocrResult={ocr.result}
      nationwideClips={scopedClips}
      filteredDetectionsById={filteredDetectionsById}
      disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing}
      saving={saving}
      onBackToLibrary={() => { requestSeq.current++; setJobLogOpen(false); setDetail(null); }}
      onOpenFullEditor={() => setNationwideDeckOpen(false)}
      onSkipRandom={() => {
        const next = pickDiverseNextNationwideClip(scopedClips, needLabelNationwideClips, detail.clip.id);
        if (next) selectClip(next);
      }}
      onUpdateTrack={updateTrack}
      onDone={() => void markDoneAndNext()}
      onUnreadable={() => void markUnreadableAndNext()}
    /> : <>
      <div className="box-editor" hidden={tracksExpanded}>
      <div className="box-detail-heading"><button className="back-button" title="Back to clips (Esc)" onClick={() => { requestSeq.current++; setJobLogOpen(false); setDetail(null); }}>←</button>{isNationwideMode && <button type="button" className="secondary-button" onClick={() => setNationwideDeckOpen(true)}>← 3-plate deck</button>}<div className="box-detail-title"><p className="eyebrow">TRIMMED CLIP</p><h2>{detail.clip.name}</h2><span>{clock(duration)} · {detail.meta.width} × {detail.meta.height} · {detail.meta.fps.toFixed(2)} fps · {detail.meta.frame_count.toLocaleString()} frames</span></div><div className="box-detail-nav"><button className="secondary-button" aria-label="Previous clip" title="Previous clip (P)" disabled={filteredClips.length <= 1} onClick={() => openAdjacentClip(-1)}>Prev <kbd>P</kbd></button><button className="secondary-button" aria-label="Next clip" title="Next clip (N)" disabled={filteredClips.length <= 1} onClick={() => openAdjacentClip(1)}>Next <kbd>N</kbd></button>{activeJob && <div className="box-job-popover"><button className={`secondary-button box-job-trigger ${jobLogOpen ? "active" : ""}`} aria-expanded={jobLogOpen} aria-label="Segmentation log" onClick={() => setJobLogOpen((open) => !open)}>Log <span>{Math.round(activeJob.progress * 100)}%</span></button>{jobLogOpen && <section className="box-job-popup" role="dialog" aria-label="Segmentation progress and log" aria-live="polite"><div className="box-job-popup-head"><div className="job-title"><strong>{activeJob.phase || activeJob.status}</strong><span>{Math.round(activeJob.progress * 100)}%</span></div><button className="box-job-close" aria-label="Close segmentation log" onClick={() => setJobLogOpen(false)}>×</button></div><div className="box-progress"><i style={{ width: `${Math.round(activeJob.progress * 100)}%` }} /></div>{activeJob.error && <p className="clip-error">{activeJob.error}</p>}<div className="box-job-log-meta"><span>Segmentation log</span><span>{activeJob.logs.length} lines</span></div><pre>{activeJob.logs.length ? activeJob.logs.join("\n") : jobIsActive ? "Waiting for worker output…" : "No worker output recorded."}</pre></section>}</div>}<button className="secondary-button" aria-label="Refresh clips" onClick={() => void refreshClips()}>↻</button><span className={`clip-status ${detail.clip.status === "complete" ? detail.clip.review_state : detail.clip.status}`}>{detail.clip.status === "complete" ? (detail.clip.review_state === "need_label" ? "Need label" : detail.clip.review_state === "closed_without_export" ? "Unreadable" : "Complete") : detail.clip.status}</span></div></div>
      <div className="box-layout"><section className="box-viewer"><div className="box-viewer-toolbar"><div><span className="live-dot" /> RAW SOURCE <span>·</span> {detail.clip.name}</div><div className="box-zoom-controls"><button aria-label="Zoom out" disabled={zoom <= 1} onClick={() => setZoomAt(zoom / 1.25)}>−</button><span>{Math.round(zoom * 100)}%</span><button aria-label="Zoom in" disabled={zoom >= 8} onClick={() => setZoomAt(zoom * 1.25)}>+</button><button onClick={() => setZoomAt(1)}>Reset</button></div><span>{clock(currentMs)} / {clock(duration)}</span></div><div className={`box-stage ${zoom > 1 ? "zoomed" : ""}`} ref={stageRef} onPointerDown={onStagePointerDown} onPointerMove={onStagePointerMove} onPointerUp={onStagePointerUp} onPointerCancel={onStagePointerUp}>
        <video ref={videoRef} className={showDecodedFrame ? "box-video-hidden" : ""} src={`/api/boxes/clips/${encodeURIComponent(detail.clip.id)}/stream`} preload="metadata" playsInline onTimeUpdate={(event) => setCurrentMs(event.currentTarget.currentTime * 1000)} onPlay={() => { if (!framePreview && !videoFailed) setPlaying(true); }} onPause={() => { if (!framePreview && !videoFailed) setPlaying(false); }} onError={() => setVideoFailed(true)} style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }} />
        {showDecodedFrame && <div className="box-decoded-frame"><img draggable={false} onDragStart={(event) => event.preventDefault()} src={decodedFrame.src} alt={`Decoded source frame at ${clock(decodedFrame.timestampMs)}`} style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }} />{(videoFailed || framePreview) && <span>{videoFailed ? "Video playback unavailable · showing decoded frame" : `Decoded frame preview · ${previewFps} frames per second`}{frameLoading ? " · loading next frame" : ""}</span>}</div>}
        {(framePreview || videoFailed) && !showDecodedFrame && <div className="box-frame-loading" role="status">{frameLoading ? "Loading decoded source frame…" : "Decoded source frame unavailable"}</div>}
        {showBoxes && <svg className="box-overlay" style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }} viewBox={`0 0 ${detail.meta.width} ${detail.meta.height}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label="Detected plate boxes">{detail.tracks.map((track) => { const detection = activeDetection(filteredDetectionsById.get(track.id) ?? []); if (!detection) return null; const active = selectedTrack === track.id; return <g key={track.id} data-track-id={track.id} onClick={() => { if (!didPan.current) focusTrackInput(track.id); }} className={active ? "box-active" : ""}><rect x={detection.x_min} y={detection.y_min} width={detection.x_max - detection.x_min} height={detection.y_max - detection.y_min} /><text x={detection.x_min} y={Math.max(16, detection.y_min - 7)}>{track.id} · {(detection.confidence * 100).toFixed(0)}%</text></g>; })}</svg>}
      </div><div className="box-shortcuts-hint"><kbd>Space</kbd> Play · <kbd>←/→</kbd> Frame · <kbd>J/L</kbd> Speed · <kbd>↑/↓</kbd> Track · <kbd>Enter</kbd> Label · <kbd>X</kbd> Include · <kbd>G</kbd> Jump · <kbd>B</kbd> Boxes · <kbd>F</kbd> Frame · <kbd>Ctrl+S</kbd> Save · <kbd>Ctrl+Enter</kbd> Done · <kbd>N/P</kbd> Clip</div><div className="box-transport"><button aria-label={playing ? "Pause clip" : "Play clip"} onClick={togglePlay}>{playing ? "Ⅱ" : "▶"}</button><input aria-label="Clip timeline" type="range" min="0" max={duration || 1} step="1" value={Math.min(currentMs, duration)} onChange={(event) => seekToMs(Number(event.target.value))} /><span>{clock(currentMs)}</span>{!framePreview && !videoFailed ? <button type="button" className="preview-toggle" aria-label="Playback speed" title="Cycle playback speed (J / L)" onClick={() => { const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]); changePlaybackRate(PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length]); }}>{playbackRate}×</button> : <select className="fps-select" aria-label="Frame preview FPS" value={previewFps} onChange={(event) => setPreviewFps(Number(event.target.value))}>{PREVIEW_FPS_OPTIONS.map((fps) => <option key={fps} value={fps}>{fps} fps</option>)}</select>}<button className="preview-toggle" onClick={toggleFramePreview}>{framePreview ? "Video" : "Frame preview"}</button><button className="preview-toggle" aria-pressed={showBoxes} onClick={() => setShowBoxes((shown) => !shown)}>{showBoxes ? "Hide boxes" : "Show boxes"}</button></div></section>
      <aside className="box-sidebar"><ModelSelector settings={ocrModels.settings} model={ocrModels.model} setModel={ocrModels.setModel} />{ocrModels.error && <span role="alert">{ocrModels.error}</span>}<OcrStatus result={ocr.result} error={ocr.error} onQueue={() => void ocr.queue()} /><section id="plate-candidates" className="box-panel box-tracks-panel" aria-label="Plate candidates"><div className="box-panel-title"><div><p className="eyebrow">TRACK REVIEW</p><h3>Plate candidates <span>{tracks.length}</span></h3></div><div className="box-tracks-actions">{highConfidenceFillableCount > 0 && <button className="secondary-button" type="button" disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} onClick={acceptHighConfidenceOcr}>Accept ≥85% OCR ({highConfidenceFillableCount})</button>}<button className="secondary-button" type="button" onClick={() => { videoRef.current?.pause(); if (returnToCandidates && candidateReturn.current) { if (candidateReturn.current.trackId) setSelectedTrack(candidateReturn.current.trackId); setCandidatePage(candidateReturn.current.page); pendingRestoreReturn.current = true; } setTracksExpanded(true); }}>{returnToCandidates ? "Return to candidate review" : "Review plate candidates"}</button></div></div>{!tracksExpanded && (tracks.length ? <>{totalCandidatePages > 1 && <nav className="candidate-pagination sidebar-pagination" aria-label="Candidate pages"><button type="button" className="secondary-button" disabled={safeCandidatePage === 0} onClick={() => changeCandidatePage(safeCandidatePage - 1)}>Prev</button><span>Page {safeCandidatePage + 1} / {totalCandidatePages} ({candidatePageStart + 1}–{Math.min(tracks.length, candidatePageStart + pagedTracks.length)} of {tracks.length})</span><button type="button" className="secondary-button" disabled={safeCandidatePage >= totalCandidatePages - 1} onClick={() => changeCandidatePage(safeCandidatePage + 1)}>Next</button></nav>}<div className="track-list">{pagedTracks.map((track) => <div ref={(el) => { trackRowRefs.current[track.id] = el; }} className={`track-row ${selectedTrack === track.id ? "focused" : ""}`} key={track.id} onClick={() => focusTrackInput(track.id)}><label className="track-toggle" onClick={(event) => event.stopPropagation()}><input type="checkbox" disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} checked={track.selected} onChange={(event) => updateTrack(track.id, { selected: event.target.checked })} aria-label={`Include box ${track.id}`} /><span>{track.id}</span></label><input ref={(el) => { trackInputRefs.current[track.id] = el; }} className="plate-entry" disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label={`Plate text for box ${track.id}`} placeholder="Enter plate text" value={track.plate_text} onFocus={() => setSelectedTrack(track.id)} onChange={(event) => { const value = event.target.value; const hasText = value.trim().length > 0; updateTrack(track.id, { plate_text: value, selected: hasText }); }} onBlur={() => { if (track.plate_text.trim().length > 0 && !track.selected) updateTrack(track.id, { selected: true }); }} onKeyDown={(event) => { if (!keybindings) return; if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); if (!saving && !jobIsActive) void save(); return; } if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); if (!saving && !jobIsActive && detail.clip.status === "complete") void markDone(); return; } if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); return; } if (event.key === "ArrowDown") { event.preventDefault(); cycleTrack(1, true); return; } if (event.key === "ArrowUp") { event.preventDefault(); cycleTrack(-1, true); } }} /><OcrTrack clipId={detail.clip.id} width={detail.meta.width} height={detail.meta.height} suggestion={suggestionsById.get(track.id)} stale={ocr.result?.stale ?? false} disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} onAccept={(text) => updateTrack(track.id, { plate_text: text, selected: true })} onUnreadable={() => updateTrack(track.id, { plate_text: "", selected: false })} /><div className="track-meta"><small>{filteredDetectionsById.get(track.id)?.length ?? 0} frames after filtering</small><button type="button" className="track-jump" title="Jump to track frame (G)" onClick={(event) => { event.stopPropagation(); setSelectedTrack(track.id); seekToTrack(track.id); }}>Jump</button></div></div>)}</div></> : <p className="box-hint">No tracks yet. Run segmentation to find plate candidates.</p>)}</section>
        <section className="box-panel box-settings">
          <details className="box-settings-details" open>
            <summary className="box-panel-title"><div><p className="eyebrow">REVIEW FILTERS</p><h3>Box filtering</h3></div><span className="box-small-note">Toggle</span></summary>
            <div className="box-settings-body">
              <p className="box-filter-disclaimer">These filters affect boxes shown and exported. They do not rerun SAM.</p>
              <label>Minimum confidence <output>{settings.min_confidence.toFixed(2)}</output><input disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label="Minimum confidence" type="range" min="0" max="1" step="0.01" value={settings.min_confidence} onChange={(event) => updateSetting("min_confidence", Number(event.target.value))} /><small>Ignore detections with a lower confidence score.</small></label>
              <label>Maximum box area <output>{(settings.max_area_fraction * 100).toFixed(1)}%</output><input disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label="Maximum area fraction" type="range" min="0.001" max="0.25" step="0.001" value={settings.max_area_fraction} onChange={(event) => updateSetting("max_area_fraction", Number(event.target.value))} /><small>Drop boxes larger than this share of the full frame.</small></label>
              <label>Maximum size ratio <output>{settings.max_size_ratio.toFixed(1)}×</output><input disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label="Maximum size ratio" type="range" min="1" max="10" step="0.1" value={settings.max_size_ratio} onChange={(event) => updateSetting("max_size_ratio", Number(event.target.value))} /><small>Drop boxes much larger or smaller than nearby median width or height.</small></label>
              <label>Median jitter <span>px</span><input disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label="Median jitter" type="number" min="0" max="100" step="1" value={settings.jitter_px} onChange={(event) => updateSetting("jitter_px", Number(event.target.value))} /><small>Smooth small box-edge changes within this many pixels. Larger changes remain as detected.</small></label>
              <label>Smoothing window <span>frames</span><input disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label="Smoothing window" type="number" min="0" max="30" step="1" value={settings.smoothing_radius} onChange={(event) => updateSetting("smoothing_radius", Number(event.target.value))} /><small>Compare a detection with neighbors within this many frames.</small></label>
              <label>Minimum track length <span>frames</span><input disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label="Minimum frames" type="number" min="1" max="10000" step="1" value={settings.minimum_frames} onChange={(event) => updateSetting("minimum_frames", Number(event.target.value))} /><small>Keep tracks with at least this many frames after filtering.</small></label>
              <p className="box-hint">Boxes with plate text auto-include; toggle anytime. Review each OCR suggestion before accepting it.{jobIsActive && " Editing is paused while segmentation runs."}</p>
            </div>
          </details>
        </section>
        <div className="box-actions"><button className="secondary-button" onClick={() => void save()} disabled={saving || jobIsActive || !!draftConflict || invalidDraft || finalizing}>{saving ? "Saving…" : "Save review"}</button>{!isAutoLikeMode && <button className="primary-button" onClick={() => void segment()} disabled={jobIsActive || detail.clip.status === "complete"}>{jobIsActive ? "Segmentation running" : detail.clip.status === "complete" ? "Segmentation complete" : "Segment plates"}</button>}{detail.clip.review_state === "closed_without_export" && <button className="secondary-button" onClick={() => void reopenReview()} disabled={saving || jobIsActive || !!draftConflict || invalidDraft || finalizing}>Reopen review</button>}<button className="secondary-button unreadable-action" title="Mark this clip reviewed as unreadable (closed without export)" onClick={() => void closeReview(true)} disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete" || detail.clip.review_state === "closed_without_export"}>Mark unreadable</button>{isAutoLikeMode && <button className="secondary-button unreadable-action" title="Mark clip unreadable and move to next clip" onClick={() => void markUnreadableAndNext()} disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete" || detail.clip.review_state === "closed_without_export" || filteredClips.length <= 1}>Unreadable & Next</button>}<button className="export-dataset" onClick={() => void markDone()} disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete" || detail.clip.review_state === "closed_without_export"}>{saving ? "Saving…" : detail.clip.review_state === "complete" ? "Done · overwrite saved version" : "Done"}</button>{isAutoLikeMode && <button className="export-dataset" onClick={() => void markDoneAndNext()} disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete" || detail.clip.review_state === "closed_without_export" || filteredClips.length <= 1}>{saving ? "Saving…" : "Done & Next"}</button>}<button className="secondary-button next-clip-action" disabled={filteredClips.length <= 1} onClick={() => openAdjacentClip(1)}>Next clip <kbd>N</kbd></button>{!tracksExpanded && doneMessage && <p className="done-message" role="status">{doneMessage}</p>}</div>
      </aside></div>
      </div>
      {tracksExpanded && <section ref={candidateScreenRef} className="candidate-review-screen" aria-label="Plate candidate review">
        <header className="candidate-review-header">
          <div><p className="eyebrow">PLATE REVIEW</p><h2>Review plate candidates</h2><p>{detail.clip.name} · {tracks.filter((track) => track.plate_text.trim()).length} of {tracks.length} candidates have text</p></div>
          <div className="candidate-review-toolbar"><button type="button" className="secondary-button" onClick={() => closeCandidateScreen()}>← Back to clip editor</button>{highConfidenceFillableCount > 0 && <button type="button" className="secondary-button" disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} onClick={acceptHighConfidenceOcr}>Accept ≥85% OCR ({highConfidenceFillableCount})</button>}<button type="button" className="primary-button" disabled={saving || jobIsActive || !!draftConflict || invalidDraft || finalizing} onClick={() => void save()}>{saving ? "Saving…" : "Save review"}</button>{detail.clip.review_state === "closed_without_export" ? <button type="button" className="secondary-button" disabled={saving || jobIsActive || !!draftConflict || invalidDraft || finalizing} onClick={() => void reopenReview()}>Reopen review</button> : <><button type="button" className="secondary-button unreadable-action" title="Mark this clip reviewed as unreadable (closed without export)" disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete"} onClick={() => void closeReview(true)}>Mark unreadable</button>{filteredClips.length > 1 && <button type="button" className="secondary-button unreadable-action" title="Mark clip unreadable and open next clip" disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete"} onClick={() => void markUnreadableAndNext()}>Unreadable & Next</button>}</>}<button type="button" className="export-dataset" disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete" || detail.clip.review_state === "closed_without_export"} onClick={() => void markDone()}>{saving ? "Saving…" : detail.clip.review_state === "complete" ? "Done · overwrite saved version" : "Done"}</button>{isAutoLikeMode && <button type="button" className="export-dataset" disabled={saving || jobIsActive || !!draftConflict || invalidDraft || detail.clip.status !== "complete" || detail.clip.review_state === "closed_without_export" || filteredClips.length <= 1} onClick={() => void markDoneAndNext()}>{saving ? "Saving…" : "Done & Next"}</button>}</div>
        </header>
        {reviewMessage && <p className="candidate-review-intro" role="status">{reviewMessage}</p>}
        {doneMessage && <p className="done-message" role="status">{doneMessage}</p>}
        <p className="candidate-review-intro">Review each plate image and confirm or edit the text. Changes are saved as a draft until you save the review.</p>
        {tracks.length ? <>
          {totalCandidatePages > 1 && <nav className="candidate-pagination" aria-label="Candidate pages"><button type="button" className="secondary-button" disabled={safeCandidatePage === 0} onClick={() => changeCandidatePage(safeCandidatePage - 1)}>Previous page</button><span>Page {safeCandidatePage + 1} of {totalCandidatePages} · {candidatePageStart + 1}–{Math.min(tracks.length, candidatePageStart + pagedTracks.length)} of {tracks.length}</span><button type="button" className="secondary-button" disabled={safeCandidatePage >= totalCandidatePages - 1} onClick={() => changeCandidatePage(safeCandidatePage + 1)}>Next page</button></nav>}
          <div className="candidate-review-grid">{pagedTracks.map((track) => {
          const suggestion = suggestionsById.get(track.id);
          const detection = track.detections[0];
          return <article className={`candidate-card ${selectedTrack === track.id ? "focused" : ""}`} key={track.id} ref={(el) => { trackRowRefs.current[track.id] = el; }}>
            <div className="candidate-card-top"><label><input type="checkbox" disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} checked={track.selected} onChange={(event) => updateTrack(track.id, { selected: event.target.checked })} aria-label={`Include box ${track.id}`} /> Candidate {track.id}</label><span>{filteredDetectionsById.get(track.id)?.length ?? 0} frames</span></div>
            <div className="candidate-card-evidence">
              {!suggestion?.crops.length && !detection && <p>Plate image unavailable.</p>}
              {!suggestion?.crops.length && detection && <PlateCrop key={`${detail.clip.id}-${detection.timestamp_ms}`} clipId={detail.clip.id} width={detail.meta.width} height={detail.meta.height} timestampMs={detection.timestamp_ms} box={[detection.x_min, detection.y_min, detection.x_max, detection.y_max]} label={`Candidate ${track.id} at frame ${detection.frame}`} />}
              <OcrTrack clipId={detail.clip.id} width={detail.meta.width} height={detail.meta.height} suggestion={suggestion} stale={ocr.result?.stale ?? false} disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} showMissing onAccept={(text) => updateTrack(track.id, { plate_text: text, selected: true })} onUnreadable={() => updateTrack(track.id, { plate_text: "", selected: false })} />
            </div>
            <label className="candidate-label">Plate text<input ref={(el) => { trackInputRefs.current[track.id] = el; }} className="plate-entry" disabled={jobIsActive || !!draftConflict || invalidDraft || finalizing} aria-label={`Plate text for box ${track.id}`} placeholder="Enter plate text" value={track.plate_text} onFocus={() => setSelectedTrack(track.id)} onChange={(event) => { const value = event.target.value; updateTrack(track.id, { plate_text: value, selected: value.trim().length > 0 }); }} onKeyDown={(event) => { if (!keybindings) return; if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); cycleTrack(event.key === "ArrowDown" ? 1 : -1, true); } }} /></label>
            <div className="candidate-card-actions"><button type="button" className="secondary-button" disabled={!detection} onClick={() => { closeCandidateScreen(track.id, true); setSelectedTrack(track.id); setReturnToCandidates(true); seekToTrack(track.id); }}>View in clip</button></div>
          </article>;
        })}</div>
        {totalCandidatePages > 1 && <div className="candidate-pagination"><button type="button" className="secondary-button" disabled={safeCandidatePage === 0} onClick={() => changeCandidatePage(safeCandidatePage - 1)}>Previous page</button><span>Page {safeCandidatePage + 1} of {totalCandidatePages} · {candidatePageStart + 1}–{Math.min(tracks.length, candidatePageStart + pagedTracks.length)} of {tracks.length}</span><button type="button" className="secondary-button" disabled={safeCandidatePage >= totalCandidatePages - 1} onClick={() => changeCandidatePage(safeCandidatePage + 1)}>Next page</button></div>}
        </> : <div className="candidate-review-empty">No candidates yet. Run segmentation in the clip editor to find plates.</div>}
      </section>}
    </>}
  </main>;
}
