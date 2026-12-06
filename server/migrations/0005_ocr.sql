ALTER TABLE box_clips ADD COLUMN closed_without_export INTEGER NOT NULL DEFAULT 0;
CREATE TABLE ocr_backlog (clip_id TEXT PRIMARY KEY REFERENCES box_clips(id));
INSERT INTO ocr_backlog SELECT DISTINCT clip_id FROM box_jobs WHERE status='complete';
CREATE TABLE ocr_jobs (
    id TEXT PRIMARY KEY,
    clip_id TEXT NOT NULL REFERENCES box_clips(id),
    status TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    track_fingerprint TEXT NOT NULL,
    request_json TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    created_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER
);
CREATE UNIQUE INDEX ocr_job_active ON ocr_jobs(clip_id) WHERE status IN ('queued','running');
CREATE INDEX ocr_jobs_recent ON ocr_jobs(clip_id,created_at_ms DESC);
