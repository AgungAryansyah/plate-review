ALTER TABLE ocr_jobs ADD COLUMN model TEXT NOT NULL DEFAULT 'cct-s-v2-global-model';
UPDATE ocr_jobs SET status='failed', error='The previous OCR worker was replaced; queue a new job to retry.', ended_at_ms=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE status IN ('queued','running');
DROP INDEX ocr_job_active;
CREATE UNIQUE INDEX ocr_job_active ON ocr_jobs(clip_id,model) WHERE status IN ('queued','running');
CREATE INDEX ocr_jobs_model_recent ON ocr_jobs(clip_id,model,created_at_ms DESC);
CREATE TABLE ocr_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO ocr_settings (key,value) VALUES ('default_model','pp-ocrv6-medium');
