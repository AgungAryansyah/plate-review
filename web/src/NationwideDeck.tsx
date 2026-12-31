import { useEffect, useMemo, useState } from "react";
import type { BoxClip, BoxClipDetail, BoxTrack, Detection } from "./box-contracts";
import { PlateCrop, plateCropUrl } from "./OcrJobs";
import type { OcrCrop, OcrResult, OcrSuggestion } from "./OcrJobs";

interface PreviewImage {
  src: string;
  alt: string;
  title: string;
  subtitle?: string;
}

export const NATIONWIDE_TARGET_PLATES = 1000;

export function extractNationwideRegion(name: string): string {
  const m = /^nw-([a-z0-9-]+?)_/i.exec(name);
  return m ? m[1].toLowerCase() : "other";
}

export function extractNationwideLighting(name: string): "dark" | "day" | "unknown" {
  if (/_dark_/i.test(name)) return "dark";
  // Live ATCS streams captured during WIB night hours (18:00-05:59) can have bright
  // overhead streetlamps / night-vision auto-exposure (luma ~90-110) previously tagged _day_.
  if (/_atcs-/i.test(name)) {
    const ts = /_\d{8}-(\d{2})\d{4}(?:-w\d+)?_/i.exec(name);
    if (ts) {
      const hour = Number(ts[1]);
      if (Number.isFinite(hour) && (hour >= 18 || hour < 6)) return "dark";
    }
  }
  if (/_day_/i.test(name)) return "day";
  const ts = /_\d{8}-(\d{2})\d{4}(?:-w\d+)?_/i.exec(name);
  if (ts) {
    const hour = Number(ts[1]);
    if (Number.isFinite(hour)) return hour >= 18 || hour < 6 ? "dark" : "day";
  }
  return "unknown";
}

export function extractNationwideQuality(name: string): string | null {
  const m = /_(hevc|h265|h264|avc|vp9|av1|mjpeg)-(\d+p)-(\d+)fps_/i.exec(name);
  if (!m) return null;
  return `${m[1].toUpperCase()} · ${m[2]} · ${m[3]}fps`;
}

/**
 * Diversity-weighted randomized clip selector for Nationwide review.
 *
 * Balances BOTH lighting (dark/night vs day) AND region using inverse-propensity
 * scarcity weighting + reviewed-deficit correction:
 *   - When day footage is abundant and dark/night footage is scarce (or under-reviewed),
 *     dark/night clips receive substantially higher sampling weight while remaining genuinely random.
 *   - Under-represented regions are likewise prioritized over heavily reviewed regions.
 */
export function pickDiverseNextNationwideClip(
  allNationwideClips: BoxClip[],
  candidateNeedLabelClips: BoxClip[],
  excludeClipId?: string,
  rng: () => number = Math.random,
): BoxClip | null {
  const pool = candidateNeedLabelClips.filter((c) => c.id !== excludeClipId);
  if (pool.length === 0) {
    const fallback = candidateNeedLabelClips.find((c) => c.id !== excludeClipId) ?? candidateNeedLabelClips[0];
    return fallback ?? null;
  }
  if (pool.length === 1) return pool[0];

  const reviewedByLight: Record<string, number> = { dark: 0, day: 0, unknown: 0 };
  const reviewedByRegion: Record<string, number> = {};
  for (const clip of allNationwideClips) {
    if (clip.review_state === "complete" || clip.review_state === "closed_without_export") {
      const l = extractNationwideLighting(clip.name);
      const r = extractNationwideRegion(clip.name);
      reviewedByLight[l] = (reviewedByLight[l] ?? 0) + 1;
      reviewedByRegion[r] = (reviewedByRegion[r] ?? 0) + 1;
    }
  }

  const poolByLight: Record<string, number> = {};
  const poolByRegion: Record<string, number> = {};
  for (const clip of pool) {
    const l = extractNationwideLighting(clip.name);
    const r = extractNationwideRegion(clip.name);
    poolByLight[l] = (poolByLight[l] ?? 0) + 1;
    poolByRegion[r] = (poolByRegion[r] ?? 0) + 1;
  }

  const totalPool = pool.length;
  const uniqueLights = Object.keys(poolByLight);
  const uniqueRegions = Object.keys(poolByRegion);

  // Bucket-level target masses: scarce & under-reviewed lighting/regions get higher mass
  const lightBucketMass: Record<string, number> = {};
  let lightMassSum = 0;
  for (const l of uniqueLights) {
    const rev = reviewedByLight[l] ?? 0;
    const cnt = Math.max(1, poolByLight[l] ?? 1);
    const mass = Math.pow(totalPool / cnt, 0.45) / (rev + 1);
    lightBucketMass[l] = mass;
    lightMassSum += mass;
  }

  const regionBucketMass: Record<string, number> = {};
  let regionMassSum = 0;
  for (const r of uniqueRegions) {
    const rev = reviewedByRegion[r] ?? 0;
    const cnt = Math.max(1, poolByRegion[r] ?? 1);
    const mass = Math.pow(totalPool / cnt, 0.30) / (rev + 1);
    regionBucketMass[r] = mass;
    regionMassSum += mass;
  }

  // Normalized 3-component mixture: 55% lighting diversity + 30% region diversity + 15% uniform exploration
  const probs = pool.map((clip) => {
    const light = extractNationwideLighting(clip.name);
    const region = extractNationwideRegion(clip.name);
    const pLight = (lightBucketMass[light] / Math.max(lightMassSum, 1e-9)) / Math.max(1, poolByLight[light] ?? 1);
    const pRegion = (regionBucketMass[region] / Math.max(regionMassSum, 1e-9)) / Math.max(1, poolByRegion[region] ?? 1);
    const pUniform = 1 / totalPool;
    return 0.55 * pLight + 0.30 * pRegion + 0.15 * pUniform;
  });

  const probSum = probs.reduce((acc, w) => acc + w, 0);
  let target = Math.max(0, Math.min(0.9999999, rng())) * probSum;
  for (let i = 0; i < pool.length; i++) {
    target -= probs[i];
    if (target <= 0) return pool[i];
  }
  return pool[pool.length - 1];
}

/** Fisher-Yates random subset of up to `limit` tracks. */
export function pickRandomTrackIds(
  tracks: BoxTrack[],
  limit = 3,
  rng: () => number = Math.random,
): string[] {
  const ids = tracks.map((t) => t.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids.slice(0, limit);
}

function selectIntervalFrames(
  suggestion: OcrSuggestion | undefined,
  detections: Detection[],
  count = 5,
): { frame: number; timestamp_ms: number; box: [number, number, number, number]; sharpness?: number; text?: string; confidence?: number }[] {
  if (suggestion?.crops?.length) {
    const sorted = [...suggestion.crops].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    if (sorted.length <= count) return sorted;
    const picked: OcrCrop[] = [];
    for (let i = 0; i < count; i++) {
      const idx = Math.round((i * (sorted.length - 1)) / (count - 1));
      picked.push(sorted[idx]);
    }
    return picked;
  }
  if (!detections.length) return [];
  const sorted = [...detections].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const out: { frame: number; timestamp_ms: number; box: [number, number, number, number] }[] = [];
  const n = Math.min(count, sorted.length);
  for (let i = 0; i < n; i++) {
    const idx = n === 1 ? 0 : Math.round((i * (sorted.length - 1)) / (n - 1));
    const d = sorted[idx];
    out.push({ frame: d.frame, timestamp_ms: d.timestamp_ms, box: [d.x_min, d.y_min, d.x_max, d.y_max] });
  }
  return out;
}

function bestPhotoCrop(
  suggestion: OcrSuggestion | undefined,
  detections: Detection[],
): { frame: number; timestamp_ms: number; box: [number, number, number, number]; sharpness?: number; text?: string } | null {
  if (suggestion?.crops?.length) {
    if (
      typeof suggestion.best_crop_index === "number" &&
      suggestion.best_crop_index >= 0 &&
      suggestion.best_crop_index < suggestion.crops.length
    ) {
      return suggestion.crops[suggestion.best_crop_index];
    }
    return suggestion.crops.reduce((best, cur) => (cur.sharpness > best.sharpness ? cur : best), suggestion.crops[0]);
  }
  if (detections.length) {
    const mid = detections[Math.floor(detections.length / 2)];
    return { frame: mid.frame, timestamp_ms: mid.timestamp_ms, box: [mid.x_min, mid.y_min, mid.x_max, mid.y_max] };
  }
  return null;
}

function formatTs(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const mins = Math.floor(s / 60);
  const rem = (s % 60).toFixed(1).padStart(4, "0");
  return `${mins}:${rem}`;
}

export function NationwideProgressBar({
  clips,
  target = NATIONWIDE_TARGET_PLATES,
}: {
  clips: BoxClip[];
  target?: number;
}) {
  const stats = useMemo(() => {
    let verifiedPlates = 0;
    let darkDone = 0;
    let dayDone = 0;
    let darkQueued = 0;
    let dayQueued = 0;
    const regions = new Set<string>();
    for (const c of clips) {
      regions.add(extractNationwideRegion(c.name));
      const light = extractNationwideLighting(c.name);
      if (c.review_state === "complete") {
        verifiedPlates += c.verified_plate_count ?? 1;
        if (light === "dark") darkDone++;
        else if (light === "day") dayDone++;
      } else if (c.review_state === "need_label") {
        if (light === "dark") darkQueued++;
        else if (light === "day") dayQueued++;
      }
    }
    const pct = Math.min(100, (verifiedPlates / Math.max(1, target)) * 100);
    return { verifiedPlates, darkDone, dayDone, darkQueued, dayQueued, regionCount: regions.size, pct };
  }, [clips, target]);

  return (
    <section className="nw-progress-bar" aria-label="Nationwide verification progress">
      <div className="nw-progress-head">
        <div>
          <p className="eyebrow">NATIONWIDE DIVERSITY TARGET</p>
          <strong>
            {stats.verifiedPlates.toLocaleString()} / {target.toLocaleString()} verified plates
          </strong>
          <span className="nw-progress-pct">({stats.pct.toFixed(1)}%)</span>
        </div>
        <div className="nw-lighting-pills" aria-label="Lighting diversity breakdown">
          <span className="nw-light-pill dark">Dark: {stats.darkDone} done · {stats.darkQueued} queued</span>
          <span className="nw-light-pill day">Day: {stats.dayDone} done · {stats.dayQueued} queued</span>
          <span className="nw-light-pill regions">{stats.regionCount} {stats.regionCount === 1 ? "region" : "regions"}</span>
        </div>
      </div>
      <div
        className="nw-progress-track"
        role="progressbar"
        aria-label="Verified nationwide plates progress"
        aria-valuemin={0}
        aria-valuemax={target}
        aria-valuenow={stats.verifiedPlates}
      >
        <i style={{ width: `${stats.pct}%` }} />
      </div>
    </section>
  );
}

export function NationwideDeck({
  detail,
  tracks,
  suggestionsById,
  ocrResult,
  nationwideClips,
  filteredDetectionsById,
  disabled,
  saving,
  onBackToLibrary,
  onOpenFullEditor,
  onSkipRandom,
  onUpdateTrack,
  onDone,
  onUnreadable,
}: {
  detail: BoxClipDetail;
  tracks: BoxTrack[];
  suggestionsById: Map<string, OcrSuggestion>;
  ocrResult: OcrResult | null;
  nationwideClips: BoxClip[];
  filteredDetectionsById: Map<string, Detection[]>;
  disabled: boolean;
  saving: boolean;
  onBackToLibrary: () => void;
  onOpenFullEditor: () => void;
  onSkipRandom: () => void;
  onUpdateTrack: (id: string, change: Partial<BoxTrack>) => void;
  onDone: () => void;
  onUnreadable: () => void;
}) {
  const [shownIds, setShownIds] = useState<string[]>([]);
  const [expandedCards, setExpandedCards] = useState<Set<string>>(new Set());
  const [previewImage, setPreviewImage] = useState<PreviewImage | null>(null);

  useEffect(() => {
    setShownIds(pickRandomTrackIds(detail.tracks, 3));
    setExpandedCards(new Set());
    setPreviewImage(null);
  }, [detail.clip.id, detail.tracks]);

  useEffect(() => {
    if (!previewImage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPreviewImage(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewImage]);

  const shownTracks = useMemo(() => {
    const byId = new Map(tracks.map((t) => [t.id, t]));
    const picked = shownIds.map((id) => byId.get(id)).filter((t): t is BoxTrack => !!t);
    return picked.length ? picked : tracks.slice(0, 3);
  }, [shownIds, tracks]);

  const acceptedTracks = useMemo(
    () =>
      tracks.filter(
        (t) =>
          t.selected &&
          t.plate_text.trim().length > 0 &&
          (filteredDetectionsById.get(t.id)?.length ?? t.detections.length) > 0,
      ),
    [filteredDetectionsById, tracks],
  );
  const acceptedCount = acceptedTracks.length;
  const shownUnacceptedCount = Math.max(0, shownTracks.length - shownTracks.filter((t) => t.selected && t.plate_text.trim().length > 0).length);

  const region = extractNationwideRegion(detail.clip.name);
  const lighting = extractNationwideLighting(detail.clip.name);
  const quality = extractNationwideQuality(detail.clip.name);
  const stale = ocrResult?.stale ?? false;

  const toggleExpand = (trackId: string) => {
    setExpandedCards((cur) => {
      const next = new Set(cur);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
  };

  return (
    <section className="nw-deck-screen" aria-label="Nationwide 3-plate review">
      <div className="nw-deck-inner">
        <NationwideProgressBar clips={nationwideClips} />

        <header className="nw-deck-header">
          <div className="nw-deck-title">
            <div className="nw-deck-badges">
              <span className="nw-region-badge">{region.toUpperCase()}</span>
              <span className={`nw-light-pill ${lighting}`}>
                {lighting === "dark" ? "NIGHT / DARK" : lighting === "day" ? "DAYLIGHT" : "LIGHTING"}
              </span>
              {quality && <span className="clip-source-badge quality">{quality}</span>}
              <span className="nw-card-count-badge">
                Showing {shownTracks.length} of {tracks.length} plate{tracks.length === 1 ? "" : "s"}
              </span>
            </div>
            <h2>{detail.clip.name}</h2>
          </div>
          <div className="nw-deck-header-actions">
            <button type="button" className="secondary-button" onClick={onBackToLibrary}>
              ← Library &amp; Dashboard
            </button>
            <button type="button" className="secondary-button" onClick={onOpenFullEditor}>
              Open clip editor
            </button>
            <button type="button" className="secondary-button" onClick={onSkipRandom}>
              Skip / Random next
            </button>
          </div>
        </header>

        {shownTracks.length === 0 ? (
          <div className="candidate-review-empty">No detected plate candidates in this clip.</div>
        ) : (
          <div className="nw-card-grid" role="list" aria-label="Random plate cards">
            {shownTracks.map((track, idx) => {
              const suggestion = suggestionsById.get(track.id);
              const bestCrop = bestPhotoCrop(suggestion, track.detections);
              const intervalFrames = selectIntervalFrames(suggestion, track.detections, 5);
              const isExpanded = expandedCards.has(track.id);
              const isAccepted = track.selected && track.plate_text.trim().length > 0;
              const suggestedText = (suggestion?.text || suggestion?.mfsr_text || "").trim();
              const suggestedConf = suggestion?.confidence ?? suggestion?.mfsr_confidence ?? 0;

              return (
                <article
                  key={track.id}
                  role="listitem"
                  className={`nw-plate-card ${isAccepted ? "accepted" : ""}`}
                >
                  <div className="nw-card-top">
                    <div>
                      <strong>Plate {idx + 1}</strong>
                      <span className="nw-track-id">Track #{track.id}</span>
                    </div>
                    <div className="nw-card-meta-pills">
                      {typeof suggestion?.readability_score === "number" && (
                        <span className="nw-read-pill">
                          Readability {Math.round(suggestion.readability_score * 100)}%
                        </span>
                      )}
                      {isAccepted ? (
                        <span className="nw-status-pill ok">✓ Accepted</span>
                      ) : (
                        <span className="nw-status-pill pending">Pending</span>
                      )}
                    </div>
                  </div>

                  <div className="nw-dual-evidence">
                    <figure className="nw-evidence-box mfsr">
                      <figcaption>
                        <span>MULTI-FRAME RESULT</span>
                        <strong>
                          {suggestedText ? `${suggestedText} · ${Math.round(suggestedConf * 100)}%` : "No OCR"}
                        </strong>
                      </figcaption>
                      {suggestion?.mfsr_data_url ? (
                        <button
                          type="button"
                          className="nw-img-zoom-btn"
                          title="Click to expand image"
                          aria-label={`Zoom multi-frame result for Plate ${idx + 1}`}
                          onClick={() =>
                            setPreviewImage({
                              src: suggestion.mfsr_data_url!,
                              alt: `Multi-frame fused plate for track ${track.id}: ${suggestedText || "no text"}`,
                              title: `Plate ${idx + 1} · Multi-Frame Result`,
                              subtitle: suggestedText
                                ? `${suggestedText} · ${Math.round(suggestedConf * 100)}%`
                                : "No OCR",
                            })
                          }
                        >
                          <img
                            src={suggestion.mfsr_data_url}
                            alt={`Multi-frame fused plate for track ${track.id}: ${suggestedText || "no text"}`}
                            decoding="async"
                          />
                        </button>
                      ) : (
                        <div className="nw-mfsr-fallback">
                          <span className="nw-mfsr-big-text">{suggestedText || "—"}</span>
                          <small>
                            {suggestion
                              ? `${intervalFrames.length}-frame consensus · ${Math.round(suggestedConf * 100)}% conf`
                              : "Waiting for multi-frame OCR…"}
                          </small>
                        </div>
                      )}
                    </figure>

                    <figure className="nw-evidence-box best-photo">
                      <figcaption>
                        <span>BEST PHOTOGRAPH</span>
                        <small>{bestCrop ? formatTs(bestCrop.timestamp_ms) : "—"}</small>
                      </figcaption>
                      {bestCrop ? (
                        <button
                          type="button"
                          className="nw-img-zoom-btn"
                          title="Click to expand image"
                          aria-label={`Zoom best photograph for Plate ${idx + 1}`}
                          onClick={() =>
                            setPreviewImage({
                              src: plateCropUrl(detail.clip.id, bestCrop.timestamp_ms, bestCrop.box),
                              alt: `Best plate photo for track ${track.id} at frame ${bestCrop.frame}`,
                              title: `Plate ${idx + 1} · Best Photograph`,
                              subtitle: `${formatTs(bestCrop.timestamp_ms)}${bestCrop.text ? ` · ${bestCrop.text}` : ""}`,
                            })
                          }
                        >
                          <PlateCrop
                            clipId={detail.clip.id}
                            width={detail.meta.width}
                            height={detail.meta.height}
                            timestampMs={bestCrop.timestamp_ms}
                            box={bestCrop.box}
                            label={`Best plate photo for track ${track.id} at frame ${bestCrop.frame}`}
                          />
                        </button>
                      ) : (
                        <p className="nw-photo-missing">Plate image unavailable.</p>
                      )}
                    </figure>
                  </div>

                  <div className="nw-card-controls">
                    <label className="nw-plate-input-wrap">
                      <span>Verified plate text</span>
                      <input
                        className="plate-entry"
                        aria-label={`Plate text for box ${track.id}`}
                        placeholder="Accept or type plate…"
                        disabled={disabled}
                        value={track.plate_text}
                        onChange={(event) => {
                          const value = event.target.value;
                          onUpdateTrack(track.id, { plate_text: value, selected: value.trim().length > 0 });
                        }}
                      />
                    </label>

                    <div className="nw-card-buttons">
                      <button
                        type="button"
                        className="primary-button nw-accept-btn"
                        disabled={disabled || stale || !suggestedText}
                        onClick={() => onUpdateTrack(track.id, { plate_text: suggestedText, selected: true })}
                      >
                        Accept suggestion{suggestedText ? ` (${suggestedText})` : ""}
                      </button>
                      {isAccepted && (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={disabled}
                          onClick={() => onUpdateTrack(track.id, { plate_text: "", selected: false })}
                        >
                          Clear
                        </button>
                      )}
                      <button
                        type="button"
                        className={`secondary-button nw-expand-btn ${isExpanded ? "active" : ""}`}
                        aria-expanded={isExpanded}
                        disabled={intervalFrames.length === 0}
                        onClick={() => toggleExpand(track.id)}
                      >
                        {isExpanded ? "Collapse frames" : `Expand (${intervalFrames.length} frames)`}
                      </button>
                    </div>
                  </div>

                  {isExpanded && intervalFrames.length > 0 && (
                    <div className="nw-expand-strip" aria-label={`Expanded frames for track ${track.id}`}>
                      <p className="nw-expand-caption">
                        {intervalFrames.length} frames sampled across distinct time intervals:
                      </p>
                      <div className="nw-expand-grid">
                        {intervalFrames.map((crop, fi) => (
                          <figure key={`${track.id}-${crop.frame}-${fi}`} className="nw-interval-item">
                            <button
                              type="button"
                              className="nw-img-zoom-btn"
                              title="Click to expand image"
                              aria-label={`Zoom interval frame ${fi + 1} for Plate ${idx + 1}`}
                              onClick={() =>
                                setPreviewImage({
                                  src: plateCropUrl(detail.clip.id, crop.timestamp_ms, crop.box),
                                  alt: `Interval frame ${fi + 1} for track ${track.id} at ${formatTs(crop.timestamp_ms)}`,
                                  title: `Plate ${idx + 1} · Frame ${fi + 1}/${intervalFrames.length}`,
                                  subtitle: `${formatTs(crop.timestamp_ms)}${
                                    crop.text ? ` · ${crop.text} (${Math.round((crop.confidence ?? 0) * 100)}%)` : ` · f${crop.frame}`
                                  }`,
                                })
                              }
                            >
                              <PlateCrop
                                clipId={detail.clip.id}
                                width={detail.meta.width}
                                height={detail.meta.height}
                                timestampMs={crop.timestamp_ms}
                                box={crop.box}
                                label={`Interval frame ${fi + 1} for track ${track.id} at ${formatTs(crop.timestamp_ms)}`}
                              />
                            </button>
                            <figcaption>
                              <span>{formatTs(crop.timestamp_ms)}</span>
                              {crop.text ? (
                                <b>
                                  {crop.text} · {Math.round((crop.confidence ?? 0) * 100)}%
                                </b>
                              ) : (
                                <small>f{crop.frame}</small>
                              )}
                            </figcaption>
                          </figure>
                        ))}
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        <footer className="nw-bottom-actions" aria-label="Clip verdict actions">
          <button
            type="button"
            className="nw-big-btn nw-big-done"
            disabled={disabled || saving || acceptedCount === 0}
            onClick={onDone}
          >
            <strong>{saving ? "Saving…" : "Done"}</strong>
            <span>
              {acceptedCount > 0
                ? `Save ${acceptedCount} readable${shownUnacceptedCount > 0 ? ` · ${shownUnacceptedCount} left as unreadable` : ""} → Next`
                : "Accept at least 1 plate to enable Done"}
            </span>
          </button>
          <button
            type="button"
            className="nw-big-btn nw-big-unreadable"
            disabled={disabled || saving || acceptedCount > 0}
            onClick={onUnreadable}
          >
            <strong>Unreadable</strong>
            <span>
              {acceptedCount === 0
                ? "None of these plates are readable → Next"
                : "Clear accepted plates to mark whole clip unreadable"}
            </span>
          </button>
        </footer>
      </div>

      {previewImage && (
        <div
          className="nw-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={previewImage.title}
          onClick={() => setPreviewImage(null)}
        >
          <div className="nw-lightbox-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="nw-lightbox-head">
              <div>
                <strong>{previewImage.title}</strong>
                {previewImage.subtitle && <span>{previewImage.subtitle}</span>}
              </div>
              <small>Click outside or press Esc to close</small>
            </div>
            <img className="nw-lightbox-img" src={previewImage.src} alt={previewImage.alt} />
          </div>
        </div>
      )}
    </section>
  );
}
