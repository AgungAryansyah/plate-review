import type { BoxSettings, BoxTrack } from "./box-contracts";

export type BoxDraft = {
  revision: number;
  tracks: Pick<BoxTrack, "id" | "selected" | "plate_text">[];
  settings: BoxSettings;
};

export type BoxDraftReadResult =
  | { status: "ok"; draft: BoxDraft }
  | { status: "missing" | "invalid" | "unavailable" };

function draftKey(id: string): string {
  return `plate-box-draft:${id}`;
}

function parseDraft(value: unknown): BoxDraft | null {
  if (!value || typeof value !== "object") return null;
  const draft = value as Record<string, unknown>;
  if (!Number.isInteger(draft.revision) || (draft.revision as number) < 0 || !Array.isArray(draft.tracks) || !draft.settings || typeof draft.settings !== "object") return null;
  const settings = draft.settings as Record<string, unknown>;
  const fields = ["min_confidence", "jitter_px", "smoothing_radius", "minimum_frames", "max_area_fraction", "max_size_ratio"] as const;
  if (!fields.every((field) => typeof settings[field] === "number" && Number.isFinite(settings[field]))) return null;
  const tracks: BoxDraft["tracks"] = [];
  for (const value of draft.tracks) {
    if (!value || typeof value !== "object") return null;
    const track = value as Record<string, unknown>;
    if (typeof track.id !== "string" || typeof track.selected !== "boolean" || typeof track.plate_text !== "string") return null;
    tracks.push({ id: track.id, selected: track.selected, plate_text: track.plate_text });
  }
  return { revision: draft.revision as number, tracks, settings: Object.fromEntries(fields.map((field) => [field, settings[field]])) as unknown as BoxSettings };
}

export function readBoxDraft(id: string): BoxDraftReadResult {
  let stored: string | null;
  try { stored = localStorage.getItem(draftKey(id)); }
  catch { return { status: "unavailable" }; }
  if (stored === null) return { status: "missing" };
  try {
    const draft = parseDraft(JSON.parse(stored));
    return draft ? { status: "ok", draft } : { status: "invalid" };
  } catch { return { status: "invalid" }; }
}

export function writeBoxDraft(id: string, draft: BoxDraft): boolean {
  const compact = parseDraft(draft);
  if (!compact) return false;
  try { localStorage.setItem(draftKey(id), JSON.stringify(compact)); return true; }
  catch { return false; }
}

export function clearBoxDraft(id: string): boolean {
  try { localStorage.removeItem(draftKey(id)); return true; }
  catch { return false; }
}
