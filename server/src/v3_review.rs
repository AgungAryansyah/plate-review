//! Teacher v3 Nationwide SSL & Stage 5 Trajectory (Protocol 1 & Protocol 2) human verification API.
//!
//! Reads synced JSON manifests + JPEG crops/frames from `v3-review/` (resolved from
//! `PLATE_REVIEW_V3_DIR`, or `{PLATE_REVIEW_BOX_DATA_DIR}/v3-review`, or
//! `{PLATE_REVIEW_BOX_DATA_DIR}/dataset-exports/v3-review`) and persists all human verifications
//! durably in SQLite (`v3_ssl_reviews` and `v3_trajectory_reviews`).
use crate::{
    api::{ApiError, AppState, UserView},
    db::now_ms,
};
use axum::{
    Json,
    body::Body,
    extract::{Extension, Path, Query, State},
    http::{HeaderValue, StatusCode, header},
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::{
    collections::HashMap,
    path::{Component, Path as FsPath, PathBuf},
};

pub fn v3_root(state: &AppState) -> PathBuf {
    if let Some(explicit) = std::env::var_os("PLATE_REVIEW_V3_DIR") {
        let p = PathBuf::from(explicit);
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    let box_base = std::env::var_os("PLATE_REVIEW_BOX_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| state.settings.state_dir.clone());
    let direct = box_base.join("v3-review");
    if direct.is_dir() {
        return direct;
    }
    let under_exports = box_base.join("dataset-exports").join("v3-review");
    if under_exports.is_dir() {
        return under_exports;
    }
    under_exports
}

fn read_json_array(path: &FsPath) -> Vec<Value> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<Value>>(&raw).unwrap_or_default()
}

fn read_json_object(path: &FsPath) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&raw).ok()
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct SslReviewRecord {
    pub uid: String,
    pub verdict: String,
    pub verified_plate: String,
    pub notes: String,
    pub reviewer_id: String,
    pub reviewer_name: String,
    pub updated_at_ms: i64,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct TrajectoryReviewRecord {
    pub item_id: String,
    pub protocol: String,
    pub verdict: String,
    pub matched_blind_uid: String,
    pub verified_plate: String,
    pub notes: String,
    pub reviewer_id: String,
    pub reviewer_name: String,
    pub updated_at_ms: i64,
}

#[derive(Deserialize, Default)]
pub struct SslQuery {
    pub region: Option<String>,
    pub lighting: Option<String>,
    pub status: Option<String>,
    pub q: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct TrajectoryQuery {
    pub protocol: Option<String>,
    pub city: Option<String>,
    pub corridor: Option<String>,
    pub status: Option<String>,
}

#[derive(Deserialize)]
pub struct SaveSslReviewBody {
    pub verdict: String,
    #[serde(default)]
    pub verified_plate: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Deserialize)]
pub struct SaveTrajectoryReviewBody {
    pub protocol: String,
    pub verdict: String,
    #[serde(default)]
    pub matched_blind_uid: String,
    #[serde(default)]
    pub verified_plate: String,
    #[serde(default)]
    pub notes: String,
}

fn normalize_plate(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

async fn load_ssl_reviews(state: &AppState) -> Result<HashMap<String, SslReviewRecord>, ApiError> {
    let rows = sqlx::query(
        "SELECT uid, verdict, verified_plate, notes, reviewer_id, reviewer_name, updated_at_ms FROM v3_ssl_reviews",
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::internal)?;
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        let rec = SslReviewRecord {
            uid: row.get("uid"),
            verdict: row.get("verdict"),
            verified_plate: row.get("verified_plate"),
            notes: row.get("notes"),
            reviewer_id: row.get("reviewer_id"),
            reviewer_name: row.get("reviewer_name"),
            updated_at_ms: row.get("updated_at_ms"),
        };
        map.insert(rec.uid.clone(), rec);
    }
    Ok(map)
}

async fn load_trajectory_reviews(
    state: &AppState,
) -> Result<HashMap<String, TrajectoryReviewRecord>, ApiError> {
    let rows = sqlx::query(
        "SELECT item_id, protocol, verdict, matched_blind_uid, verified_plate, notes, reviewer_id, reviewer_name, updated_at_ms FROM v3_trajectory_reviews",
    )
    .fetch_all(&state.pool)
    .await
    .map_err(ApiError::internal)?;
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        let rec = TrajectoryReviewRecord {
            item_id: row.get("item_id"),
            protocol: row.get("protocol"),
            verdict: row.get("verdict"),
            matched_blind_uid: row.get("matched_blind_uid"),
            verified_plate: row.get("verified_plate"),
            notes: row.get("notes"),
            reviewer_id: row.get("reviewer_id"),
            reviewer_name: row.get("reviewer_name"),
            updated_at_ms: row.get("updated_at_ms"),
        };
        map.insert(rec.item_id.clone(), rec);
    }
    Ok(map)
}

pub async fn summary(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    let root = v3_root(&state);
    let ssl_items = read_json_array(&root.join("ssl_items.json"));
    let p1_items = read_json_array(&root.join("protocol1_items.json"));
    let p2_items = read_json_array(&root.join("protocol2_items.json"));
    let sync_meta = read_json_object(&root.join("sync_meta.json"));

    let ssl_reviews = load_ssl_reviews(&state).await?;
    let traj_reviews = load_trajectory_reviews(&state).await?;

    let mut ssl_exact = 0usize;
    let mut ssl_corrected = 0usize;
    let mut ssl_unreadable = 0usize;
    for r in ssl_reviews.values() {
        match r.verdict.as_str() {
            "exact" => ssl_exact += 1,
            "corrected" => ssl_corrected += 1,
            "unreadable" => ssl_unreadable += 1,
            _ => {}
        }
    }
    let ssl_reviewed = ssl_exact + ssl_corrected + ssl_unreadable;

    let mut p1_match = 0usize;
    let mut p1_no_match = 0usize;
    let mut p1_unsure = 0usize;
    let mut p2_match = 0usize;
    let mut p2_not_present = 0usize;
    let mut p2_unsure = 0usize;
    for r in traj_reviews.values() {
        if r.protocol == "protocol1" {
            match r.verdict.as_str() {
                "match" => p1_match += 1,
                "no_match" => p1_no_match += 1,
                "unsure" => p1_unsure += 1,
                _ => {}
            }
        } else if r.protocol == "protocol2" {
            match r.verdict.as_str() {
                "match" => p2_match += 1,
                "not_present" | "no_match" => p2_not_present += 1,
                "unsure" => p2_unsure += 1,
                _ => {}
            }
        }
    }
    let p1_reviewed = p1_match + p1_no_match + p1_unsure;
    let p2_reviewed = p2_match + p2_not_present + p2_unsure;

    Ok(Json(json!({
        "sync_meta": sync_meta,
        "ssl": {
            "total": ssl_items.len(),
            "reviewed": ssl_reviewed,
            "unreviewed": ssl_items.len().saturating_sub(ssl_reviewed),
            "exact": ssl_exact,
            "corrected": ssl_corrected,
            "unreadable": ssl_unreadable,
            "empirical_exact_precision": if ssl_reviewed > 0 { Some((ssl_exact as f64) / (ssl_reviewed as f64)) } else { None },
            "empirical_readable_rate": if ssl_reviewed > 0 { Some(((ssl_exact + ssl_corrected) as f64) / (ssl_reviewed as f64)) } else { None },
        },
        "protocol1": {
            "total": p1_items.len(),
            "reviewed": p1_reviewed,
            "unreviewed": p1_items.len().saturating_sub(p1_reviewed),
            "match": p1_match,
            "no_match": p1_no_match,
            "unsure": p1_unsure,
            "linker_precision": if p1_match + p1_no_match > 0 { Some((p1_match as f64) / ((p1_match + p1_no_match) as f64)) } else { None },
        },
        "protocol2": {
            "total": p2_items.len(),
            "reviewed": p2_reviewed,
            "unreviewed": p2_items.len().saturating_sub(p2_reviewed),
            "match": p2_match,
            "not_present": p2_not_present,
            "unsure": p2_unsure,
        }
    })))
}

pub async fn list_ssl(
    State(state): State<AppState>,
    Query(query): Query<SslQuery>,
) -> Result<Json<Value>, ApiError> {
    let root = v3_root(&state);
    let raw_items = read_json_array(&root.join("ssl_items.json"));
    let reviews = load_ssl_reviews(&state).await?;

    let region_f = query
        .region
        .as_deref()
        .filter(|v| !v.is_empty() && *v != "all")
        .map(|v| v.to_ascii_lowercase());
    let lighting_f = query
        .lighting
        .as_deref()
        .filter(|v| !v.is_empty() && *v != "all")
        .map(|v| v.to_ascii_lowercase());
    let status_f = query.status.as_deref().unwrap_or("all");
    let q_f = query
        .q
        .as_deref()
        .map(|v| v.trim().to_ascii_uppercase())
        .filter(|v| !v.is_empty());

    let mut regions: HashMap<String, usize> = HashMap::new();
    let mut items = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        let Some(mut obj) = item.as_object().cloned() else {
            continue;
        };
        let uid = obj
            .get("uid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if uid.is_empty() {
            continue;
        }
        let region = obj
            .get("region")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_ascii_lowercase();
        *regions.entry(region.clone()).or_insert(0) += 1;
        let lighting = obj
            .get("lighting")
            .and_then(Value::as_str)
            .unwrap_or("day")
            .to_ascii_lowercase();
        let plate = obj
            .get("plate_text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        let cam = obj
            .get("cam_slug")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        let rev = reviews.get(&uid).cloned();
        let is_reviewed = rev.is_some();

        if let Some(ref rf) = region_f {
            if region != *rf {
                continue;
            }
        }
        if let Some(ref lf) = lighting_f {
            if lighting != *lf {
                continue;
            }
        }
        match status_f {
            "unreviewed" if is_reviewed => continue,
            "reviewed" if !is_reviewed => continue,
            "exact" | "corrected" | "unreadable"
                if rev.as_ref().map(|r| r.verdict.as_str()) != Some(status_f) =>
            {
                continue;
            }
            _ => {}
        }
        if let Some(ref needle) = q_f {
            let vplate = rev
                .as_ref()
                .map(|r| r.verified_plate.to_ascii_uppercase())
                .unwrap_or_default();
            if !plate.contains(needle) && !cam.contains(needle) && !vplate.contains(needle) {
                continue;
            }
        }
        obj.insert(
            "review".to_string(),
            rev.map(|r| serde_json::to_value(r).unwrap_or(Value::Null))
                .unwrap_or(Value::Null),
        );
        items.push(Value::Object(obj));
    }

    Ok(Json(json!({
        "items": items,
        "regions": regions,
    })))
}

pub async fn save_ssl_review(
    State(state): State<AppState>,
    Extension(user): Extension<UserView>,
    Path(uid): Path<String>,
    Json(body): Json<SaveSslReviewBody>,
) -> Result<Json<SslReviewRecord>, ApiError> {
    let uid = uid.trim().to_string();
    if uid.is_empty() || uid.len() > 200 {
        return Err(ApiError::bad("Invalid SSL item uid"));
    }
    let verdict = body.verdict.trim().to_ascii_lowercase();
    if !matches!(verdict.as_str(), "exact" | "corrected" | "unreadable") {
        return Err(ApiError::bad(
            "verdict must be one of: exact, corrected, unreadable",
        ));
    }
    let verified_plate = if verdict == "unreadable" {
        String::new()
    } else {
        let norm = normalize_plate(&body.verified_plate);
        if norm.is_empty() {
            return Err(ApiError::bad(
                "verified_plate is required for exact or corrected verdicts",
            ));
        }
        norm
    };
    let notes = body.notes.trim().chars().take(500).collect::<String>();
    let ts = now_ms();
    sqlx::query(
        "INSERT INTO v3_ssl_reviews(uid, verdict, verified_plate, notes, reviewer_id, reviewer_name, updated_at_ms)
         VALUES(?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           verdict = excluded.verdict,
           verified_plate = excluded.verified_plate,
           notes = excluded.notes,
           reviewer_id = excluded.reviewer_id,
           reviewer_name = excluded.reviewer_name,
           updated_at_ms = excluded.updated_at_ms",
    )
    .bind(&uid)
    .bind(&verdict)
    .bind(&verified_plate)
    .bind(&notes)
    .bind(&user.id)
    .bind(&user.username)
    .bind(ts)
    .execute(&state.pool)
    .await
    .map_err(ApiError::internal)?;

    Ok(Json(SslReviewRecord {
        uid,
        verdict,
        verified_plate,
        notes,
        reviewer_id: user.id,
        reviewer_name: user.username,
        updated_at_ms: ts,
    }))
}

pub async fn list_trajectories(
    State(state): State<AppState>,
    Query(query): Query<TrajectoryQuery>,
) -> Result<Json<Value>, ApiError> {
    let protocol = query.protocol.as_deref().unwrap_or("protocol1");
    let filename = match protocol {
        "protocol1" => "protocol1_items.json",
        "protocol2" => "protocol2_items.json",
        _ => return Err(ApiError::bad("protocol must be protocol1 or protocol2")),
    };
    let root = v3_root(&state);
    let raw_items = read_json_array(&root.join(filename));
    let reviews = load_trajectory_reviews(&state).await?;

    let city_f = query
        .city
        .as_deref()
        .filter(|v| !v.is_empty() && *v != "all")
        .map(|v| v.to_ascii_lowercase());
    let corridor_f = query
        .corridor
        .as_deref()
        .filter(|v| !v.is_empty() && *v != "all")
        .map(|v| v.to_string());
    let status_f = query.status.as_deref().unwrap_or("all");

    let mut cities: HashMap<String, usize> = HashMap::new();
    let mut corridors: HashMap<String, usize> = HashMap::new();
    let mut items = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        let Some(mut obj) = item.as_object().cloned() else {
            continue;
        };
        let item_id = obj
            .get("item_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if item_id.is_empty() {
            continue;
        }
        let city = obj
            .get("city")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_ascii_lowercase();
        let corridor_id = obj
            .get("corridor_id")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        *cities.entry(city.clone()).or_insert(0) += 1;
        *corridors.entry(corridor_id.clone()).or_insert(0) += 1;
        let rev = reviews.get(&item_id).cloned();
        let is_reviewed = rev.is_some();

        if let Some(ref cf) = city_f {
            if city != *cf {
                continue;
            }
        }
        if let Some(ref cof) = corridor_f {
            if corridor_id != *cof {
                continue;
            }
        }
        match status_f {
            "unreviewed" if is_reviewed => continue,
            "reviewed" if !is_reviewed => continue,
            "match" | "no_match" | "not_present" | "unsure"
                if rev.as_ref().map(|r| r.verdict.as_str()) != Some(status_f) =>
            {
                continue;
            }
            _ => {}
        }
        obj.insert(
            "review".to_string(),
            rev.map(|r| serde_json::to_value(r).unwrap_or(Value::Null))
                .unwrap_or(Value::Null),
        );
        items.push(Value::Object(obj));
    }

    Ok(Json(json!({
        "protocol": protocol,
        "items": items,
        "cities": cities,
        "corridors": corridors,
    })))
}

pub async fn save_trajectory_review(
    State(state): State<AppState>,
    Extension(user): Extension<UserView>,
    Path(item_id): Path<String>,
    Json(body): Json<SaveTrajectoryReviewBody>,
) -> Result<Json<TrajectoryReviewRecord>, ApiError> {
    let item_id = item_id.trim().to_string();
    if item_id.is_empty() || item_id.len() > 240 {
        return Err(ApiError::bad("Invalid trajectory item_id"));
    }
    let protocol = body.protocol.trim().to_ascii_lowercase();
    if !matches!(protocol.as_str(), "protocol1" | "protocol2") {
        return Err(ApiError::bad("protocol must be protocol1 or protocol2"));
    }
    let verdict = body.verdict.trim().to_ascii_lowercase();
    if !matches!(
        verdict.as_str(),
        "match" | "no_match" | "not_present" | "unsure"
    ) {
        return Err(ApiError::bad(
            "verdict must be one of: match, no_match, not_present, unsure",
        ));
    }
    let matched_blind_uid = body.matched_blind_uid.trim().to_string();
    if protocol == "protocol2" && verdict == "match" && matched_blind_uid.is_empty() {
        return Err(ApiError::bad(
            "matched_blind_uid is required when matching a Protocol 2 candidate",
        ));
    }
    let verified_plate = normalize_plate(&body.verified_plate);
    let notes = body.notes.trim().chars().take(500).collect::<String>();
    let ts = now_ms();
    sqlx::query(
        "INSERT INTO v3_trajectory_reviews(item_id, protocol, verdict, matched_blind_uid, verified_plate, notes, reviewer_id, reviewer_name, updated_at_ms)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           protocol = excluded.protocol,
           verdict = excluded.verdict,
           matched_blind_uid = excluded.matched_blind_uid,
           verified_plate = excluded.verified_plate,
           notes = excluded.notes,
           reviewer_id = excluded.reviewer_id,
           reviewer_name = excluded.reviewer_name,
           updated_at_ms = excluded.updated_at_ms",
    )
    .bind(&item_id)
    .bind(&protocol)
    .bind(&verdict)
    .bind(&matched_blind_uid)
    .bind(&verified_plate)
    .bind(&notes)
    .bind(&user.id)
    .bind(&user.username)
    .bind(ts)
    .execute(&state.pool)
    .await
    .map_err(ApiError::internal)?;

    Ok(Json(TrajectoryReviewRecord {
        item_id,
        protocol,
        verdict,
        matched_blind_uid,
        verified_plate,
        notes,
        reviewer_id: user.id,
        reviewer_name: user.username,
        updated_at_ms: ts,
    }))
}

fn safe_relative_path(rel: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in FsPath::new(rel).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

pub async fn media(
    State(state): State<AppState>,
    Path(rel_path): Path<String>,
) -> Result<Response, ApiError> {
    let clean = safe_relative_path(&rel_path).ok_or_else(|| ApiError::bad("Invalid media path"))?;
    let root = v3_root(&state);
    let canon_root = tokio::fs::canonicalize(&root)
        .await
        .map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "v3-review media root not found"))?;
    let target = tokio::fs::canonicalize(canon_root.join(&clean))
        .await
        .map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "Media file not found"))?;
    if !target.starts_with(&canon_root) {
        return Err(ApiError::forbidden());
    }
    let bytes = tokio::fs::read(&target)
        .await
        .map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "Media file not readable"))?;
    let mime = match target.extension().and_then(|e| e.to_str()) {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => "image/jpeg",
    };
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    Ok(resp)
}

pub async fn export_jsonl(
    State(state): State<AppState>,
    Path(kind): Path<String>,
) -> Result<Response, ApiError> {
    let root = v3_root(&state);
    let mut lines: Vec<String> = Vec::new();
    match kind.as_str() {
        "ssl" => {
            let items = read_json_array(&root.join("ssl_items.json"));
            let reviews = load_ssl_reviews(&state).await?;
            for item in items {
                let uid = item.get("uid").and_then(Value::as_str).unwrap_or("");
                if let Some(rev) = reviews.get(uid) {
                    let mut m = item.as_object().cloned().unwrap_or_else(Map::new);
                    m.insert("human_review".into(), serde_json::to_value(rev).unwrap());
                    lines.push(serde_json::to_string(&Value::Object(m)).unwrap_or_default());
                }
            }
        }
        "protocol1" | "protocol2" => {
            let fname = if kind == "protocol1" {
                "protocol1_items.json"
            } else {
                "protocol2_items.json"
            };
            let items = read_json_array(&root.join(fname));
            let reviews = load_trajectory_reviews(&state).await?;
            for item in items {
                let id = item.get("item_id").and_then(Value::as_str).unwrap_or("");
                if let Some(rev) = reviews.get(id) {
                    let mut m = item.as_object().cloned().unwrap_or_else(Map::new);
                    m.insert("human_review".into(), serde_json::to_value(rev).unwrap());
                    lines.push(serde_json::to_string(&Value::Object(m)).unwrap_or_default());
                }
            }
        }
        _ => {
            return Err(ApiError::bad(
                "Export kind must be ssl, protocol1, or protocol2",
            ));
        }
    }
    let body = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    let mut resp = Response::new(Body::from(body));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    if let Ok(cd) = HeaderValue::from_str(&format!(
        "attachment; filename=\"plate-review-{kind}-verified.jsonl\""
    )) {
        resp.headers_mut().insert(header::CONTENT_DISPOSITION, cd);
    }
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_path_traversal_components() {
        assert!(safe_relative_path("../secret.jpg").is_none());
        assert!(safe_relative_path("/etc/passwd").is_none());
        assert!(safe_relative_path("ssl/../../etc/passwd").is_none());
        assert!(safe_relative_path("").is_none());
        assert_eq!(
            safe_relative_path("ssl/ocr_crops/pekalongan/crop0.jpg"),
            Some(PathBuf::from("ssl/ocr_crops/pekalongan/crop0.jpg"))
        );
    }

    #[test]
    fn normalizes_plate_strings() {
        assert_eq!(normalize_plate(" e 1814-sr "), "E1814SR");
        assert_eq!(normalize_plate("ab1234xy"), "AB1234XY");
    }

    #[tokio::test]
    async fn migration_and_review_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::connect(&dir.path().join("test.sqlite"))
            .await
            .unwrap();
        let settings = crate::config::Settings {
            source_dir: dir.path().to_path_buf(),
            state_dir: dir.path().to_path_buf(),
            export_dir: dir.path().to_path_buf(),
            web_dir: dir.path().to_path_buf(),
            bind: "127.0.0.1:0".parse().unwrap(),
            app_origin: "http://127.0.0.1:8080".into(),
            secure_cookie: false,
            trust_proxy_headers: false,
        };
        let state = AppState {
            pool,
            settings,
            login_limiter: crate::auth::LoginLimiter::default(),
        };
        let user = UserView {
            id: "u1".into(),
            username: "faris".into(),
            role: "admin".into(),
            keybindings: false,
        };
        let saved = save_ssl_review(
            State(state.clone()),
            Extension(user.clone()),
            Path("ssl_uid_1".into()),
            Json(SaveSslReviewBody {
                verdict: "exact".into(),
                verified_plate: "g 1346 cd".into(),
                notes: "clear".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(saved.0.verified_plate, "G1346CD");
        let map = load_ssl_reviews(&state).await.unwrap();
        assert_eq!(map["ssl_uid_1"].verdict, "exact");

        let p2 = save_trajectory_review(
            State(state.clone()),
            Extension(user),
            Path("p2_item_1".into()),
            Json(SaveTrajectoryReviewBody {
                protocol: "protocol2".into(),
                verdict: "match".into(),
                matched_blind_uid: "blind_v42".into(),
                verified_plate: "E1538SO".into(),
                notes: "".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(p2.0.matched_blind_uid, "blind_v42");
        let tmap = load_trajectory_reviews(&state).await.unwrap();
        assert_eq!(tmap["p2_item_1"].verdict, "match");
    }
}
