import { useCallback, useEffect, useMemo, useState } from "react";
import { api, json } from "./api";
import "./V3Review.css";

export type V3Mode = "v3_ssl" | "protocol1" | "protocol2";

interface PreviewImage {
  src: string;
  alt: string;
  title: string;
  subtitle?: string;
}

interface SslReview {
  uid: string;
  verdict: "exact" | "corrected" | "unreadable";
  verified_plate: string;
  notes: string;
  reviewer_name: string;
  updated_at_ms: number;
}

interface SslItem {
  uid: string;
  captured_at: string;
  region: string;
  cam_slug: string;
  lighting: string;
  plate_text: string;
  prefix: string;
  ocr_v3_conf: number;
  fold3_unanimous: boolean;
  ocr_v2_text?: string;
  dual_v2_exact?: boolean;
  frame_exact_agree?: number;
  meta_gate_v3_prob: number;
  peak_h?: number;
  ocr_crops: string[];
  det_frame?: string;
  review: SslReview | null;
}

interface TrajectoryReview {
  item_id: string;
  protocol: "protocol1" | "protocol2";
  verdict: "match" | "no_match" | "not_present" | "unsure";
  matched_blind_uid: string;
  verified_plate: string;
  notes: string;
  reviewer_name: string;
  updated_at_ms: number;
}

interface Sighting {
  uid: string;
  cam_slug: string;
  role?: string;
  stream_res?: [number, number];
  vehicle_class: string;
  t_enter: number;
  t_exit: number;
  t_mid: number;
  plate_text: string;
  ocr_conf: number;
  meta_gate_v3_prob: number;
  veh_crops: string[];
  plate_crops: string[];
  has_soft_ctc?: boolean;
  ctc_steps?: number;
}

interface Hop {
  from_cam: string;
  to_cam: string;
  observed_dt_s: number;
  osm_distance_m?: number | null;
  osm_freeflow_s?: number | null;
  osm_feasible: boolean;
}

interface Protocol1Item {
  item_id: string;
  corridor_id: string;
  city: string;
  plate_text: string;
  n_cameras_matched: number;
  sightings: Sighting[];
  hops: Hop[];
  linked_at?: string;
  review: TrajectoryReview | null;
}

interface BlindCandidate extends Sighting {
  rank: number;
  dt_from_anchor_a_s: number;
  implied_kmh?: number | null;
  direction?: string;
  stage5_score: number;
  ctc_logp?: number | null;
  ctc_norm_score?: number | null;
  appearance_sim?: number | null;
  time_score?: number | null;
}

interface Protocol2Item {
  item_id: string;
  bundle_kind: "full_sandwich" | "anchor_to_blind";
  corridor_id: string;
  city: string;
  plate_text: string;
  anchor_a: Sighting;
  anchor_c?: Sighting | null;
  blind_b_cam: string;
  blind_b_res?: [number, number];
  osm_distance_m?: number | null;
  feasible_dt_min_s?: number | null;
  feasible_dt_max_s?: number | null;
  candidates: BlindCandidate[];
  review: TrajectoryReview | null;
}

interface V3Summary {
  sync_meta: { synced_at?: string; source_host?: string } | null;
  ssl: {
    total: number;
    reviewed: number;
    unreviewed: number;
    exact: number;
    corrected: number;
    unreadable: number;
    empirical_exact_precision: number | null;
    empirical_readable_rate: number | null;
  };
  protocol1: {
    total: number;
    reviewed: number;
    unreviewed: number;
    match: number;
    no_match: number;
    unsure: number;
    linker_precision: number | null;
  };
  protocol2: {
    total: number;
    reviewed: number;
    unreviewed: number;
    match: number;
    not_present: number;
    unsure: number;
  };
}

function mediaUrl(relPath: string): string {
  const clean = relPath.replace(/^\/+/, "");
  return `/api/v3/media/${clean.split("/").map(encodeURIComponent).join("/")}`;
}

function fmtPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtWallClock(epochSec: number | undefined): string {
  if (!epochSec || !Number.isFinite(epochSec)) return "—";
  const d = new Date(epochSec * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function fmtSpeed(distM: number | null | undefined, dtS: number): string | null {
  if (!distM || !Number.isFinite(distM) || Math.abs(dtS) < 1) return null;
  const kmh = (distM / 1000) / (Math.abs(dtS) / 3600);
  return `${kmh.toFixed(1)} km/h`;
}

function normPlateInput(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export default function V3Review({ mode }: { mode: V3Mode }) {
  const [summary, setSummary] = useState<V3Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<PreviewImage | null>(null);

  // SSL state
  const [sslItems, setSslItems] = useState<SslItem[]>([]);
  const [sslRegions, setSslRegions] = useState<Record<string, number>>({});
  const [sslRegion, setSslRegion] = useState("all");
  const [sslLighting, setSslLighting] = useState("all");
  const [sslStatus, setSslStatus] = useState("unreviewed");
  const [sslSearch, setSslSearch] = useState("");
  const [sslIdx, setSslIdx] = useState(0);
  const [sslPlateDraft, setSslPlateDraft] = useState("");
  const [sslNotesDraft, setSslNotesDraft] = useState("");

  // Trajectory state (shared for protocol1 & protocol2)
  const [p1Items, setP1Items] = useState<Protocol1Item[]>([]);
  const [p2Items, setP2Items] = useState<Protocol2Item[]>([]);
  const [trajCorridors, setTrajCorridors] = useState<Record<string, number>>({});
  const [trajCorridor, setTrajCorridor] = useState("all");
  const [trajStatus, setTrajStatus] = useState("unreviewed");
  const [trajIdx, setTrajIdx] = useState(0);
  const [trajPlateDraft, setTrajPlateDraft] = useState("");
  const [trajNotesDraft, setTrajNotesDraft] = useState("");

  const refreshSummary = useCallback(async () => {
    try {
      const s = await api<V3Summary>("/api/v3/summary");
      setSummary(s);
    } catch {
      // summary is advisory; main loader reports errors
    }
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      if (mode === "v3_ssl") {
        const params = new URLSearchParams();
        if (sslRegion !== "all") params.set("region", sslRegion);
        if (sslLighting !== "all") params.set("lighting", sslLighting);
        if (sslStatus !== "all") params.set("status", sslStatus);
        if (sslSearch.trim()) params.set("q", sslSearch.trim());
        const [res] = await Promise.all([
          api<{ items: SslItem[]; regions: Record<string, number> }>(`/api/v3/ssl?${params}`),
          refreshSummary(),
        ]);
        setSslItems(res.items);
        setSslRegions(res.regions ?? {});
        setSslIdx((cur) => (res.items.length ? Math.min(cur, res.items.length - 1) : 0));
      } else {
        const proto = mode === "protocol1" ? "protocol1" : "protocol2";
        const params = new URLSearchParams({ protocol: proto });
        if (trajCorridor !== "all") params.set("corridor", trajCorridor);
        if (trajStatus !== "all") params.set("status", trajStatus);
        const [res] = await Promise.all([
          api<{
            items: (Protocol1Item | Protocol2Item)[];
            corridors: Record<string, number>;
          }>(`/api/v3/trajectories?${params}`),
          refreshSummary(),
        ]);
        if (proto === "protocol1") {
          setP1Items(res.items as Protocol1Item[]);
        } else {
          setP2Items(res.items as Protocol2Item[]);
        }
        setTrajCorridors(res.corridors ?? {});
        setTrajIdx((cur) => (res.items.length ? Math.min(cur, res.items.length - 1) : 0));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Failed to load Teacher v3 review items");
    } finally {
      setLoading(false);
    }
  }, [mode, refreshSummary, sslLighting, sslRegion, sslSearch, sslStatus, trajCorridor, trajStatus]);

  useEffect(() => {
    setTrajCorridor("all");
    setTrajIdx(0);
    setSslIdx(0);
  }, [mode]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Esc closes lightbox
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setPreview(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview]);

  const currentSsl = sslItems[sslIdx] ?? null;
  const currentP1 = p1Items[trajIdx] ?? null;
  const currentP2 = p2Items[trajIdx] ?? null;

  useEffect(() => {
    if (!currentSsl) return;
    setSslPlateDraft(currentSsl.review?.verified_plate || currentSsl.plate_text || "");
    setSslNotesDraft(currentSsl.review?.notes || "");
  }, [currentSsl?.uid]);

  useEffect(() => {
    const active = mode === "protocol1" ? currentP1 : mode === "protocol2" ? currentP2 : null;
    if (!active) return;
    setTrajPlateDraft(active.review?.verified_plate || active.plate_text || "");
    setTrajNotesDraft(active.review?.notes || "");
  }, [mode, currentP1?.item_id, currentP2?.item_id]);

  // Compute live Protocol 2 Stage 5 ranking accuracy against human-matched items
  const p2RankStats = useMemo(() => {
    let matched = 0;
    let r1 = 0;
    let r5 = 0;
    for (const item of p2Items) {
      if (item.review?.verdict === "match" && item.review.matched_blind_uid) {
        matched += 1;
        const c = item.candidates.find((x) => x.uid === item.review?.matched_blind_uid);
        if (c) {
          if (c.rank === 1) r1 += 1;
          if (c.rank <= 5) r5 += 1;
        }
      }
    }
    return { matched, r1, r5 };
  }, [p2Items]);

  async function submitSslVerdict(verdict: "exact" | "corrected" | "unreadable") {
    if (!currentSsl || saving) return;
    const plate = verdict === "exact" ? normPlateInput(currentSsl.plate_text) : verdict === "corrected" ? normPlateInput(sslPlateDraft) : "";
    if (verdict !== "unreadable" && !plate) {
      setError("Enter a valid plate string before saving.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const saved = await api<SslReview>(
        `/api/v3/ssl/${encodeURIComponent(currentSsl.uid)}/review`,
        json("PUT", { verdict, verified_plate: plate, notes: sslNotesDraft }),
      );
      if (sslStatus === "unreviewed") {
        setSslItems((cur) => {
          const next = cur.filter((it) => it.uid !== currentSsl.uid);
          setSslIdx((idx) => (next.length ? Math.min(idx, next.length - 1) : 0));
          return next;
        });
      } else {
        setSslItems((cur) => cur.map((it) => (it.uid === currentSsl.uid ? { ...it, review: saved } : it)));
        setSslIdx((idx) => (idx + 1 < sslItems.length ? idx + 1 : idx));
      }
      void refreshSummary();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save SSL verdict");
    } finally {
      setSaving(false);
    }
  }

  async function submitTrajectoryVerdict(
    protocol: "protocol1" | "protocol2",
    itemId: string,
    verdict: "match" | "no_match" | "not_present" | "unsure",
    matchedBlindUid = "",
  ) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await api<TrajectoryReview>(
        `/api/v3/trajectories/${encodeURIComponent(itemId)}/review`,
        json("PUT", {
          protocol,
          verdict,
          matched_blind_uid: matchedBlindUid,
          verified_plate: normPlateInput(trajPlateDraft),
          notes: trajNotesDraft,
        }),
      );
      const updater = <T extends { item_id: string; review: TrajectoryReview | null }>(
        setter: React.Dispatch<React.SetStateAction<T[]>>,
      ) => {
        if (trajStatus === "unreviewed") {
          setter((cur) => {
            const next = cur.filter((it) => it.item_id !== itemId);
            setTrajIdx((idx) => (next.length ? Math.min(idx, next.length - 1) : 0));
            return next;
          });
        } else {
          setter((cur) => {
            const updated = cur.map((it) => (it.item_id === itemId ? { ...it, review: saved } : it));
            setTrajIdx((idx) => (idx + 1 < updated.length ? idx + 1 : idx));
            return updated;
          });
        }
      };
      if (protocol === "protocol1") updater(setP1Items);
      else updater(setP2Items);
      void refreshSummary();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save trajectory verdict");
    } finally {
      setSaving(false);
    }
  }

  const exportKind = mode === "v3_ssl" ? "ssl" : mode;
  const activeCount = mode === "v3_ssl" ? sslItems.length : mode === "protocol1" ? p1Items.length : p2Items.length;
  const activeIdx = mode === "v3_ssl" ? sslIdx : trajIdx;
  const setActiveIdx = mode === "v3_ssl" ? setSslIdx : setTrajIdx;

  return (
    <main className="v3-shell">
      <section className="v3-header-bar">
        <div className="v3-kpis">
          {mode === "v3_ssl" && summary && (
            <>
              <div className="v3-kpi">
                <span>TEACHER V3 SSL POOL</span>
                <strong>{summary.ssl.total}</strong>
                <small>{summary.ssl.unreviewed} unreviewed</small>
              </div>
              <div className="v3-kpi accent">
                <span>EMPIRICAL PRECISION</span>
                <strong>{fmtPct(summary.ssl.empirical_exact_precision)}</strong>
                <small>{summary.ssl.exact} exact / {summary.ssl.reviewed} verified</small>
              </div>
              <div className="v3-kpi">
                <span>CORRECTED / REJECTED</span>
                <strong>{summary.ssl.corrected} / {summary.ssl.unreadable}</strong>
                <small>readable {fmtPct(summary.ssl.empirical_readable_rate)}</small>
              </div>
            </>
          )}
          {mode === "protocol1" && summary && (
            <>
              <div className="v3-kpi">
                <span>PROTOCOL 1 (ALL-HD GT)</span>
                <strong>{summary.protocol1.total}</strong>
                <small>{summary.protocol1.unreviewed} unreviewed</small>
              </div>
              <div className="v3-kpi accent">
                <span>VERIFIED SAME VEHICLE</span>
                <strong>{summary.protocol1.match}</strong>
                <small>linker prec {fmtPct(summary.protocol1.linker_precision)}</small>
              </div>
              <div className="v3-kpi">
                <span>FALSE MATCH / UNSURE</span>
                <strong>{summary.protocol1.no_match} / {summary.protocol1.unsure}</strong>
                <small>{summary.protocol1.reviewed} verified total</small>
              </div>
            </>
          )}
          {mode === "protocol2" && summary && (
            <>
              <div className="v3-kpi">
                <span>PROTOCOL 2 (HD → BLIND)</span>
                <strong>{summary.protocol2.total}</strong>
                <small>{summary.protocol2.unreviewed} unreviewed</small>
              </div>
              <div className="v3-kpi accent">
                <span>MATCHED BLIND PAIRS</span>
                <strong>{summary.protocol2.match}</strong>
                <small>
                  {p2RankStats.matched > 0
                    ? `Stage 5 R@1 ${fmtPct(p2RankStats.r1 / p2RankStats.matched)} · R@5 ${fmtPct(p2RankStats.r5 / p2RankStats.matched)}`
                    : "human GT for 480p/576p"}
                </small>
              </div>
              <div className="v3-kpi">
                <span>TURNED OFF / UNSURE</span>
                <strong>{summary.protocol2.not_present} / {summary.protocol2.unsure}</strong>
                <small>{summary.protocol2.reviewed} verified total</small>
              </div>
            </>
          )}
          {summary?.sync_meta?.synced_at && (
            <div className="v3-kpi subtle">
              <span>LAST SYNC FROM 3060-1</span>
              <strong>{summary.sync_meta.synced_at.slice(11, 19)}</strong>
              <small>{summary.sync_meta.synced_at.slice(0, 10)}</small>
            </div>
          )}
        </div>

        <div className="v3-controls">
          {mode === "v3_ssl" ? (
            <>
              <select aria-label="SSL Region" value={sslRegion} onChange={(e) => { setSslRegion(e.target.value); setSslIdx(0); }}>
                <option value="all">All regions</option>
                {Object.entries(sslRegions).sort((a, b) => b[1] - a[1]).map(([r, n]) => (
                  <option key={r} value={r}>{r} ({n})</option>
                ))}
              </select>
              <select aria-label="SSL Lighting" value={sslLighting} onChange={(e) => { setSslLighting(e.target.value); setSslIdx(0); }}>
                <option value="all">Day + Dark</option>
                <option value="day">Day only</option>
                <option value="dark">Dark only</option>
              </select>
              <select aria-label="SSL Status" value={sslStatus} onChange={(e) => { setSslStatus(e.target.value); setSslIdx(0); }}>
                <option value="unreviewed">Unreviewed</option>
                <option value="all">All items</option>
                <option value="reviewed">Reviewed</option>
                <option value="exact">Exact match</option>
                <option value="corrected">Corrected</option>
                <option value="unreadable">Unreadable</option>
              </select>
              <input
                aria-label="Search plate or camera"
                placeholder="Search plate / cam"
                value={sslSearch}
                onChange={(e) => { setSslSearch(e.target.value); setSslIdx(0); }}
              />
            </>
          ) : (
            <>
              <select aria-label="Corridor" value={trajCorridor} onChange={(e) => { setTrajCorridor(e.target.value); setTrajIdx(0); }}>
                <option value="all">All corridors</option>
                {Object.entries(trajCorridors).sort((a, b) => b[1] - a[1]).map(([c, n]) => (
                  <option key={c} value={c}>{c} ({n})</option>
                ))}
              </select>
              <select aria-label="Review status" value={trajStatus} onChange={(e) => { setTrajStatus(e.target.value); setTrajIdx(0); }}>
                <option value="unreviewed">Unreviewed</option>
                <option value="all">All items</option>
                <option value="reviewed">Reviewed</option>
                <option value="match">Verified match</option>
                {mode === "protocol1" ? <option value="no_match">False match</option> : <option value="not_present">Not present</option>}
                <option value="unsure">Unsure</option>
              </select>
            </>
          )}
          <button className="v3-btn quiet" onClick={() => void loadData()}>↻ Refresh</button>
          <a className="v3-btn quiet" href={`/api/v3/export/${exportKind}`} download>↓ Export JSONL</a>
        </div>
      </section>

      {error && (
        <div className="global-notice" role="status">
          <span>{error}</span>
          <button aria-label="Dismiss error" onClick={() => setError("")}>×</button>
        </div>
      )}

      {loading ? (
        <div className="v3-empty"><strong>Loading {mode === "v3_ssl" ? "Teacher v3 SSL" : mode === "protocol1" ? "Protocol 1" : "Protocol 2"} items…</strong></div>
      ) : activeCount === 0 ? (
        <div className="v3-empty">
          <strong>No items match this filter</strong>
          <p>Switch status to “All items” to inspect reviewed items, or wait for the next 15-minute sync from 3060-1.</p>
        </div>
      ) : (
        <div className="v3-workspace">
          {/* Compact Left Queue */}
          <aside className="v3-queue">
            <div className="v3-queue-head">
              <span>QUEUE ({activeIdx + 1} / {activeCount})</span>
              <div className="v3-pager">
                <button disabled={activeIdx <= 0} onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}>←</button>
                <button disabled={activeIdx + 1 >= activeCount} onClick={() => setActiveIdx((i) => Math.min(activeCount - 1, i + 1))}>→</button>
              </div>
            </div>
            <div className="v3-queue-list">
              {mode === "v3_ssl" && sslItems.map((it, idx) => (
                <button key={it.uid} className={`v3-queue-row ${idx === sslIdx ? "active" : ""}`} onClick={() => setSslIdx(idx)}>
                  <div className="v3-qr-top">
                    <strong>{it.review?.verified_plate || it.plate_text}</strong>
                    <span className={`v3-pill ${it.review?.verdict || "pending"}`}>{it.review?.verdict || "pending"}</span>
                  </div>
                  <div className="v3-qr-meta">
                    <span>{it.region} · {it.lighting}</span>
                    <span>MG {(it.meta_gate_v3_prob * 100).toFixed(0)}%</span>
                  </div>
                </button>
              ))}
              {mode === "protocol1" && p1Items.map((it, idx) => (
                <button key={it.item_id} className={`v3-queue-row ${idx === trajIdx ? "active" : ""}`} onClick={() => setTrajIdx(idx)}>
                  <div className="v3-qr-top">
                    <strong>{it.review?.verified_plate || it.plate_text}</strong>
                    <span className={`v3-pill ${it.review?.verdict || "pending"}`}>{it.review?.verdict || "pending"}</span>
                  </div>
                  <div className="v3-qr-meta">
                    <span>{it.city} · {it.n_cameras_matched} cams</span>
                    <span>{it.hops[0] ? `${it.hops[0].observed_dt_s.toFixed(1)}s` : ""}</span>
                  </div>
                </button>
              ))}
              {mode === "protocol2" && p2Items.map((it, idx) => (
                <button key={it.item_id} className={`v3-queue-row ${idx === trajIdx ? "active" : ""}`} onClick={() => setTrajIdx(idx)}>
                  <div className="v3-qr-top">
                    <strong>{it.review?.verified_plate || it.plate_text}</strong>
                    <span className={`v3-pill ${it.review?.verdict || "pending"}`}>{it.review?.verdict || "pending"}</span>
                  </div>
                  <div className="v3-qr-meta">
                    <span>{it.city} · {it.candidates.length} cands</span>
                    <span>{it.bundle_kind === "full_sandwich" ? "A→B→C" : "A→B"}</span>
                  </div>
                </button>
              ))}
            </div>
          </aside>

          {/* Main Verification Workspace */}
          <section className="v3-stage">
            {mode === "v3_ssl" && currentSsl && (
              <div className="v3-card-detail">
                <div className="v3-detail-head">
                  <div className="v3-badges">
                    <span className="v3-tag region">{currentSsl.region.toUpperCase()}</span>
                    <span className={`v3-tag ${currentSsl.lighting === "dark" ? "dark" : "day"}`}>{currentSsl.lighting.toUpperCase()}</span>
                    <span className="v3-tag">PREFIX {currentSsl.prefix}</span>
                    <span className="v3-tag teal">MetaGate {(currentSsl.meta_gate_v3_prob * 100).toFixed(1)}%</span>
                    <span className="v3-tag">3-Fold OCR {(currentSsl.ocr_v3_conf * 100).toFixed(1)}%</span>
                    {currentSsl.fold3_unanimous && <span className="v3-tag teal">3/3 Unanimous</span>}
                    {currentSsl.dual_v2_exact && <span className="v3-tag">Dual-v2 ✓</span>}
                    {currentSsl.peak_h ? <span className="v3-tag">{Math.round(currentSsl.peak_h)}px</span> : null}
                  </div>
                  <div className="v3-uid-line">{currentSsl.cam_slug} · {currentSsl.captured_at}</div>
                </div>

                <div className="v3-ssl-visuals">
                  <div className="v3-panel-box">
                    <p className="v3-eyebrow">BEST PLATE CROP (CLICK TO ZOOM)</p>
                    {currentSsl.ocr_crops[0] ? (
                      <img
                        className="v3-hero-plate"
                        src={mediaUrl(currentSsl.ocr_crops[0])}
                        alt={currentSsl.plate_text}
                        onClick={() => setPreview({ src: mediaUrl(currentSsl.ocr_crops[0]), alt: currentSsl.plate_text, title: `Teacher v3: ${currentSsl.plate_text}`, subtitle: `${currentSsl.region} · ${currentSsl.cam_slug}` })}
                      />
                    ) : <div className="v3-no-img">No crop</div>}
                    <div className="v3-strip">
                      {currentSsl.ocr_crops.map((rel, i) => (
                        <img
                          key={rel}
                          className="v3-thumb-plate"
                          src={mediaUrl(rel)}
                          alt={`Crop ${i + 1}`}
                          onClick={() => setPreview({ src: mediaUrl(rel), alt: `Crop ${i + 1}`, title: `${currentSsl.plate_text} · Frame ${i + 1}` })}
                        />
                      ))}
                    </div>
                  </div>

                  {currentSsl.det_frame && (
                    <div className="v3-panel-box">
                      <p className="v3-eyebrow">FULL CONTEXT FRAME (CLICK TO ZOOM)</p>
                      <img
                        className="v3-context-frame"
                        src={mediaUrl(currentSsl.det_frame)}
                        alt="Context frame"
                        onClick={() => setPreview({ src: mediaUrl(currentSsl.det_frame!), alt: "Context frame", title: `${currentSsl.cam_slug} (${currentSsl.region})`, subtitle: currentSsl.captured_at })}
                      />
                    </div>
                  )}
                </div>

                <div className="v3-action-bar">
                  <div className="v3-input-group">
                    <label>
                      <span>Verified plate text (Teacher v3: <b>{currentSsl.plate_text}</b>)</span>
                      <input
                        aria-label="Verified plate text"
                        value={sslPlateDraft}
                        onChange={(e) => setSslPlateDraft(normPlateInput(e.target.value))}
                        placeholder="Enter verified plate"
                      />
                    </label>
                    <label className="v3-notes-label">
                      <span>Notes (optional)</span>
                      <input value={sslNotesDraft} onChange={(e) => setSslNotesDraft(e.target.value)} placeholder="e.g. slight glare on last letter" />
                    </label>
                  </div>
                  <div className="v3-verdict-buttons">
                    <button className="v3-btn primary" disabled={saving} onClick={() => void submitSslVerdict("exact")}>
                      ✓ Exact Match ({currentSsl.plate_text})
                    </button>
                    <button
                      className="v3-btn amber"
                      disabled={saving || !sslPlateDraft || sslPlateDraft === currentSsl.plate_text}
                      onClick={() => void submitSslVerdict("corrected")}
                    >
                      ✎ Save Corrected ({sslPlateDraft || "—"})
                    </button>
                    <button className="v3-btn danger" disabled={saving} onClick={() => void submitSslVerdict("unreadable")}>
                      ✗ Unreadable / Reject
                    </button>
                  </div>
                </div>
              </div>
            )}

            {mode === "protocol1" && currentP1 && (
              <div className="v3-card-detail">
                <div className="v3-detail-head">
                  <div className="v3-badges">
                    <span className="v3-tag region">{currentP1.city.toUpperCase()}</span>
                    <span className="v3-tag teal">PROTOCOL 1 · ALL-HD GT</span>
                    <span className="v3-tag">{currentP1.corridor_id}</span>
                    <span className="v3-tag">PLATE {currentP1.plate_text}</span>
                    <span className="v3-tag">{currentP1.n_cameras_matched} CAMERAS</span>
                  </div>
                  <div className="v3-uid-line">Compare vehicle body shape/color + plate crops across cameras to confirm true cross-camera trajectory.</div>
                </div>

                <div className="v3-hop-chain">
                  {currentP1.sightings.map((s, si) => {
                    const hop = currentP1.hops[si];
                    const spd = hop ? fmtSpeed(hop.osm_distance_m, hop.observed_dt_s) : null;
                    return (
                      <div key={s.uid} className="v3-hop-unit">
                        <article className="v3-cam-card">
                          <div className="v3-cam-head">
                            <strong>Cam {si + 1}: {s.cam_slug}</strong>
                            <span>{fmtWallClock(s.t_mid)} · {s.vehicle_class} {s.stream_res ? `· ${s.stream_res[0]}×${s.stream_res[1]}` : ""}</span>
                          </div>
                          <div className="v3-cam-plate-row">
                            {s.plate_crops[0] && (
                              <img
                                className="v3-cam-plate-img"
                                src={mediaUrl(s.plate_crops[0])}
                                alt={s.plate_text}
                                onClick={() => setPreview({ src: mediaUrl(s.plate_crops[0]), alt: s.plate_text, title: `${s.cam_slug} · Plate ${s.plate_text}`, subtitle: `OCR ${(s.ocr_conf * 100).toFixed(1)}% · MetaGate ${(s.meta_gate_v3_prob * 100).toFixed(1)}%` })}
                              />
                            )}
                            <div className="v3-cam-plate-meta">
                              <b>{s.plate_text}</b>
                              <span>OCR {(s.ocr_conf * 100).toFixed(1)}%</span>
                              <span>MetaGate {(s.meta_gate_v3_prob * 100).toFixed(1)}%</span>
                            </div>
                          </div>
                          <p className="v3-eyebrow">VEHICLE BODY CROPS (CLICK TO ZOOM)</p>
                          <div className="v3-veh-strip">
                            {s.veh_crops.map((rel, vi) => (
                              <img
                                key={rel}
                                className="v3-veh-img"
                                src={mediaUrl(rel)}
                                alt={`Vehicle ${vi + 1}`}
                                onClick={() => setPreview({ src: mediaUrl(rel), alt: `Vehicle ${vi + 1}`, title: `${s.cam_slug} · ${s.plate_text} (Frame ${vi + 1})`, subtitle: `${s.vehicle_class} @ ${fmtWallClock(s.t_mid)}` })}
                              />
                            ))}
                          </div>
                        </article>
                        {hop && (
                          <div className={`v3-hop-connector ${hop.osm_feasible ? "ok" : "warn"}`}>
                            <span className="v3-hop-arrow">→</span>
                            <strong>+{hop.observed_dt_s.toFixed(1)}s</strong>
                            {hop.osm_distance_m ? <span>{Math.round(hop.osm_distance_m)} m OSM</span> : null}
                            {spd && <span>{spd}</span>}
                            <small>{hop.osm_feasible ? "OSM Feasible ✓" : "Outside OSM window"}</small>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="v3-action-bar">
                  <div className="v3-input-group">
                    <label>
                      <span>Verified plate text</span>
                      <input
                        aria-label="Protocol 1 verified plate"
                        value={trajPlateDraft}
                        onChange={(e) => setTrajPlateDraft(normPlateInput(e.target.value))}
                      />
                    </label>
                    <label className="v3-notes-label">
                      <span>Notes (optional)</span>
                      <input value={trajNotesDraft} onChange={(e) => setTrajNotesDraft(e.target.value)} placeholder="e.g. white MPV, exact body & plate match" />
                    </label>
                  </div>
                  <div className="v3-verdict-buttons">
                    <button className="v3-btn primary" disabled={saving} onClick={() => void submitTrajectoryVerdict("protocol1", currentP1.item_id, "match")}>
                      ✓ Verified Same Vehicle (GT)
                    </button>
                    <button className="v3-btn danger" disabled={saving} onClick={() => void submitTrajectoryVerdict("protocol1", currentP1.item_id, "no_match")}>
                      ✗ False Match (Different Car)
                    </button>
                    <button className="v3-btn quiet" disabled={saving} onClick={() => void submitTrajectoryVerdict("protocol1", currentP1.item_id, "unsure")}>
                      ? Unsure / Occluded
                    </button>
                  </div>
                </div>
              </div>
            )}

            {mode === "protocol2" && currentP2 && (
              <div className="v3-card-detail">
                <div className="v3-detail-head">
                  <div className="v3-badges">
                    <span className="v3-tag region">{currentP2.city.toUpperCase()}</span>
                    <span className="v3-tag teal">{currentP2.bundle_kind === "full_sandwich" ? "PROTOCOL 2 · FULL SANDWICH A→B→C" : "PROTOCOL 2 · ANCHOR A → LEGACY BLIND B"}</span>
                    <span className="v3-tag">{currentP2.corridor_id}</span>
                    {currentP2.osm_distance_m ? <span className="v3-tag">{Math.round(currentP2.osm_distance_m)}m OSM</span> : null}
                    {currentP2.blind_b_res ? <span className="v3-tag amber">BLIND {currentP2.blind_b_res[0]}×{currentP2.blind_b_res[1]}</span> : null}
                  </div>
                  <div className="v3-uid-line">
                    Find the HD Anchor vehicle ({currentP2.plate_text}, {currentP2.anchor_a.vehicle_class}) among the ranked legacy blind-camera candidates at <b>{currentP2.blind_b_cam}</b>.
                  </div>
                </div>

                {/* HD Anchor Banner */}
                <div className="v3-p2-anchors">
                  {[
                    { label: "HD ANCHOR A", s: currentP2.anchor_a },
                    ...(currentP2.anchor_c ? [{ label: "HD ANCHOR C", s: currentP2.anchor_c }] : []),
                  ].map(({ label, s }) => (
                    <div key={s.uid} className="v3-p2-anchor-card">
                      <div className="v3-cam-head">
                        <strong>{label}: {s.cam_slug}</strong>
                        <span>{fmtWallClock(s.t_mid)} · {s.vehicle_class} · <b>{s.plate_text}</b> (MG {(s.meta_gate_v3_prob * 100).toFixed(0)}%)</span>
                      </div>
                      <div className="v3-p2-anchor-imgs">
                        {s.plate_crops[0] && (
                          <img
                            className="v3-cam-plate-img"
                            src={mediaUrl(s.plate_crops[0])}
                            alt={s.plate_text}
                            onClick={() => setPreview({ src: mediaUrl(s.plate_crops[0]), alt: s.plate_text, title: `${label} · ${s.plate_text}` })}
                          />
                        )}
                        {s.veh_crops.map((rel, vi) => (
                          <img
                            key={rel}
                            className="v3-veh-img"
                            src={mediaUrl(rel)}
                            alt={`Anchor vehicle ${vi + 1}`}
                            onClick={() => setPreview({ src: mediaUrl(rel), alt: `Anchor ${vi + 1}`, title: `${label}: ${s.cam_slug} · ${s.plate_text}` })}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                {/* Ranked Legacy Blind-B Candidates */}
                <p className="v3-eyebrow" style={{ marginTop: 10 }}>
                  RANKED LEGACY BLIND CAMERA CANDIDATES AT {currentP2.blind_b_cam.toUpperCase()} ({currentP2.candidates.length} SAME-CLASS VEHICLES IN OSM TIME WINDOW)
                </p>
                <div className="v3-p2-grid">
                  {currentP2.candidates.map((cand) => {
                    const isMatched = currentP2.review?.verdict === "match" && currentP2.review.matched_blind_uid === cand.uid;
                    return (
                      <article key={cand.uid} className={`v3-p2-cand ${isMatched ? "matched" : ""}`}>
                        <div className="v3-p2-cand-head">
                          <span className="v3-rank-badge">#{cand.rank}</span>
                          <span className="v3-dt-badge">
                            {cand.dt_from_anchor_a_s >= 0 ? `+${cand.dt_from_anchor_a_s.toFixed(1)}s` : `${cand.dt_from_anchor_a_s.toFixed(1)}s`}
                            {cand.implied_kmh ? ` · ${cand.implied_kmh.toFixed(0)} km/h` : ""}
                          </span>
                          <span className="v3-score-badge" title="Stage 5 Combined Score (Soft CTC + Appearance + OSM Time)">
                            S5 {cand.stage5_score.toFixed(2)}
                          </span>
                        </div>
                        <div className="v3-p2-scores-row">
                          {cand.ctc_norm_score != null ? (
                            <span className="v3-mini-chip teal">Soft CTC {(cand.ctc_norm_score * 100).toFixed(0)}%</span>
                          ) : (
                            <span className="v3-mini-chip">No blind plate crop</span>
                          )}
                          {cand.appearance_sim != null && <span className="v3-mini-chip">App {(cand.appearance_sim * 100).toFixed(0)}%</span>}
                          {cand.plate_text && <span className="v3-mini-chip">Raw: {cand.plate_text}</span>}
                        </div>
                        <div className="v3-veh-strip compact">
                          {cand.veh_crops.slice(0, 3).map((rel, vi) => (
                            <img
                              key={rel}
                              className="v3-veh-img"
                              src={mediaUrl(rel)}
                              alt={`Candidate #${cand.rank} frame ${vi + 1}`}
                              onClick={() => setPreview({ src: mediaUrl(rel), alt: `Candidate #${cand.rank}`, title: `Blind Candidate #${cand.rank} (${cand.dt_from_anchor_a_s >= 0 ? "+" : ""}${cand.dt_from_anchor_a_s.toFixed(1)}s)`, subtitle: `${currentP2.blind_b_cam} · ${cand.vehicle_class}` })}
                            />
                          ))}
                        </div>
                        {cand.plate_crops[0] && (
                          <img
                            className="v3-blind-plate-img"
                            src={mediaUrl(cand.plate_crops[0])}
                            alt="Blind plate crop"
                            onClick={() => setPreview({ src: mediaUrl(cand.plate_crops[0]), alt: "Blind plate", title: `Blind #${cand.rank} Plate Crop`, subtitle: cand.plate_text ? `Raw OCR: ${cand.plate_text}` : "Unreadable raw OCR (scored via Soft CTC)" })}
                          />
                        )}
                        <button
                          className={`v3-btn ${isMatched ? "primary" : "match-cand"}`}
                          disabled={saving}
                          onClick={() => void submitTrajectoryVerdict("protocol2", currentP2.item_id, "match", cand.uid)}
                        >
                          {isMatched ? "✓ Matched (Saved)" : `✓ Match Candidate #${cand.rank}`}
                        </button>
                      </article>
                    );
                  })}
                </div>

                <div className="v3-action-bar">
                  <div className="v3-input-group">
                    <label className="v3-notes-label">
                      <span>Notes (optional)</span>
                      <input value={trajNotesDraft} onChange={(e) => setTrajNotesDraft(e.target.value)} placeholder="e.g. turned off before Blind B, or silver SUV matched #1" />
                    </label>
                  </div>
                  <div className="v3-verdict-buttons">
                    <button className="v3-btn danger" disabled={saving} onClick={() => void submitTrajectoryVerdict("protocol2", currentP2.item_id, "not_present")}>
                      ✗ Not Present / Turned Off
                    </button>
                    <button className="v3-btn quiet" disabled={saving} onClick={() => void submitTrajectoryVerdict("protocol2", currentP2.item_id, "unsure")}>
                      ? Unsure / Too Blurry
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {preview && (
        <div className="v3-lightbox-backdrop" role="dialog" aria-modal="true" aria-label={preview.title} onClick={() => setPreview(null)}>
          <div className="v3-lightbox-content" onClick={(e) => e.stopPropagation()}>
            <div className="v3-lightbox-head">
              <div>
                <strong>{preview.title}</strong>
                {preview.subtitle && <span>{preview.subtitle}</span>}
              </div>
              <button className="v3-btn quiet" onClick={() => setPreview(null)}>✕ Close (Esc)</button>
            </div>
            <img src={preview.src} alt={preview.alt} />
          </div>
        </div>
      )}
    </main>
  );
}
