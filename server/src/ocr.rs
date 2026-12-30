use crate::{
    api::{ApiError, AppState, UserView},
    boxes,
    db::now_ms,
};
use axum::{
    Json,
    extract::{Extension, Path, Query, State},
    http::StatusCode,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::Row;
use tokio::time::{Duration, sleep};
use uuid::Uuid;

const MODELS: [&str; 2] = ["pp-ocrv6-medium", "pp-ocrv6-small"];
const LEGACY: &str = "cct-s-v2-global-model";
fn root(state: &AppState) -> std::path::PathBuf {
    std::env::var_os("PLATE_REVIEW_OCR_QUEUE_DIR")
        .map(Into::into)
        .unwrap_or_else(|| state.settings.state_dir.join("ocr-jobs"))
}
fn fingerprint(tracks: &str) -> String {
    format!("{:x}", Sha256::digest(tracks.as_bytes()))
}
async fn default_model(state: &AppState) -> Result<String, ApiError> {
    sqlx::query_scalar("SELECT value FROM ocr_settings WHERE key='default_model'")
        .fetch_one(&state.pool)
        .await
        .map_err(ApiError::internal)
}
#[derive(Deserialize)]
pub struct ModelSettings {
    default_model: String,
}
#[derive(Default, Deserialize)]
pub struct ModelQuery {
    model: Option<String>,
}
#[derive(Default, Deserialize)]
pub struct QueueBody {
    model: Option<String>,
}
fn valid_model(model: &str) -> Result<(), ApiError> {
    if MODELS.contains(&model) {
        Ok(())
    } else {
        Err(ApiError::bad("Unknown OCR model"))
    }
}
pub async fn models(
    State(state): State<AppState>,
    Extension(_user): Extension<UserView>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        json!({"models":[{"id":MODELS[0],"label":"PP-OCRv6 Medium"},{"id":MODELS[1],"label":"PP-OCRv6 Small"}],"default_model":default_model(&state).await?}),
    ))
}
pub async fn set_model(
    State(state): State<AppState>,
    Extension(user): Extension<UserView>,
    Json(body): Json<ModelSettings>,
) -> Result<Json<Value>, ApiError> {
    crate::auth::require_admin(&user)?;
    valid_model(&body.default_model)?;
    sqlx::query("UPDATE ocr_settings SET value=? WHERE key='default_model'")
        .bind(&body.default_model)
        .execute(&state.pool)
        .await
        .map_err(ApiError::internal)?;
    models(State(state), Extension(user)).await
}
async fn current(state: &AppState, id: &str) -> Result<(String, String, String, String), ApiError> {
    let row = sqlx::query("SELECT source_hash,tracks_json,meta_json,relative_path FROM box_clips WHERE id=? AND EXISTS (SELECT 1 FROM box_jobs WHERE clip_id=box_clips.id AND status='complete')")
        .bind(id).fetch_optional(&state.pool).await.map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Segmented clip not found"))?;
    let hash: Option<String> = row.get("source_hash");
    let meta: Option<String> = row.get("meta_json");
    Ok((
        hash.ok_or_else(|| ApiError::conflict("Source checksum missing"))?,
        row.get("tracks_json"),
        meta.ok_or_else(|| ApiError::conflict("Clip metadata missing"))?,
        row.get("relative_path"),
    ))
}
pub async fn get(
    State(state): State<AppState>,
    Extension(_user): Extension<UserView>,
    Path(id): Path<String>,
    Query(query): Query<ModelQuery>,
) -> Result<Json<Value>, ApiError> {
    let model = match query.model {
        Some(m) => m,
        None => default_model(&state).await?,
    };
    if model != LEGACY {
        valid_model(&model)?;
    }
    Ok(Json(view(&state, &id, &model).await?))
}
pub async fn statuses(
    State(state): State<AppState>,
    Extension(_user): Extension<UserView>,
    Query(query): Query<ModelQuery>,
) -> Result<Json<Value>, ApiError> {
    let model = match query.model {
        Some(m) => m,
        None => default_model(&state).await?,
    };
    if model != LEGACY {
        valid_model(&model)?;
    }
    Ok(Json(status_map(&state.pool, &root(&state), &model).await?))
}

async fn status_map(
    pool: &sqlx::SqlitePool,
    queue_root: &std::path::Path,
    model: &str,
) -> Result<Value, ApiError> {
    let rows = sqlx::query("SELECT c.id AS clip_id,c.source_hash AS current_hash,c.tracks_json,c.meta_json, EXISTS(SELECT 1 FROM box_jobs b WHERE b.clip_id=c.id AND b.status='complete') AS segmented,j.id AS job_id,j.status,j.source_hash,j.track_fingerprint,j.error FROM box_clips c LEFT JOIN ocr_jobs j ON j.rowid=(SELECT rowid FROM ocr_jobs WHERE clip_id=c.id AND model=? ORDER BY created_at_ms DESC,rowid DESC LIMIT 1)")
        .bind(model).fetch_all(pool).await.map_err(ApiError::internal)?;
    let mut result = serde_json::Map::new();
    for row in rows {
        let clip_id: String = row.get("clip_id");
        let Some(job_id) = row.get::<Option<String>, _>("job_id") else {
            result.insert(
                clip_id,
                json!({"model":model,"job":null,"suggestions":[],"stale":false}),
            );
            continue;
        };
        let status: String = row.get("status");
        let mut progress = tokio::fs::read(queue_root.join(&job_id).join("status.json")).await.ok().and_then(|v| serde_json::from_slice::<Value>(&v).ok()).filter(Value::is_object).unwrap_or_else(|| json!({"phase":"queued","progress":0,"completed":0,"total":0,"elapsed_seconds":0,"eta_seconds":null,"error":null}));
        progress["id"] = json!(job_id);
        progress["status"] = json!(status);
        progress["model"] = json!(model);
        let error: Option<String> = row.get("error");
        if error.is_some() {
            progress["error"] = json!(error);
        }
        let current_hash: Option<String> = row.get("current_hash");
        let tracks: String = row.get("tracks_json");
        let stale = row.get::<i64, _>("segmented") == 0
            || row.get::<Option<String>, _>("meta_json").is_none()
            || current_hash.as_deref() != Some(row.get::<String, _>("source_hash").as_str())
            || fingerprint(&tracks) != row.get::<String, _>("track_fingerprint");
        result.insert(
            clip_id,
            json!({"model":model,"job":progress,"suggestions":[],"stale":stale}),
        );
    }
    Ok(Value::Object(result))
}
async fn view(state: &AppState, id: &str, model: &str) -> Result<Value, ApiError> {
    let row = sqlx::query("SELECT id,status,source_hash,track_fingerprint,result_json,error FROM ocr_jobs WHERE clip_id=? AND model=? ORDER BY created_at_ms DESC,rowid DESC LIMIT 1")
        .bind(id).bind(model).fetch_optional(&state.pool).await.map_err(ApiError::internal)?;
    let Some(row) = row else {
        return Ok(json!({"model":model,"job":null,"suggestions":[],"stale":false}));
    };
    let job_id: String = row.get("id");
    let status: String = row.get("status");
    let mut progress = tokio::fs::read(root(state).join(&job_id).join("status.json")).await.ok().and_then(|v| serde_json::from_slice::<Value>(&v).ok()).filter(Value::is_object).unwrap_or_else(|| json!({"phase":"queued","progress":0,"completed":0,"total":0,"elapsed_seconds":0,"eta_seconds":null,"error":null}));
    progress["id"] = json!(job_id);
    progress["status"] = json!(status);
    progress["model"] = json!(model);
    let error: Option<String> = row.get("error");
    if error.is_some() {
        progress["error"] = json!(error);
    }
    let result: Option<String> = row.get("result_json");
    let result: Value = result
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    let stale = match current(state, id).await {
        Ok((hash, tracks, _, _)) => {
            hash != row.get::<String, _>("source_hash")
                || fingerprint(&tracks) != row.get::<String, _>("track_fingerprint")
        }
        Err(_) => true,
    };
    Ok(
        json!({"model":model,"job":progress,"suggestions":if stale { json!([]) } else { result.get("tracks").cloned().unwrap_or(json!([])) },"stale":stale}),
    )
}
pub async fn queue(
    State(state): State<AppState>,
    Extension(_user): Extension<UserView>,
    Path(id): Path<String>,
    Json(body): Json<QueueBody>,
) -> Result<Json<Value>, ApiError> {
    let model = match body.model {
        Some(m) => m,
        None => default_model(&state).await?,
    };
    valid_model(&model)?;
    enqueue(&state, &id, &model).await?;
    Ok(Json(view(&state, &id, &model).await?))
}
async fn enqueue(state: &AppState, id: &str, model: &str) -> Result<(), ApiError> {
    let (hash, tracks, meta, relative) = current(state, id).await?;
    let path = boxes::source_path(state, id).await?;
    let actual = tokio::task::spawn_blocking(move || boxes::sha256(&path))
        .await
        .map_err(ApiError::internal)?
        .map_err(ApiError::internal)?;
    if hash != actual {
        return Err(ApiError::conflict("Clip source checksum changed"));
    }
    let track_fingerprint = fingerprint(&tracks);
    let job_id = Uuid::new_v4().to_string();
    let request = json!({"job_id":job_id,"clip_id":id,"source_relative":relative,"source_sha256":hash,"track_fingerprint":track_fingerprint,"model":model,"meta":serde_json::from_str::<Value>(&meta).map_err(ApiError::internal)?,"tracks":serde_json::from_str::<Value>(&tracks).map_err(ApiError::internal)?});
    sqlx::query("INSERT OR IGNORE INTO ocr_jobs(id,clip_id,status,source_hash,track_fingerprint,request_json,created_at_ms,model) VALUES(?,?,'queued',?,?,?,?,?)")
        .bind(&job_id).bind(id).bind(&hash).bind(&track_fingerprint).bind(request.to_string()).bind(now_ms()).bind(model).execute(&state.pool).await.map_err(ApiError::internal)?;
    Ok(())
}
async fn atomic_write(path: &std::path::Path, contents: &[u8]) -> Result<(), ApiError> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    tokio::fs::write(&tmp, contents)
        .await
        .map_err(ApiError::internal)?;
    tokio::fs::rename(tmp, path)
        .await
        .map_err(ApiError::internal)
}
pub async fn worker(state: AppState) {
    loop {
        if let Err(e) = tick(&state).await {
            tracing::error!(error=%e.message,"OCR queue failed");
        }
        sleep(Duration::from_secs(2)).await;
    }
}
async fn tick(state: &AppState) -> Result<(), ApiError> {
    if std::env::var("PLATE_REVIEW_AUTO_OCR").as_deref() == Ok("true") {
        let model = default_model(state).await?;
        let next = sqlx::query_scalar::<_, String>("SELECT c.id FROM box_clips c WHERE EXISTS (SELECT 1 FROM box_jobs b WHERE b.clip_id=c.id AND b.status='complete') AND NOT EXISTS (SELECT 1 FROM ocr_backlog b WHERE b.clip_id=c.id) AND NOT EXISTS (SELECT 1 FROM ocr_jobs j WHERE j.clip_id=c.id) ORDER BY c.created_at_ms LIMIT 1").fetch_optional(&state.pool).await.map_err(ApiError::internal)?;
        if let Some(id) = next {
            if let Err(e) = enqueue(state, &id, &model).await {
                tracing::error!(clip_id=%id,error=%e.message,"OCR admission failed");
                sqlx::query("INSERT OR IGNORE INTO ocr_backlog(clip_id) VALUES(?)")
                    .bind(id)
                    .execute(&state.pool)
                    .await
                    .map_err(ApiError::internal)?;
            }
        }
    }
    let jobs = sqlx::query("SELECT id,clip_id,source_hash,track_fingerprint,request_json,model FROM ocr_jobs WHERE status IN ('queued','running') ORDER BY created_at_ms,rowid").fetch_all(&state.pool).await.map_err(ApiError::internal)?;
    for row in jobs {
        let id: String = row.get("id");
        let clip_id: String = row.get("clip_id");
        let dir = root(state).join(&id);
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(ApiError::internal)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(err) =
                tokio::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o2775)).await
            {
                if err.kind() != std::io::ErrorKind::PermissionDenied {
                    return Err(ApiError::internal(err));
                }
            }
        }
        if !dir.join("request.json").exists() {
            atomic_write(
                &dir.join("request.json"),
                row.get::<String, _>("request_json").as_bytes(),
            )
            .await?;
        }
        if !dir.join("READY").exists()
            && !dir.join("RUNNING").exists()
            && !dir.join("status.json").exists()
        {
            atomic_write(&dir.join("READY"), b"").await?;
        }
        let Ok(raw) = tokio::fs::read(dir.join("status.json")).await else {
            continue;
        };
        let Ok(status) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        let Some(status_name) = status.get("status").and_then(Value::as_str) else {
            continue;
        };
        if status_name == "running" {
            sqlx::query("UPDATE ocr_jobs SET status='running' WHERE id=? AND status='queued'")
                .bind(&id)
                .execute(&state.pool)
                .await
                .map_err(ApiError::internal)?;
            continue;
        }
        if !["complete", "failed"].contains(&status_name) {
            continue;
        }
        let outcome = async {
            if status_name == "failed" {
                return Err(status
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("OCR worker failed")
                    .to_string());
            }
            let raw = tokio::fs::read(dir.join("result.json"))
                .await
                .map_err(|e| e.to_string())?;
            let result: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
            let hash: String = row.get("source_hash");
            let fp: String = row.get("track_fingerprint");
            let model: String = row.get("model");
            if result.get("source_sha256").and_then(Value::as_str) != Some(&hash)
                || result.get("track_fingerprint").and_then(Value::as_str) != Some(&fp)
                || result.get("model").and_then(Value::as_str) != Some(&model)
                || !result.get("tracks").is_some_and(Value::is_array)
            {
                return Err("Invalid OCR result identity, model or tracks".into());
            }
            let (current_hash, tracks, _, _) =
                current(state, &clip_id).await.map_err(|e| e.message)?;
            if current_hash != hash || fingerprint(&tracks) != fp {
                return Err("Clip or tracks changed while OCR was running".into());
            }
            String::from_utf8(raw).map_err(|e| e.to_string())
        }
        .await;
        match outcome {
            Ok(result) => {
                sqlx::query("UPDATE ocr_jobs SET status='complete',result_json=?,ended_at_ms=? WHERE id=? AND status IN ('queued','running')").bind(result).bind(now_ms()).bind(&id).execute(&state.pool).await.map_err(ApiError::internal)?;
            }
            Err(error) => {
                sqlx::query("UPDATE ocr_jobs SET status='failed',error=?,ended_at_ms=? WHERE id=? AND status IN ('queued','running')").bind(error).bind(now_ms()).bind(&id).execute(&state.pool).await.map_err(ApiError::internal)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bulk_status_selects_latest_per_model_and_detects_stale_tracks() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::connect(&dir.path().join("test.sqlite"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO users(id,username,password_hash,role,created_at_ms) VALUES('u','user','hash','reviewer',1)").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO box_clips(id,source_video_id,export_job_id,name,relative_path,bytes,duration_ms,created_at_ms,source_hash,meta_json,tracks_json) VALUES('clip','source','export','clip.mp4','clip.mp4',1,1,1,'hash','{}','[]'),('empty','source','export','empty.mp4','empty.mp4',1,1,1,NULL,NULL,'[]')").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO box_jobs(id,clip_id,requested_by,status,source_hash,created_at_ms) VALUES('seg','clip','u','complete','hash',1)").execute(&pool).await.unwrap();
        let insert = "INSERT INTO ocr_jobs(id,clip_id,status,source_hash,track_fingerprint,request_json,created_at_ms,model) VALUES(?,'clip','complete','hash',?,'{}',?,?)";
        for (id, fp, time, model) in [
            ("old", fingerprint("[]"), 1, MODELS[0]),
            ("new", "wrong".into(), 2, MODELS[0]),
            ("other", fingerprint("[]"), 3, MODELS[1]),
        ] {
            sqlx::query(insert)
                .bind(id)
                .bind(fp)
                .bind(time)
                .bind(model)
                .execute(&pool)
                .await
                .unwrap();
        }
        let medium = status_map(&pool, dir.path(), MODELS[0]).await.unwrap();
        assert_eq!(medium["clip"]["job"]["id"], "new");
        assert_eq!(medium["clip"]["stale"], true);
        assert!(medium["empty"]["job"].is_null());
        let small = status_map(&pool, dir.path(), MODELS[1]).await.unwrap();
        assert_eq!(small["clip"]["job"]["id"], "other");
        assert_eq!(small["clip"]["stale"], false);
        assert_eq!(small["clip"]["suggestions"], json!([]));
    }

    #[tokio::test]
    async fn queue_allows_one_active_job_per_clip_and_model() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::connect(&dir.path().join("test.sqlite"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO box_clips(id,source_video_id,export_job_id,name,relative_path,bytes,duration_ms,created_at_ms) VALUES('clip','source','export','clip.mp4','clip.mp4',1,1,1)")
            .execute(&pool).await.unwrap();
        let insert = "INSERT INTO ocr_jobs(id,clip_id,status,source_hash,track_fingerprint,request_json,created_at_ms,model) VALUES(?,'clip','queued','hash','fingerprint','{}',1,?)";
        sqlx::query(insert)
            .bind("one")
            .bind(MODELS[0])
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(insert)
            .bind("two")
            .bind(MODELS[1])
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            sqlx::query(insert)
                .bind("three")
                .bind(MODELS[0])
                .execute(&pool)
                .await
                .is_err()
        );
        sqlx::query("UPDATE ocr_jobs SET status='complete' WHERE id='one'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(insert)
            .bind("three")
            .bind(MODELS[0])
            .execute(&pool)
            .await
            .unwrap();
    }
}
