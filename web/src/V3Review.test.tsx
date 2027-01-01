import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import V3Review from "./V3Review";

function response(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

const mockSummary = {
  sync_meta: { synced_at: "2027-01-01T23:45:00+0700" },
  ssl: { total: 1, reviewed: 0, unreviewed: 1, exact: 0, corrected: 0, unreadable: 0, empirical_exact_precision: null, empirical_readable_rate: null },
  protocol1: { total: 1, reviewed: 0, unreviewed: 1, match: 0, no_match: 0, unsure: 0, linker_precision: null },
  protocol2: { total: 1, reviewed: 0, unreviewed: 1, match: 0, not_present: 0, unsure: 0 },
};

describe("V3Review tabs (Nationwide v3 SSL, Protocol 1, Protocol 2)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("verifies a Teacher v3 SSL track as exact match", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/v3/summary") return response(200, mockSummary);
      if (path.startsWith("/api/v3/ssl?")) {
        return response(200, {
          regions: { pekalongan: 1 },
          items: [{
            uid: "ssl_1", captured_at: "2027-01-01T07:10:25+0700", region: "pekalongan",
            cam_slug: "pkl-setono", lighting: "day", plate_text: "G1346CD", prefix: "G",
            ocr_v3_conf: 0.994, fold3_unanimous: true, dual_v2_exact: true,
            meta_gate_v3_prob: 0.976, peak_h: 61,
            ocr_crops: ["ssl/ocr_crops/pekalongan/c0.jpg"],
            det_frame: "ssl/det_frames/pekalongan/f0.jpg",
            review: null,
          }],
        });
      }
      if (path === "/api/v3/ssl/ssl_1/review" && init?.method === "PUT") {
        return response(200, { uid: "ssl_1", verdict: "exact", verified_plate: "G1346CD", notes: "", reviewer_name: "faris", updated_at_ms: 1 });
      }
      return response(404, { error: "Not found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<V3Review mode="v3_ssl" />);

    const exactBtn = await screen.findByRole("button", { name: /Exact Match \(G1346CD\)/ });
    await user.click(exactBtn);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v3/ssl/ssl_1/review",
        expect.objectContaining({ method: "PUT" }),
      ),
    );
  });

  it("verifies a Protocol 1 cross-camera trajectory and Protocol 2 blind candidate match", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/v3/summary") return response(200, mockSummary);
      if (path.startsWith("/api/v3/trajectories?protocol=protocol1")) {
        return response(200, {
          protocol: "protocol1",
          corridors: { p1_indramayu_corridor_1: 1 },
          items: [{
            item_id: "p1_1", corridor_id: "p1_indramayu_corridor_1", city: "indramayu",
            plate_text: "E1814SR", n_cameras_matched: 2,
            sightings: [
              { uid: "s1", cam_slug: "idm-waiki", vehicle_class: "car", t_enter: 100, t_exit: 105, t_mid: 102, plate_text: "E1814SR", ocr_conf: 0.98, meta_gate_v3_prob: 0.98, veh_crops: ["traj/v1.jpg"], plate_crops: ["traj/p1.jpg"] },
              { uid: "s2", cam_slug: "idm-perahu", vehicle_class: "car", t_enter: 185, t_exit: 190, t_mid: 188, plate_text: "E1814SR", ocr_conf: 0.97, meta_gate_v3_prob: 0.96, veh_crops: ["traj/v2.jpg"], plate_crops: ["traj/p2.jpg"] },
            ],
            hops: [{ from_cam: "idm-waiki", to_cam: "idm-perahu", observed_dt_s: 85.8, osm_distance_m: 898, osm_feasible: true }],
            review: null,
          }],
        });
      }
      if (path.startsWith("/api/v3/trajectories?protocol=protocol2")) {
        return response(200, {
          protocol: "protocol2",
          corridors: { p2_indramayu_sandwich_1: 1 },
          items: [{
            item_id: "p2_1", bundle_kind: "anchor_to_blind", corridor_id: "p2_indramayu_sandwich_1",
            city: "indramayu", plate_text: "E1538SO",
            anchor_a: { uid: "a1", cam_slug: "idm-waiki", vehicle_class: "car", t_enter: 100, t_exit: 105, t_mid: 102, plate_text: "E1538SO", ocr_conf: 0.99, meta_gate_v3_prob: 0.97, veh_crops: ["traj/a1.jpg"], plate_crops: ["traj/ap1.jpg"] },
            blind_b_cam: "idm-adipura-karangturi",
            blind_b_res: [704, 576],
            osm_distance_m: 385,
            candidates: [{
              uid: "b1", cam_slug: "idm-adipura-karangturi", vehicle_class: "car", t_enter: 140, t_exit: 145, t_mid: 142,
              plate_text: "", ocr_conf: 0, meta_gate_v3_prob: 0.1, veh_crops: ["traj/b1.jpg"], plate_crops: [],
              rank: 1, dt_from_anchor_a_s: 40.0, implied_kmh: 34.6, stage5_score: 0.84, ctc_norm_score: 0.78, appearance_sim: 0.81,
            }],
            review: null,
          }],
        });
      }
      if (path.includes("/review") && init?.method === "PUT") {
        return response(200, { item_id: "ok", protocol: "protocol1", verdict: "match", matched_blind_uid: "b1", verified_plate: "E1538SO", notes: "", reviewer_name: "faris", updated_at_ms: 1 });
      }
      return response(404, { error: "Not found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    const { rerender } = render(<V3Review mode="protocol1" />);
    const p1Btn = await screen.findByRole("button", { name: /Verified Same Vehicle/ });
    await user.click(p1Btn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v3/trajectories/p1_1/review", expect.objectContaining({ method: "PUT" })));

    rerender(<V3Review mode="protocol2" />);
    const p2Btn = await screen.findByRole("button", { name: /Match Candidate #1/ });
    await user.click(p2Btn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v3/trajectories/p2_1/review", expect.objectContaining({ method: "PUT" })));
  });
});
