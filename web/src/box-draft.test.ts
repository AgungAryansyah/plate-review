import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearBoxDraft, readBoxDraft, writeBoxDraft } from "./box-draft";

const settings = {
  min_confidence: 0.45,
  jitter_px: 3,
  smoothing_radius: 2,
  minimum_frames: 2,
  max_area_fraction: 0.08,
  max_size_ratio: 3,
};
const choice = { id: "track-1", selected: true, plate_text: "B1234CD" };
const fullTrack = {
  ...choice,
  detections: [{ frame: 1, timestamp_ms: 100, x_min: 1, y_min: 2, x_max: 3, y_max: 4, confidence: 0.9 }],
};
const draft = { revision: 2, tracks: [choice], settings };
const key = "plate-box-draft:clip-1";

beforeEach(() => {
  const entries = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => entries.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { entries.set(key, value); }),
    removeItem: vi.fn((key: string) => { entries.delete(key); }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("box draft storage", () => {
  it("stores only editable track choices and restores them", () => {
    expect(writeBoxDraft("clip-1", { ...draft, tracks: [fullTrack] })).toBe(true);

    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(draft);
    expect(readBoxDraft("clip-1")).toEqual({ status: "ok", draft });
  });

  it("reads legacy drafts with full detection data as choices", () => {
    localStorage.setItem(key, JSON.stringify({ ...draft, tracks: [fullTrack] }));

    expect(readBoxDraft("clip-1")).toEqual({ status: "ok", draft });
  });

  it("distinguishes missing and invalid drafts", () => {
    expect(readBoxDraft("clip-1")).toEqual({ status: "missing" });
    localStorage.setItem(key, "{broken");
    expect(readBoxDraft("clip-1")).toEqual({ status: "invalid" });
  });

  it("reports storage failures without throwing", () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("denied"); });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota exceeded"); });
    vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new Error("denied"); });

    expect(readBoxDraft("clip-1")).toEqual({ status: "unavailable" });
    expect(writeBoxDraft("clip-1", draft)).toBe(false);
    expect(clearBoxDraft("clip-1")).toBe(false);
  });
});
