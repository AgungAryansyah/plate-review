import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BoxReview from "./BoxReview";
import { pickDiverseNextNationwideClip } from "./NationwideDeck";

const clip = { id: "clip-1", source_video_id: "video-1", export_job_id: "export-1", name: "drive-a-clip.mp4", bytes: 1500, duration_ms: 2100, status: "complete" as const, progress: 1, error: null };
const detail = { clip, meta: { width: 1280, height: 720, fps: 25, frame_count: 53 }, tracks: [{ id: "box-01", selected: false, plate_text: "", detections: [0, 40, 80].map((timestamp_ms, frame) => ({ frame, timestamp_ms, x_min: 100, y_min: 200, x_max: 220, y_max: 240, confidence: 0.9 })) }], settings: { min_confidence: 0.45, jitter_px: 3, smoothing_radius: 2, minimum_frames: 2, max_area_fraction: 0.08, max_size_ratio: 3 }, revision: 7, job: null };
function response(body: unknown) { return { ok: true, status: 200, json: async () => body } as Response; }

describe("Plate boxes", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    });
  });

  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("restores a matching browser draft after remount", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(detail)));
    const user = userEvent.setup();
    const view = render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 123 CD");
    fireEvent.change(screen.getByRole("slider", { name: "Minimum confidence" }), { target: { value: "0.6" } });
    view.unmount();

    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 123 CD");
    expect(screen.getByRole("checkbox", { name: "Include box box-01" })).toBeChecked();
    expect(screen.getByRole("slider", { name: "Minimum confidence" })).toHaveValue("0.6");
  });

  it("protects a draft from a different revision until the user restores it", async () => {
    const key = "plate-box-draft:clip-1";
    const original = JSON.stringify({ revision: 6, tracks: [{ id: "box-01", selected: true, plate_text: "D 456 EF" }], settings: detail.settings });
    const storage = new Map([[key, original]]);
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => storage.get(name) ?? null,
      setItem: (name: string, value: string) => storage.set(name, value),
      removeItem: (name: string) => storage.delete(name),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(detail)));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));

    expect(screen.getByRole("alert")).toHaveTextContent("editing is paused");
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save review" })).toBeDisabled();
    expect(storage.get(key)).toBe(original);
    await user.click(screen.getByRole("button", { name: "Restore browser draft" }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("D 456 EF");
    expect(JSON.parse(storage.get(key)!)).toEqual(expect.objectContaining({ revision: 7, tracks: [{ id: "box-01", selected: true, plate_text: "D 456 EF" }] }));
  });

  it("warns when an edit cannot be saved in browser storage", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => { throw new Error("Storage full"); },
      removeItem: () => undefined,
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(detail)));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 123");
    expect(screen.getByRole("alert")).toHaveTextContent("Browser draft could not be saved");
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 123");
  });

  it("retains an in-memory edit after leaving and reopening during a save when browser storage fails", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => { throw new Error("Storage full"); },
      removeItem: () => undefined,
    });
    let finishSave!: (result: Response) => void;
    const pendingSave = new Promise<Response>((resolve) => { finishSave = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([clip]);
      if (path.endsWith("/review") && init?.method === "PUT") return pendingSave;
      return response(detail);
    }));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 123");
    await user.click(screen.getByRole("button", { name: "Save review" }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), " CD");
    await user.click(screen.getByTitle("Back to clips (Esc)"));
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 123 CD");
    await act(async () => finishSave(response({ ...detail, revision: 8, tracks: [{ ...detail.tracks[0], selected: true, plate_text: "B 123" }] })));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 123 CD");
    expect(screen.getByRole("alert")).toHaveTextContent("Browser draft could not be saved");
  });

  it("rebases a stored draft when reopening a closed review", async () => {
    const key = "plate-box-draft:clip-1";
    const storage = new Map([[key, JSON.stringify({ revision: 7, tracks: [{ id: "box-01", selected: true, plate_text: "D 456 EF" }], settings: detail.settings })]]);
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => storage.get(name) ?? null,
      setItem: (name: string, value: string) => storage.set(name, value),
      removeItem: (name: string) => storage.delete(name),
    });
    const closed = { ...detail, clip: { ...clip, review_state: "closed_without_export" as const } };
    const reopened = { ...detail, revision: 8, clip: { ...clip, review_state: "need_label" as const } };
    let current: typeof closed | typeof reopened = closed;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([current.clip]);
      if (path.endsWith("/reopen") && init?.method === "POST") { current = reopened; return response(reopened); }
      return response(current);
    }));
    const user = userEvent.setup();
    const view = render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Reopen review" }));
    await waitFor(() => expect(JSON.parse(storage.get(key)!)).toEqual(expect.objectContaining({ revision: 8, tracks: [{ id: "box-01", selected: true, plate_text: "D 456 EF" }] })));
    view.unmount();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("D 456 EF");
    expect(screen.queryByText(/different review revision/)).not.toBeInTheDocument();
  });

  it("preserves candidate edits across screens and saves accepted OCR with the current revision", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const reviewClip = { ...clip, id: "clip-candidate-review", name: "candidate-review.mp4" };
    const reviewDetail = { ...detail, clip: reviewClip, tracks: [detail.tracks[0], { ...detail.tracks[0], id: "box-02" }] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([reviewClip]);
      if (path === "/api/boxes/ocr/models") return response({ models: [{ id: "model-1", label: "Model 1" }], default_model: "model-1" });
      if (path.includes("/ocr?")) return response({ job: null, stale: false, suggestions: [{ id: "box-01", text: "B 123 CD", confidence: 0.95, crops: [] }] });
      if (path.endsWith("/review") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        return response({ ...reviewDetail, revision: 8, tracks: reviewDetail.tracks.map((track) => ({ ...track, ...body.tracks.find((item: { id: string }) => item.id === track.id) })) });
      }
      return response(reviewDetail);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /candidate-review\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));
    await screen.findByText("OCR: B 123 CD · 95%");
    const firstCandidate = screen.getByRole("textbox", { name: "Plate text for box box-01" }).closest("article")!;
    const secondCandidate = screen.getByRole("textbox", { name: "Plate text for box box-02" }).closest("article")!;
    expect(within(secondCandidate).getByText("OCR suggestion unavailable")).toBeInTheDocument();
    expect(within(secondCandidate).getByRole("button", { name: "Accept suggestion" })).toBeDisabled();
    const fallbackImage = within(secondCandidate).getByRole("img", { name: "Candidate box-02 at frame 0" });
    expect(fallbackImage).toHaveAttribute("src", "/api/boxes/clips/clip-candidate-review/frame?timestamp_ms=0&x1=100&y1=200&x2=220&y2=240");
    expect(fallbackImage).toHaveAttribute("loading", "lazy");
    await user.click(within(firstCandidate).getByRole("button", { name: "Accept suggestion" }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 123 CD");
    expect(screen.getByRole("checkbox", { name: "Include box box-01" })).toBeChecked();
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-02" }), "D 456 EF");

    await user.click(screen.getByRole("button", { name: /Back to clip editor/ }));
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 123 CD");
    expect(screen.getByRole("textbox", { name: "Plate text for box box-02" })).toHaveValue("D 456 EF");
    await user.click(screen.getByRole("button", { name: "Save review" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/boxes/clips/clip-candidate-review/review",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ expected_revision: 7, tracks: [
        { id: "box-01", selected: true, plate_text: "B 123 CD" },
        { id: "box-02", selected: true, plate_text: "D 456 EF" },
      ], settings: detail.settings }) }),
    ));
  });

  it("stops polling OCR status once the job is complete", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/boxes/clips") return response([clip]);
        if (path === "/api/boxes/ocr/models") return response({ models: [{ id: "model-1", label: "Model 1" }], default_model: "model-1" });
        if (path.includes("/ocr?")) return response({ job: { id: "ocr-1", status: "complete", phase: "Complete", progress: 1, completed: 1, total: 1, elapsed_seconds: 1, eta_seconds: 0, error: null }, stale: false, suggestions: [] });
        return response(detail);
      });
      vi.stubGlobal("fetch", fetchMock);
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<BoxReview onBack={() => undefined} />);

      await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
      await screen.findByText("1 / 1 completed");
      const ocrCallsBefore = fetchMock.mock.calls.filter(([path]) => String(path).includes("/ocr?")).length;
      expect(ocrCallsBefore).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
      const ocrCallsAfter = fetchMock.mock.calls.filter(([path]) => String(path).includes("/ocr?")).length;
      expect(ocrCallsAfter).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains candidate text after a failed save and opens its frame in the clip editor", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const reviewClip = { ...clip, id: "clip-failed-save", name: "failed-save.mp4" };
    const track = { ...detail.tracks[0], detections: detail.tracks[0].detections.map((item) => ({ ...item, frame: item.frame + 10, timestamp_ms: item.timestamp_ms + 400 })) };
    const reviewDetail = { ...detail, clip: reviewClip, tracks: [track] };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([reviewClip]);
      if (path.endsWith("/review") && init?.method === "PUT") return { ok: false, status: 409, json: async () => ({ error: "Review has changed" }) } as Response;
      return response(reviewDetail);
    }));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /failed-save\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 789 XY");
    await user.click(screen.getByRole("button", { name: "Save review" }));
    expect(await screen.findByText("Review has changed")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 789 XY");
    screen.getByRole("region", { name: "Plate candidate review" }).scrollTop = 240;
    fireEvent.scroll(screen.getByRole("region", { name: "Plate candidate review" }));
    await user.click(screen.getByRole("button", { name: "View in clip" }));
    expect(screen.getByRole("slider", { name: "Clip timeline" })).toHaveValue("400");
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 789 XY");
    await user.click(screen.getByRole("button", { name: "Return to candidate review" }));
    expect(screen.getByRole("region", { name: "Plate candidate review" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Plate candidate review" }).scrollTop).toBe(240);
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 789 XY");
    expect(screen.getByRole("checkbox", { name: "Include box box-01" })).toBeChecked();
  });

  it("keeps edits made in the clip editor while a candidate review save is pending", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    let finishSave!: (result: Response) => void;
    const pendingSave = new Promise<Response>((resolve) => { finishSave = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([clip]);
      if (path.endsWith("/review") && init?.method === "PUT") return pendingSave;
      return response(detail);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 123");
    await user.click(screen.getByRole("button", { name: "Save review" }));
    await user.click(screen.getByRole("button", { name: "View in clip" }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), " CD");
    await act(async () => finishSave(response({ ...detail, revision: 8, tracks: [{ ...detail.tracks[0], selected: true, plate_text: "B 123" }] })));
    await user.click(screen.getByRole("button", { name: "Return to candidate review" }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 123 CD");
    await waitFor(() => expect(JSON.parse(localStorage.getItem("plate-box-draft:clip-1")!)).toEqual(expect.objectContaining({
      revision: 8,
      tracks: expect.arrayContaining([expect.objectContaining({ id: "box-01", selected: true, plate_text: "B 123 CD" })]),
    })));
    await user.click(screen.getByRole("button", { name: "Save review" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/boxes/clips/clip-1/review", expect.objectContaining({
      method: "PUT", body: expect.stringContaining('"expected_revision":8'),
    })));
  });

  it("restores the selected candidate and scroll position across repeated trips to the clip editor", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const twoTrackDetail = {
      ...detail,
      tracks: [
        detail.tracks[0],
        { ...detail.tracks[0], id: "box-02", detections: detail.tracks[0].detections.map((item) => ({ ...item, frame: item.frame + 10, timestamp_ms: item.timestamp_ms + 400 })) },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(twoTrackDetail)));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-02" }), "D 222 EE");
    const reviewScreen = screen.getByRole("region", { name: "Plate candidate review" });
    reviewScreen.scrollTop = 180;
    fireEvent.scroll(reviewScreen);

    const card2 = screen.getByRole("textbox", { name: "Plate text for box box-02" }).closest("article")!;
    await user.click(within(card2).getByRole("button", { name: "View in clip" }));
    await user.click(screen.getAllByRole("button", { name: "Jump" })[0]);
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" }).closest(".track-row")).toHaveClass("focused");

    await user.click(screen.getByRole("button", { name: "Return to candidate review" }));
    expect(screen.getByRole("region", { name: "Plate candidate review" }).scrollTop).toBe(180);
    expect(screen.getByRole("textbox", { name: "Plate text for box box-02" }).closest("article")).toHaveClass("focused");

    screen.getByRole("region", { name: "Plate candidate review" }).scrollTop = 320;
    const card1 = screen.getByRole("textbox", { name: "Plate text for box box-01" }).closest("article")!;
    await user.click(within(card1).getByRole("button", { name: "View in clip" }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 111 AA");

    await user.click(screen.getByRole("button", { name: "Return to candidate review" }));
    expect(screen.getByRole("region", { name: "Plate candidate review" }).scrollTop).toBe(320);
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" }).closest("article")).toHaveClass("focused");
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 111 AA");
    expect(screen.getByRole("textbox", { name: "Plate text for box box-02" })).toHaveValue("D 222 EE");
  });

  it("does not re-filter detections when typing plate text", async () => {
    const detections = [...detail.tracks[0].detections];
    const filterSpy = vi.spyOn(detections, "filter");
    const clipDetail = { ...detail, tracks: [{ ...detail.tracks[0], detections }] };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(clipDetail)));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(filterSpy).toHaveBeenCalledTimes(1);

    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 1234 CD");
    expect(filterSpy).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(localStorage.getItem("plate-box-draft:clip-1")!);
    expect(saved.tracks).toEqual([{ id: "box-01", selected: true, plate_text: "B 1234 CD" }]);

    fireEvent.change(screen.getByRole("slider", { name: "Minimum confidence" }), { target: { value: "0.6" } });
    expect(filterSpy).toHaveBeenCalledTimes(2);
  });

  it("merges compact Save review responses without re-filtering detections", async () => {
    const detections = [...detail.tracks[0].detections];
    const filterSpy = vi.spyOn(detections, "filter");
    const clipDetail = { ...detail, tracks: [{ ...detail.tracks[0], detections }] };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([clip]);
      if (path.endsWith("/review") && init?.method === "PUT") {
        return response({ revision: 8, review_state: "need_label", tracks: [{ id: "box-01", selected: true, plate_text: "B 1234 CD" }], settings: detail.settings });
      }
      return response(clipDetail);
    }));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(filterSpy).toHaveBeenCalledTimes(1);

    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "b 1234 cd");
    await user.click(screen.getByRole("button", { name: "Save review" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B 1234 CD"));
    expect(localStorage.getItem("plate-box-draft:clip-1")).toBeNull();
    expect(filterSpy).toHaveBeenCalledTimes(1);
  });

  it("caps visible OCR crops per card at two until expanded", async () => {
    const crops = Array.from({ length: 5 }, (_, index) => ({
      frame: index,
      timestamp_ms: index * 40,
      box: [100, 200, 220, 240] as [number, number, number, number],
      sharpness: 10 - index,
      text: "B 123 CD",
      confidence: 0.95,
    }));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([clip]);
      if (path === "/api/boxes/ocr/models") return response({ models: [{ id: "model-1", label: "Model 1" }], default_model: "model-1" });
      if (path.includes("/ocr?")) return response({ job: null, stale: false, suggestions: [{ id: "box-01", text: "B 123 CD", confidence: 0.95, crops }] });
      return response(detail);
    }));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));
    await screen.findByText("OCR: B 123 CD · 95%");

    const card = screen.getByRole("textbox", { name: "Plate text for box box-01" }).closest("article")!;
    expect(within(card).getAllByRole("img", { name: /Plate crop at frame/ })).toHaveLength(2);
    await user.click(within(card).getByRole("button", { name: "Show all 5 crops" }));
    expect(within(card).getAllByRole("img", { name: /Plate crop at frame/ })).toHaveLength(5);
    await user.click(within(card).getByRole("button", { name: "Show fewer crops" }));
    expect(within(card).getAllByRole("img", { name: /Plate crop at frame/ })).toHaveLength(2);
  });

  it("marks a clip Done directly from the candidate review screen", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([clip]);
      if (path.endsWith("/done") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return response({
          clip: {
            ...detail,
            revision: 8,
            clip: { ...clip, review_state: "complete" as const },
            tracks: [{ ...detail.tracks[0], ...body.tracks[0] }],
          },
          saved_to: "dataset-exports/drive-a-clip",
        });
      }
      return response(detail);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 999 ZZ");
    await user.click(screen.getByRole("button", { name: "Done" }));

    const reviewRegion = screen.getByRole("region", { name: "Plate candidate review" });
    expect(await within(reviewRegion).findByText(/Saved on this PC/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done · overwrite saved version" })).toBeInTheDocument();
    expect(localStorage.getItem("plate-box-draft:clip-1")).toBeNull();
  });

  it("changes video playback speed and Frame preview FPS", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(detail)));
    const user = userEvent.setup();
    const { container } = render(<BoxReview keybindings onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    const video = container.querySelector("video") as HTMLVideoElement;
    const speedButton = screen.getByRole("button", { name: "Playback speed" });
    expect(speedButton).toHaveTextContent("1×");
    expect(video.playbackRate).toBe(1);

    await user.click(speedButton);
    expect(speedButton).toHaveTextContent("2×");
    expect(video.playbackRate).toBe(2);

    fireEvent.keyDown(window, { key: "j" });
    expect(speedButton).toHaveTextContent("1×");
    expect(video.playbackRate).toBe(1);

    fireEvent.keyDown(window, { key: "l" });
    expect(speedButton).toHaveTextContent("2×");
    expect(video.playbackRate).toBe(2);

    await user.click(screen.getByRole("button", { name: "Frame preview" }));
    const fpsSelect = screen.getByRole("combobox", { name: "Frame preview FPS" });
    expect(fpsSelect).toHaveValue("5");
    await user.selectOptions(fpsSelect, "15");
    expect(fpsSelect).toHaveValue("15");
  });

  it("paginates large candidate lists and restores page and scroll position on return", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const manyTracks = Array.from({ length: 30 }, (_, index) => ({
      ...detail.tracks[0],
      id: `box-${String(index + 1).padStart(2, "0")}`,
      detections: detail.tracks[0].detections.map((item) => ({ ...item, timestamp_ms: item.timestamp_ms + index * 40 })),
    }));
    const largeDetail = { ...detail, tracks: manyTracks };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(largeDetail)));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(screen.getAllByRole("textbox", { name: /Plate text for box/ })).toHaveLength(24);
    await user.click(screen.getByRole("button", { name: "Review plate candidates" }));

    const reviewRegion = screen.getByRole("region", { name: "Plate candidate review" });
    expect(within(reviewRegion).getAllByRole("article")).toHaveLength(24);
    expect(within(screen.getByRole("navigation", { name: "Candidate pages" })).getByText("Page 1 of 2 · 1–24 of 30")).toBeInTheDocument();

    await user.click(within(screen.getByRole("navigation", { name: "Candidate pages" })).getByRole("button", { name: "Next page" }));
    expect(within(reviewRegion).getAllByRole("article")).toHaveLength(6);
    expect(within(screen.getByRole("navigation", { name: "Candidate pages" })).getByText("Page 2 of 2 · 25–30 of 30")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-26" })).toBeInTheDocument();

    reviewRegion.scrollTop = 190;
    const card26 = screen.getByRole("textbox", { name: "Plate text for box box-26" }).closest("article")!;
    await user.click(within(card26).getByRole("button", { name: "View in clip" }));

    await user.click(screen.getByRole("button", { name: "Prev" }));
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Return to candidate review" }));
    const restoredRegion = screen.getByRole("region", { name: "Plate candidate review" });
    expect(restoredRegion.scrollTop).toBe(190);
    expect(within(screen.getByRole("navigation", { name: "Candidate pages" })).getByText("Page 2 of 2 · 25–30 of 30")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-26" }).closest("article")).toHaveClass("focused");
  });

  it("clears a prior storage warning after Done completes and clears the draft", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => { throw new Error("Storage full"); },
      removeItem: () => undefined,
    });
    const doneDetail = {
      ...detail,
      revision: 8,
      clip: { ...clip, review_state: "complete" as const },
      tracks: [{ ...detail.tracks[0], selected: true, plate_text: "B 123" }],
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([clip]);
      if (path.endsWith("/done") && init?.method === "POST") return response({ clip: doneDetail, saved_to: "dataset-exports/drive-a-clip" });
      return response(detail);
    }));
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.type(screen.getByRole("textbox", { name: "Plate text for box box-01" }), "B 123");
    expect(screen.getByRole("alert")).toHaveTextContent("Browser draft could not be saved");

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText(/Saved on this PC/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await user.click(screen.getByTitle("Back to clips (Esc)"));
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("starts with clip selection and does not load video or segment until requested", async () => {
    const initialDetail = { ...detail, clip: { ...clip, status: "unsegmented" } };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([clip]);
      if (path === "/api/boxes/clips/clip-1") return response(initialDetail);
      if (path.endsWith("/segment")) return response({ status: "queued", progress: 0, phase: "queued", logs: [], error: null });
      if (path.endsWith("/review") && init?.method === "PUT") return response(initialDetail);
      return response({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    expect(await screen.findByRole("heading", { name: "Plate clips" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/boxes/clips/clip-1/stream", expect.anything());
    expect(fetchMock).not.toHaveBeenCalledWith("/api/boxes/clips/clip-1/segment", expect.anything());

    await user.click(screen.getByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(await screen.findByRole("heading", { name: /Plate candidates/ })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Include box box-01" })).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: /Maximum area fraction/ })).toHaveValue("0.08");
    expect(screen.getByRole("slider", { name: /Maximum size ratio/ })).toHaveValue("3");
    expect(screen.getByRole("img", { name: "Detected plate boxes" }).querySelectorAll("g")).toHaveLength(1);
    // A large seek into a gap must not leave the last nearby track box stuck on screen.
    fireEvent.change(screen.getByRole("slider", { name: "Clip timeline" }), { target: { value: "300" } });
    expect(screen.getByRole("img", { name: "Detected plate boxes" }).querySelectorAll("g")).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalledWith("/api/boxes/clips/clip-1/segment", expect.anything());

    await user.click(screen.getByRole("button", { name: "Segment plates" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/boxes/clips/clip-1/segment", expect.objectContaining({ method: "POST", body: "{}" })));
  });

  it("opens segmentation progress and logs in a header popup and disables edits while running", async () => {
    const activeDetail = { ...detail, clip: { ...clip, status: "running" as const, progress: 0.5 }, job: { status: "running" as const, progress: 0.5, phase: "Tracking", logs: ["Tracking frames"], error: null } };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([activeDetail.clip]) : response(activeDetail));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(screen.queryByText("Tracking frames")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Segmentation running" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Segmentation log" }));
    expect(await screen.findByText("Tracking frames")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Segmentation progress and log" })).toBeInTheDocument();

    const completedDetail = { ...detail, job: { status: "complete" as const, progress: 1, phase: "Complete", logs: ["Export ready"], error: null } };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(completedDetail));
    await user.click(screen.getByRole("button", { name: /^←$/ }));
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(screen.queryByText("Export ready")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Segmentation log" }));
    expect(await screen.findByText("Export ready")).toBeInTheDocument();
  });

  it("filters every clip state and segments selected pending/failed clips sequentially", async () => {
    const queueClips = [
      { ...clip, review_state: "need_label" as const },
      { ...clip, id: "clip-done", name: "done.mp4", review_state: "complete" as const },
      { ...clip, id: "clip-pending", name: "pending.mp4", status: "unsegmented" as const, progress: 0 },
      { ...clip, id: "clip-failed", name: "failed.mp4", status: "failed" as const, progress: 0, error: "worker stopped" },
      { ...clip, id: "clip-running", name: "running.mp4", status: "running" as const, progress: 0.4 },
    ];
    let activePosts = 0;
    let maxActivePosts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response(queueClips);
      if (path.endsWith("/segment") && init?.method === "POST") {
        activePosts++;
        maxActivePosts = Math.max(maxActivePosts, activePosts);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activePosts--;
        return response({ status: "queued", progress: 0, phase: "queued", logs: [], error: null });
      }
      return response(detail);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    expect(await screen.findByRole("heading", { name: "Plate clips" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /drive-a-clip\.mp4/ })).toBeInTheDocument();
    const filter = screen.getByRole("combobox", { name: "Filter clips by status" });
    expect(screen.getByRole("option", { name: "All clips" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Complete" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Need label" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Failed" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Unsegmented" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Processing (queued / running)" })).toBeInTheDocument();
    await user.selectOptions(filter, "complete");
    expect(await screen.findByRole("button", { name: /done\.mp4/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /drive-a-clip\.mp4/ })).not.toBeInTheDocument();
    await user.selectOptions(filter, "need_label");
    expect(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ })).toBeInTheDocument();
    await user.selectOptions(filter, "unsegmented");
    expect(await screen.findByRole("button", { name: /pending\.mp4/ })).toBeInTheDocument();
    await user.selectOptions(filter, "failed");
    expect(await screen.findByRole("button", { name: /failed\.mp4/ })).toBeInTheDocument();
    await user.selectOptions(filter, "processing");
    expect(await screen.findByRole("button", { name: /running\.mp4/ })).toBeInTheDocument();
    await user.selectOptions(filter, "all");
    const pending = screen.getByRole("checkbox", { name: "Select pending.mp4 for segmentation" });
    const failed = screen.getByRole("checkbox", { name: "Select failed.mp4 for segmentation" });
    await user.click(pending);
    await user.click(failed);
    await user.click(screen.getByRole("button", { name: "Segment 2 selected" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => String(path).endsWith("/segment"))).toHaveLength(2));
    expect(fetchMock.mock.calls.filter(([path]) => String(path).endsWith("/segment")).map(([path]) => String(path))).toEqual([
      "/api/boxes/clips/clip-pending/segment", "/api/boxes/clips/clip-failed/segment",
    ]);
    expect(maxActivePosts).toBe(1);
  });

  it("keeps the native source visible while paused and zooms its overlay together", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(detail));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByRole("img", { name: "Detected plate boxes" })).toHaveStyle({ transform: "translate(0px, 0px) scale(1.25)" });
    expect(screen.queryByRole("img", { name: /Decoded source frame/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Frame preview" })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/frame?"))).toBe(false);
  });

  it("hides both box outlines and labels without changing track inclusion", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(detail));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));

    expect(screen.getByRole("img", { name: "Detected plate boxes" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Hide boxes" }));
    expect(screen.queryByRole("img", { name: "Detected plate boxes" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show boxes" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("checkbox", { name: "Include box box-01" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Show boxes" }));
    expect(screen.getByRole("img", { name: "Detected plate boxes" }).querySelectorAll("g")).toHaveLength(1);
    expect(screen.getByRole("checkbox", { name: "Include box box-01" })).not.toBeChecked();
  });

  it("keeps the displayed frame's boxes aligned until the next PNG is decoded", async () => {
    type PreloadImage = { src: string; onload: ((event: Event) => void) | null; onerror: ((event: Event) => void) | null; decode: () => Promise<void> };
    const images: PreloadImage[] = [];
    const decodeResolvers: Array<() => void> = [];
    class ControlledImage implements PreloadImage {
      src = "";
      onload: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      decode() { return new Promise<void>((resolve) => decodeResolvers.push(resolve)); }
      constructor() { images.push(this); }
    }
    vi.stubGlobal("Image", ControlledImage);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const movingTrack = { ...detail.tracks[0], detections: [0, 40, 80].map((timestamp_ms, frame) => ({ frame, timestamp_ms, x_min: 100 + frame * 200, y_min: 200, x_max: 220 + frame * 200, y_max: 240, confidence: 0.9 })) };
    const movingDetail = { ...detail, tracks: [movingTrack] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(movingDetail));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Frame preview" }));

    await waitFor(() => expect(images).toHaveLength(1));
    images[0].onload?.(new Event("load"));
    await waitFor(() => expect(decodeResolvers).toHaveLength(1));
    decodeResolvers[0]();
    await waitFor(() => expect(screen.getByRole("img", { name: "Decoded source frame at 0:00" })).toBeInTheDocument());
    const boxes = () => screen.getByRole("img", { name: "Detected plate boxes" }).querySelector("rect");
    expect(boxes()).toHaveAttribute("x", "100");

    fireEvent.change(screen.getByRole("slider", { name: "Clip timeline" }), { target: { value: "40" } });
    await waitFor(() => expect(images).toHaveLength(2));
    expect(images[1].src).toContain("timestamp_ms=40");
    expect(screen.getByRole("img", { name: "Decoded source frame at 0:00" })).toBeInTheDocument();
    expect(boxes()).toHaveAttribute("x", "100");
    images[1].onload?.(new Event("load"));
    await waitFor(() => expect(decodeResolvers).toHaveLength(2));
    expect(boxes()).toHaveAttribute("x", "100");
    decodeResolvers[1]();
    await waitFor(() => expect(images[1].src).toContain("timestamp_ms=40"));
    await waitFor(() => expect(boxes()).toHaveAttribute("x", "300"));
  });

  it("explains all filters and that they do not rerun segmentation", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(detail));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));

    expect(screen.getByText("These filters affect boxes shown and exported. They do not rerun SAM.")).toBeInTheDocument();
    expect(screen.getByText(/Smooth small box-edge changes within this many pixels/)).toBeInTheDocument();
    expect(screen.getByText(/neighbors within this many frames/)).toBeInTheDocument();
    expect(screen.getByText(/lower confidence score/)).toBeInTheDocument();
    expect(screen.getByText(/at least this many frames/)).toBeInTheDocument();
    expect(screen.getByText(/share of the full frame/)).toBeInTheDocument();
    expect(screen.getByText(/nearby median width or height/)).toBeInTheDocument();
  });

  it("selects a box on captured pointer click, but keeps selection while dragging to pan", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    const otherTrack = { ...detail.tracks[0], id: "box-02", detections: detail.tracks[0].detections.map((detection) => ({ ...detection, x_min: 300, x_max: 420 })) };
    const twoTrackDetail = { ...detail, tracks: [...detail.tracks, otherTrack] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(twoTrackDetail));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const { container } = render(<BoxReview onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    await user.click(screen.getByRole("button", { name: "Zoom in" }));

    const stage = container.querySelector(".box-stage") as HTMLDivElement;
    Object.defineProperty(stage, "setPointerCapture", { value: vi.fn() });
    const [first, second] = screen.getByRole("img", { name: "Detected plate boxes" }).querySelectorAll("g");
    fireEvent.pointerDown(second, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    expect(second).toHaveClass("box-active");

    fireEvent.pointerDown(first, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 2, clientX: 125, clientY: 110 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 2, clientX: 125, clientY: 110 });
    expect(second).toHaveClass("box-active");
    expect(screen.getByRole("img", { name: "Detected plate boxes" })).toHaveStyle({ transform: "translate(25px, 10px) scale(1.25)" });
    expect(screen.queryByRole("img", { name: /Decoded source frame/ })).not.toBeInTheDocument();
  });

  it("supports keyboard workflow for track cycling, labeling, frame stepping, saving, done, and clip navigation", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const secondClip = { ...clip, id: "clip-2", name: "next-clip.mp4", review_state: "need_label" as const };
    const track1 = {
      ...detail.tracks[0],
      detections: [0, 40, 80].map((timestamp_ms, frame) => ({ frame, timestamp_ms, x_min: 100, y_min: 200, x_max: 220, y_max: 240, confidence: 0.9 })),
    };
    const track2 = {
      id: "box-02",
      selected: false,
      plate_text: "",
      detections: [10, 11, 12].map((frame) => ({ frame, timestamp_ms: frame * 40, x_min: 300, y_min: 200, x_max: 420, y_max: 240, confidence: 0.92 })),
    };
    const detail1 = { ...detail, clip: { ...clip, review_state: "need_label" as const }, tracks: [track1, track2] };
    const detail2 = { ...detail, clip: secondClip, tracks: [{ ...track1, id: "box-03" }] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([detail1.clip, secondClip]);
      if (path === "/api/boxes/clips/clip-1") return response(detail1);
      if (path === "/api/boxes/clips/clip-2") return response(detail2);
      if (path === "/api/boxes/clips/clip-1/review" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        return response({
          ...detail1,
          revision: 8,
          tracks: detail1.tracks.map((track) => {
            const choice = body.tracks.find((item: { id: string }) => item.id === track.id);
            return choice ? { ...track, selected: choice.selected, plate_text: choice.plate_text } : track;
          }),
        });
      }
      if (path === "/api/boxes/clips/clip-1/done" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return response({
          clip: {
            ...detail1,
            clip: { ...detail1.clip, review_state: "complete" as const },
            revision: 9,
            tracks: detail1.tracks.map((track) => {
              const choice = body.tracks.find((item: { id: string }) => item.id === track.id);
              return choice ? { ...track, selected: choice.selected, plate_text: choice.plate_text } : track;
            }),
          },
          saved_to: "dataset-exports/drive-a-clip",
        });
      }
      return response({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview keybindings onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    expect(await screen.findByRole("heading", { name: /Plate candidates/ })).toBeInTheDocument();

    const timeline = screen.getByRole("slider", { name: "Clip timeline" });
    expect(timeline).toHaveValue("0");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(timeline).toHaveValue("400");
    expect(screen.getByRole("textbox", { name: "Plate text for box box-02" }).closest(".track-row")).toHaveClass("focused");

    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(timeline).toHaveValue("0");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(timeline).toHaveValue("40");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(timeline).toHaveValue("0");

    fireEvent.keyDown(window, { key: "b" });
    expect(screen.queryByRole("img", { name: "Detected plate boxes" })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "b" });
    expect(screen.getByRole("img", { name: "Detected plate boxes" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "f" });
    expect(screen.getByRole("button", { name: "Video" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "f" });
    expect(screen.getByRole("button", { name: "Frame preview" })).toBeInTheDocument();

    const input1 = screen.getByRole("textbox", { name: "Plate text for box box-01" });
    const input2 = screen.getByRole("textbox", { name: "Plate text for box box-02" });
    const checkbox1 = screen.getByRole("checkbox", { name: "Include box box-01" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(input1).toHaveFocus();

    await user.type(input1, "AB 1234 CD");
    expect(checkbox1).toBeChecked();

    await user.keyboard("{ArrowDown}");
    expect(input2).toHaveFocus();
    expect(timeline).toHaveValue("400");

    await user.keyboard("{Enter}");
    expect(input2).not.toHaveFocus();

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/boxes/clips/clip-1/review",
      expect.objectContaining({
        method: "PUT",
        body: expect.stringContaining('"plate_text":"AB 1234 CD"'),
      }),
    ));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save review" })).toBeEnabled());

    fireEvent.keyDown(window, { key: "Enter", ctrlKey: true });
    expect(await screen.findByText(/Saved on this PC/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "n" });
    expect(await screen.findByRole("heading", { name: "next-clip.mp4" })).toBeInTheDocument();
  });

  it("clicks a bounding box to scroll, focus its plate input, and auto-tick the checkbox", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    const track1 = { ...detail.tracks[0], id: "box-01" };
    const track2 = {
      id: "box-02",
      selected: false,
      plate_text: "",
      detections: [0, 40, 80].map((timestamp_ms, frame) => ({ frame, timestamp_ms, x_min: 300, y_min: 200, x_max: 420, y_max: 240, confidence: 0.9 })),
    };
    const twoTrackDetail = { ...detail, tracks: [track1, track2] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/boxes/clips" ? response([clip]) : response(twoTrackDetail));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /drive-a-clip\.mp4/ }));
    const boxes = screen.getByRole("img", { name: "Detected plate boxes" }).querySelectorAll("g");
    expect(boxes).toHaveLength(2);

    await user.click(boxes[1]);
    const input2 = screen.getByRole("textbox", { name: "Plate text for box box-02" });
    const checkbox2 = screen.getByRole("checkbox", { name: "Include box box-02" });
    expect(input2).toHaveFocus();
    expect(scrollSpy).toHaveBeenCalledWith({ block: "center" });
    expect(checkbox2).not.toBeChecked();

    await user.type(input2, "B 42 XYZ");
    expect(checkbox2).toBeChecked();

    await user.clear(input2);
    expect(checkbox2).not.toBeChecked();
  });

  it("filters auto clips by camera and fills only empty high-confidence OCR suggestions", async () => {
    const manualClip = { ...clip, id: "manual-1", export_job_id: "export-1", name: "camera-91_manual.mp4", review_state: "need_label" as const };
    const autoClip1 = { ...clip, id: "auto-1", export_job_id: "autolabel-student-v1", name: "camera-439_clip_1.mp4", review_state: "need_label" as const };
    const autoClip2 = { ...clip, id: "auto-2", export_job_id: "autolabel-student-v1", name: "camera-152_clip_2.mp4", review_state: "need_label" as const };
    const autoClipDone = { ...clip, id: "auto-3", export_job_id: "autolabel-student-v1", name: "camera-439_clip_done.mp4", review_state: "complete" as const };
    const autoDetail = {
      ...detail,
      clip: autoClip1,
      tracks: [
        { ...detail.tracks[0], id: "box-01", selected: false, plate_text: "" },
        { ...detail.tracks[0], id: "box-02", selected: false, plate_text: "" },
        { ...detail.tracks[0], id: "box-03", selected: true, plate_text: "MANUAL1" },
      ],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([manualClip, autoClip1, autoClip2, autoClipDone]);
      if (path === "/api/boxes/ocr/models") return response({ models: [{ id: "pp-ocrv6-medium", label: "PP-OCRv6 Medium" }], default_model: "pp-ocrv6-medium" });
      if (path.includes("/ocr?")) {
        return response({
          job: { id: "ocr-1", status: "complete", phase: "complete", progress: 1, completed: 3, total: 3, elapsed_seconds: 1, eta_seconds: 0, error: null },
          stale: false,
          suggestions: [
            { id: "box-01", text: "B9121KAC", confidence: 0.96, crops: [] },
            { id: "box-02", text: "AB1234", confidence: 0.62, crops: [] },
            { id: "box-03", text: "SHOULDNOTOVERWRITE", confidence: 0.99, crops: [] },
          ],
        });
      }
      return response(autoDetail);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview mode="auto" onBack={() => undefined} />);

    // Defaults to Need label and only shows autolabel-* clips
    expect(await screen.findByRole("button", { name: /camera-439_clip_1\.mp4/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /camera-152_clip_2\.mp4/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /camera-91_manual\.mp4/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /camera-439_clip_done\.mp4/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Select pending \/ failed/ })).not.toBeInTheDocument();

    // Camera filter narrows to camera-439
    await user.selectOptions(screen.getByLabelText("Filter auto clips by camera"), "camera-439");
    expect(screen.getByRole("button", { name: /camera-439_clip_1\.mp4/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /camera-152_clip_2\.mp4/ })).not.toBeInTheDocument();

    // Open clip and click Accept >=85% OCR
    await user.click(screen.getByRole("button", { name: /camera-439_clip_1\.mp4/ }));
    const bulkBtn = await screen.findByRole("button", { name: "Accept ≥85% OCR (1)" });
    await user.click(bulkBtn);

    expect(screen.getByRole("textbox", { name: "Plate text for box box-01" })).toHaveValue("B9121KAC");
    expect(screen.getByRole("checkbox", { name: "Include box box-01" })).toBeChecked();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-02" })).toHaveValue("");
    expect(screen.getByRole("checkbox", { name: "Include box box-02" })).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: "Plate text for box box-03" })).toHaveValue("MANUAL1");
  });

  it("marks a clip unreadable from candidate review, advances to the next clip, and labels it Unreadable in the clip grid", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const auto1 = { ...clip, id: "auto-1", export_job_id: "autolabel-student-v1", name: "camera-152_clip_1.mp4", review_state: "need_label" as const };
    const auto2 = { ...clip, id: "auto-2", export_job_id: "autolabel-student-v1", name: "camera-152_clip_2.mp4", review_state: "need_label" as const };
    let clip1State: "need_label" | "closed_without_export" = "need_label";
    const detail1 = () => ({ ...detail, clip: { ...auto1, review_state: clip1State }, tracks: [{ ...detail.tracks[0], id: "box-01", selected: false, plate_text: "" }] });
    const detail2 = { ...detail, clip: auto2, tracks: [{ ...detail.tracks[0], id: "box-01", selected: false, plate_text: "" }] };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([{ ...auto1, review_state: clip1State }, auto2]);
      if (path === "/api/boxes/clips/auto-1/close" && init?.method === "POST") {
        clip1State = "closed_without_export";
        return response({ ...detail1(), revision: 8 });
      }
      if (path === "/api/boxes/clips/auto-1") return response(detail1());
      if (path === "/api/boxes/clips/auto-2") return response(detail2);
      if (path === "/api/boxes/ocr/models") return response({ models: [{ id: "pp-ocrv6-medium", label: "PP-OCRv6 Medium" }], default_model: "pp-ocrv6-medium" });
      if (path.includes("/ocr?")) return response({ job: null, stale: false, suggestions: [] });
      return response(detail1());
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<BoxReview mode="auto" onBack={() => undefined} />);

    await user.click(await screen.findByRole("button", { name: /camera-152_clip_1\.mp4/ }));
    await user.click(await screen.findByRole("button", { name: "Review plate candidates" }));
    await user.click(await screen.findByRole("button", { name: "Unreadable & Next" }));

    // Advances to clip 2 after closing clip 1
    expect(await screen.findByRole("heading", { name: "camera-152_clip_2.mp4" })).toBeInTheDocument();

    // Returning to clip list and filtering by Unreadable shows clip 1 clearly labeled Unreadable
    await user.click(screen.getByTitle("Back to clips (Esc)"));
    await user.selectOptions(screen.getByLabelText("Filter clips by status"), "closed_without_export");
    const card = await screen.findByRole("button", { name: /camera-152_clip_1\.mp4/ });
    expect(card).toHaveTextContent("Unreadable");
    expect(screen.queryByRole("button", { name: /camera-152_clip_2\.mp4/ })).not.toBeInTheDocument();
  });

  it("renders the camera distribution dashboard across manual and auto clips and filters on click", async () => {
    const c1 = { ...clip, id: "m-327", export_job_id: "export-1", name: "camera-327_manual.mp4", review_state: "complete" as const };
    const c2 = { ...clip, id: "a-152-1", export_job_id: "autolabel-student-v1", name: "camera-152_auto_1.mp4", review_state: "need_label" as const };
    const c3 = { ...clip, id: "a-439-1", export_job_id: "autolabel-student-v1", name: "camera-439_auto_1.mp4", review_state: "need_label" as const };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/boxes/clips") return response([c1, c2, c3]);
      return response(detail);
    }));
    const user = userEvent.setup();
    render(<BoxReview mode="auto" onBack={() => undefined} />);

    const dash = await screen.findByRole("region", { name: "Camera distribution dashboard" });
    expect(within(dash).getByText(/3 cameras · 3 clips/)).toBeInTheDocument();
    expect(within(dash).getByRole("button", { name: /camera-327/ })).toBeInTheDocument();
    expect(within(dash).getByRole("button", { name: /camera-152/ })).toBeInTheDocument();
    expect(within(dash).getByRole("button", { name: /camera-439/ })).toBeInTheDocument();

    // Clicking camera-439 filters Auto review clips down to camera-439 only
    await user.click(within(dash).getByRole("button", { name: /camera-439/ }));
    expect(screen.getByRole("button", { name: /camera-439_auto_1\.mp4/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /camera-152_auto_1\.mp4/ })).not.toBeInTheDocument();
  });

  it("filters Auto review clips by source (Student pipeline vs Codex pseudo-label)", async () => {
    const sClip = { ...clip, id: "s-1", export_job_id: "autolabel-student-v1", name: "camera-152_student.mp4", review_state: "need_label" as const };
    const cClip = { ...clip, id: "c-1", export_job_id: "autolabel-codex-v1", name: "camera-439_codex.mp4", review_state: "need_label" as const };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/boxes/clips") return response([sClip, cClip]);
      return response(detail);
    }));
    const user = userEvent.setup();
    render(<BoxReview mode="auto" onBack={() => undefined} />);

    expect(await screen.findByRole("button", { name: /camera-152_student\.mp4/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /camera-439_codex\.mp4/ })).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Filter auto clips by source"), "codex");
    expect(screen.getByRole("button", { name: /camera-439_codex\.mp4/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /camera-152_student\.mp4/ })).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Filter auto clips by source"), "student");
    expect(screen.getByRole("button", { name: /camera-152_student\.mp4/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /camera-439_codex\.mp4/ })).not.toBeInTheDocument();
  });

  it("isolates Nationwide review clips by region with codec/resolution/FPS badges", async () => {
    const nw1 = { ...clip, id: "nw-1", export_job_id: "nationwide-pilot-v2", name: "nw-bandung_dago-01_hevc-1080p-25fps_20261231_0-45000.mp4", review_state: "need_label" as const };
    const nw2 = { ...clip, id: "nw-2", export_job_id: "nationwide-pilot-v2", name: "nw-pekanbaru_cam1_h264-720p-20fps_20261231_0-45000.mp4", review_state: "need_label" as const };
    const auto1 = { ...clip, id: "a-1", export_job_id: "autolabel-student-v1", name: "camera-437_jogja.mp4", review_state: "need_label" as const };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/boxes/clips") return response([nw1, nw2, auto1]);
      return response(detail);
    }));
    const user = userEvent.setup();
    render(<BoxReview mode="nationwide" onBack={() => undefined} />);

    expect(await screen.findByRole("heading", { name: "Nationwide review" })).toBeInTheDocument();
    const card1 = await screen.findByRole("button", { name: /nw-bandung_dago-01/ });
    expect(card1).toHaveTextContent("HEVC · 1080p · 25fps");
    expect(screen.getByRole("button", { name: /nw-pekanbaru_cam1/ })).toHaveTextContent("H264 · 720p · 20fps");
    expect(screen.queryByRole("button", { name: /camera-437_jogja\.mp4/ })).not.toBeInTheDocument();

    const dash = screen.getByRole("region", { name: "Region distribution dashboard" });
    await user.click(within(dash).getByRole("button", { name: /bandung/ }));
    expect(screen.getByRole("button", { name: /nw-bandung_dago-01/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /nw-pekanbaru_cam1/ })).not.toBeInTheDocument();
  });

  it("renders Nationwide 3-card deck with MFSR + best photo, 5-frame expand, 1k progress bar, and Done/Unreadable gating", async () => {
    const nw1 = {
      ...clip,
      id: "nw-dark-1",
      export_job_id: "nationwide-pilot-v2",
      name: "nw-semarang_simpang-lima_hevc-1080p-25fps_dark_20261231-021500_0-35000.mp4",
      review_state: "need_label" as const,
      verified_plate_count: 0,
    };
    const nw2 = {
      ...clip,
      id: "nw-day-2",
      export_job_id: "nationwide-pilot-v2",
      name: "nw-bandung_dago_h264-1080p-25fps_day_20261231-101500_0-35000.mp4",
      review_state: "need_label" as const,
      verified_plate_count: 0,
    };
    const nwDone = {
      ...clip,
      id: "nw-done-0",
      export_job_id: "nationwide-pilot-v2",
      name: "nw-jakarta_tol-01_h264-720p-25fps_day_20261231-091500_0-35000.mp4",
      review_state: "complete" as const,
      verified_plate_count: 14,
    };
    const makeTrack = (id: string) => ({
      id,
      selected: false,
      plate_text: "",
      detections: [0, 500, 1000, 1500, 2000].map((timestamp_ms, frame) => ({
        frame,
        timestamp_ms,
        x_min: 100,
        y_min: 200,
        x_max: 240,
        y_max: 250,
        confidence: 0.92,
      })),
    });
    const nwDetail1 = {
      ...detail,
      clip: nw1,
      tracks: [makeTrack("0"), makeTrack("1"), makeTrack("2"), makeTrack("3")],
    };
    const nwDetail2 = {
      ...detail,
      clip: nw2,
      tracks: [makeTrack("0")],
    };
    const makeCrops = (txt: string) =>
      [100, 600, 1100, 1600, 2100].map((timestamp_ms, i) => ({
        frame: i * 10,
        timestamp_ms,
        box: [100, 200, 240, 250] as [number, number, number, number],
        sharpness: i === 2 ? 950 : 400 + i * 50,
        text: txt,
        confidence: 0.93,
      }));
    const doneBodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/boxes/clips") return response([nw1, nw2, nwDone]);
      if (path === "/api/boxes/ocr/models") return response({ models: [{ id: "pp-ocrv6-medium", label: "PP-OCRv6 Medium" }], default_model: "pp-ocrv6-medium" });
      if (path.includes("/nw-dark-1/ocr?")) {
        return response({
          job: { id: "o1", status: "complete", phase: "complete", progress: 1, completed: 4, total: 4, elapsed_seconds: 1, eta_seconds: 0, error: null },
          stale: false,
          suggestions: [
            { id: "0", text: "H1234AB", confidence: 0.95, mfsr_data_url: "data:image/jpeg;base64,/9j/4AAQ", best_crop_index: 2, readability_score: 0.91, crops: makeCrops("H1234AB") },
            { id: "1", text: "D5678CD", confidence: 0.92, mfsr_data_url: "data:image/jpeg;base64,/9j/4AAQ", best_crop_index: 2, readability_score: 0.88, crops: makeCrops("D5678CD") },
            { id: "2", text: "B9999EF", confidence: 0.89, mfsr_data_url: "data:image/jpeg;base64,/9j/4AAQ", best_crop_index: 2, readability_score: 0.84, crops: makeCrops("B9999EF") },
            { id: "3", text: "L4321GH", confidence: 0.90, mfsr_data_url: "data:image/jpeg;base64,/9j/4AAQ", best_crop_index: 2, readability_score: 0.87, crops: makeCrops("L4321GH") },
          ],
        });
      }
      if (path.includes("/nw-day-2/ocr?")) return response({ job: null, stale: false, suggestions: [] });
      if (path.endsWith("/nw-dark-1/done") && init?.method === "POST") {
        doneBodies.push(JSON.parse(String(init.body)));
        return response({ clip: { ...nwDetail1, clip: { ...nw1, review_state: "complete", verified_plate_count: 2 }, revision: 8 }, saved_to: "dataset-exports/nw-dark-1" });
      }
      if (path.endsWith("/nw-day-2")) return response(nwDetail2);
      return response(nwDetail1);
    }));
    const user = userEvent.setup();
    render(<BoxReview mode="nationwide" onBack={() => undefined} />);

    // Progress bar to 1,000 shows existing 14 verified plates
    expect(await screen.findByText(/14 \/ 1,000 verified plates/)).toBeInTheDocument();

    // Open dark clip -> opens 3-card deck directly with 3 of 4 tracks
    await user.click(await screen.findByRole("button", { name: /nw-semarang_simpang-lima/ }));
    const deck = await screen.findByRole("region", { name: "Nationwide 3-plate review" });
    const cards = within(deck).getAllByRole("listitem");
    expect(cards).toHaveLength(3);

    // Wait for OCR suggestions & verify MFSR + Best Photograph render on first card
    await waitFor(() => expect(within(cards[0]).getByRole("button", { name: /Accept suggestion \(/ })).toBeEnabled());
    expect(within(cards[0]).getByText("MULTI-FRAME RESULT")).toBeInTheDocument();
    expect(within(cards[0]).getByText("BEST PHOTOGRAPH")).toBeInTheDocument();

    // Expand reveals 5 interval frames
    await user.click(within(cards[0]).getByRole("button", { name: "Expand (5 frames)" }));
    expect(within(cards[0]).getAllByRole("img", { name: /Interval frame \d+ for track/ })).toHaveLength(5);

    // Click any plate image -> opens expanded lightbox popup; clicking dialog keeps it open; clicking backdrop closes it
    await user.click(within(cards[0]).getByRole("button", { name: "Zoom multi-frame result for Plate 1" }));
    const dialog = screen.getByRole("dialog", { name: "Plate 1 · Multi-Frame Result" });
    expect(within(dialog).getByRole("img")).toBeInTheDocument();
    // Clicking on the image itself keeps the popup open
    await user.click(within(dialog).getByRole("img"));
    expect(screen.getByRole("dialog", { name: "Plate 1 · Multi-Frame Result" })).toBeInTheDocument();
    // Clicking anywhere on the backdrop beside it closes the popup
    await user.click(dialog);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Clicking an expanded interval frame also opens popup and Escape closes it
    await user.click(within(cards[0]).getByRole("button", { name: "Zoom interval frame 1 for Plate 1" }));
    expect(screen.getByRole("dialog", { name: "Plate 1 · Frame 1/5" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Initially 0 accepted -> Done disabled, Unreadable enabled
    const doneBtn = within(deck).getByRole("button", { name: /^Done/ });
    const unreadBtn = within(deck).getByRole("button", { name: /^Unreadable/ });
    expect(doneBtn).toBeDisabled();
    expect(unreadBtn).toBeEnabled();

    // Accept 2 of 3 cards -> Done enabled (showing 1 left as unreadable), Unreadable disabled
    await user.click(within(cards[0]).getByRole("button", { name: /Accept suggestion/ }));
    await user.click(within(cards[1]).getByRole("button", { name: /Accept suggestion/ }));
    expect(doneBtn).toBeEnabled();
    expect(doneBtn).toHaveTextContent("Save 2 readable · 1 left as unreadable → Next");
    expect(unreadBtn).toBeDisabled();

    // Click Done -> saves 2 accepted tracks, leaves others unchecked, advances & updates 1k progress bar to 16!
    await user.click(doneBtn);
    await waitFor(() => expect(doneBodies).toHaveLength(1));
    const sent = doneBodies[0] as { tracks: { selected: boolean; plate_text: string }[] };
    expect(sent.tracks.filter((t) => t.selected && t.plate_text)).toHaveLength(2);
    expect(sent.tracks.filter((t) => !t.selected)).toHaveLength(2);
    expect(await screen.findByText(/16 \/ 1,000 verified plates/)).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: nw2.name })).toBeInTheDocument();
  });

  it("diversity-weighted random sampler prioritizes scarce dark/night clips over abundant day clips while staying random", () => {
    const dayClips = Array.from({ length: 24 }, (_, i) => ({
      ...clip,
      id: `day-${i}`,
      export_job_id: "nationwide-pilot-v2",
      name: `nw-bandung_cam${i}_h264-1080p-25fps_day_20261231-101500_0-35000.mp4`,
      review_state: "need_label" as const,
    }));
    const darkClips = Array.from({ length: 3 }, (_, i) => ({
      ...clip,
      id: `dark-${i}`,
      export_job_id: "nationwide-pilot-v2",
      name: `nw-semarang_cam${i}_hevc-1080p-25fps_dark_20261231-021500_0-35000.mp4`,
      review_state: "need_label" as const,
    }));
    const reviewedDay = Array.from({ length: 5 }, (_, i) => ({
      ...clip,
      id: `rev-day-${i}`,
      export_job_id: "nationwide-pilot-v2",
      name: `nw-bandung_done${i}_h264-1080p-25fps_day_20261231-111500_0-35000.mp4`,
      review_state: "complete" as const,
    }));
    const pool = [...dayClips, ...darkClips];
    const all = [...pool, ...reviewedDay];

    // Deterministic seeded PRNG across 200 draws
    let seed = 1337;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    let darkPicks = 0;
    let dayPicks = 0;
    for (let i = 0; i < 200; i++) {
      const picked = pickDiverseNextNationwideClip(all, pool, undefined, rng);
      if (picked?.id.startsWith("dark-")) darkPicks++;
      else dayPicks++;
    }
    expect(darkPicks).toBeGreaterThan(dayPicks);
    expect(dayPicks).toBeGreaterThan(0);
  });
});
