CREATE TABLE IF NOT EXISTS v3_ssl_reviews (
    uid TEXT PRIMARY KEY,
    verdict TEXT NOT NULL CHECK (verdict IN ('exact', 'corrected', 'unreadable')),
    verified_plate TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    reviewer_id TEXT NOT NULL,
    reviewer_name TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS v3_trajectory_reviews (
    item_id TEXT PRIMARY KEY,
    protocol TEXT NOT NULL CHECK (protocol IN ('protocol1', 'protocol2')),
    verdict TEXT NOT NULL CHECK (verdict IN ('match', 'no_match', 'not_present', 'unsure')),
    matched_blind_uid TEXT NOT NULL DEFAULT '',
    verified_plate TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    reviewer_id TEXT NOT NULL,
    reviewer_name TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
