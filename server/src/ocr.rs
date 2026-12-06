use crate::{
    api::{ApiError, AppState, UserView},
    boxes,
    db::now_ms,
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::StatusCode,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::Row;
use tokio::{
    process::Command,
    time::{Duration, sleep},
};
use uuid::Uuid;

fn root(state: &AppState) -> std::path::PathBuf {
    std::env::var_os("PLATE_REVIEW_OCR_QUEUE_DIR")
        .map(Into::into)
        .unwrap_or_else(|| state.settings.state_dir.join("ocr-jobs"))
}
fn fingerprint(tracks: &str) -> String {
    format!("{:x}", Sha256::digest(tracks.as_bytes()))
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
) -> Result<Json<Value>, ApiError> {
    Ok(Json(view(&state, &id).await?))
}
async fn view(state: &AppState, id: &str) -> Result<Value, ApiError> {
    let row = sqlx::query("SELECT id,status,source_hash,track_fingerprint,result_json,error FROM ocr_jobs WHERE clip_id=? ORDER BY created_at_ms DESC,rowid DESC LIMIT 1")
        .bind(id).fetch_optional(&state.pool).await.map_err(ApiError::internal)?;
    let Some(row) = row else {
        return Ok(json!({"job":null,"suggestions":[],"stale":false}));
    };
    let job_id: String = row.get("id");
    let status: String = row.get("status");
    let mut progress = tokio::fs::read(root(state).join(&job_id).join("status.json"))
        .await
        .ok()
        .and_then(|v| serde_json::from_slice::<Value>(&v).ok())
        .unwrap_or_else(|| json!({"phase":"queued","progress":0,"completed":0,"total":0,"elapsed_seconds":0,"eta_seconds":null,"error":null}));
    if !progress.is_object() {
        progress = json!({});
    }
    progress["id"] = json!(job_id);
    progress["status"] = json!(status);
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
        json!({"job":progress,"suggestions":if stale { json!([]) } else { result.get("tracks").cloned().unwrap_or(json!([])) },"stale":stale}),
    )
}
pub async fn queue(
    State(state): State<AppState>,
    Extension(_user): Extension<UserView>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    enqueue(&state, &id).await?;
    Ok(Json(view(&state, &id).await?))
}
async fn enqueue(state: &AppState, id: &str) -> Result<(), ApiError> {
    let (hash, tracks, meta, _) = current(state, id).await?;
    let path = boxes::source_path(state, id).await?;
    let actual = tokio::task::spawn_blocking({
        let path = path.clone();
        move || boxes::sha256(&path)
    })
    .await
    .map_err(ApiError::internal)?
    .map_err(ApiError::internal)?;
    if hash != actual {
        return Err(ApiError::conflict("Clip source checksum changed"));
    }
    let track_fingerprint = fingerprint(&tracks);
    let job_id = Uuid::new_v4().to_string();
    let request = json!({"job_id":job_id,"source_path":path,"source_sha256":hash,"track_fingerprint":track_fingerprint,"meta":serde_json::from_str::<Value>(&meta).map_err(ApiError::internal)?,"tracks":serde_json::from_str::<Value>(&tracks).map_err(ApiError::internal)?});
    sqlx::query("INSERT OR IGNORE INTO ocr_jobs(id,clip_id,status,source_hash,track_fingerprint,request_json,created_at_ms) VALUES(?,?,'queued',?,?,?,?)")
        .bind(&job_id).bind(id).bind(&hash).bind(&track_fingerprint).bind(request.to_string()).bind(now_ms()).execute(&state.pool).await.map_err(ApiError::internal)?;
    Ok(())
}

pub async fn worker(state: AppState) {
    if let Err(e) = sqlx::query("UPDATE ocr_jobs SET status='queued' WHERE status='running'")
        .execute(&state.pool)
        .await
    {
        tracing::error!(error=%e,"OCR recovery failed");
    }
    loop {
        if let Err(e) = tick(&state).await {
            tracing::error!(error=%e.message,"OCR queue failed");
        }
        sleep(Duration::from_secs(2)).await;
    }
}
async fn tick(state: &AppState) -> Result<(), ApiError> {
    let next = if std::env::var("PLATE_REVIEW_AUTO_OCR").as_deref() == Ok("true") {
        sqlx::query_scalar::<_, String>("SELECT c.id FROM box_clips c WHERE EXISTS (SELECT 1 FROM box_jobs b WHERE b.clip_id=c.id AND b.status='complete') AND NOT EXISTS (SELECT 1 FROM ocr_backlog b WHERE b.clip_id=c.id) AND NOT EXISTS (SELECT 1 FROM ocr_jobs j WHERE j.clip_id=c.id) ORDER BY c.created_at_ms LIMIT 1")
        .fetch_optional(&state.pool).await.map_err(ApiError::internal)?
    } else { None };
    if let Some(id) = next {
        if let Err(e) = enqueue(state, &id).await {
            tracing::error!(clip_id=%id,error=%e.message,"OCR admission failed");
            sqlx::query("INSERT OR IGNORE INTO ocr_backlog(clip_id) VALUES(?)")
                .bind(id)
                .execute(&state.pool)
                .await
                .map_err(ApiError::internal)?;
        }
    }
    let row = sqlx::query("SELECT id,clip_id,source_hash,track_fingerprint,request_json FROM ocr_jobs WHERE status='queued' ORDER BY created_at_ms,rowid LIMIT 1").fetch_optional(&state.pool).await.map_err(ApiError::internal)?;
    let Some(row) = row else {
        return Ok(());
    };
    let id: String = row.get("id");
    let clip_id: String = row.get("clip_id");
    let dir = root(state).join(&id);
    let run = async {
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| e.to_string())?;
        tokio::fs::write(
            dir.join("request.json"),
            row.get::<String, _>("request_json"),
        )
        .await
        .map_err(|e| e.to_string())?;
        sqlx::query("UPDATE ocr_jobs SET status='running' WHERE id=? AND status='queued'")
            .bind(&id)
            .execute(&state.pool)
            .await
            .map_err(|e| e.to_string())?;
        let python = std::env::var("PLATE_REVIEW_OCR_PYTHON")
            .unwrap_or_else(|_| "/opt/ocr/bin/python".into());
        let script = std::env::var("PLATE_REVIEW_OCR_WORKER")
            .unwrap_or_else(|_| "/app/ops/ocr/worker.py".into());
        let status = Command::new(python)
            .arg(script)
            .arg(&dir)
            .status()
            .await
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(format!("OCR worker exited: {status}"));
        }
        let raw = tokio::fs::read(dir.join("result.json"))
            .await
            .map_err(|e| e.to_string())?;
        let result: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
        let hash: String = row.get("source_hash");
        let fp: String = row.get("track_fingerprint");
        if result.get("source_sha256").and_then(Value::as_str) != Some(&hash)
            || result.get("track_fingerprint").and_then(Value::as_str) != Some(&fp)
            || !result.get("tracks").is_some_and(Value::is_array)
        {
            return Err("Invalid OCR result identity or tracks".into());
        }
        let (current_hash, tracks, _, _) = current(state, &clip_id).await.map_err(|e| e.message)?;
        if current_hash != hash || fingerprint(&tracks) != fp {
            return Err("Clip or tracks changed while OCR was running".into());
        }
        Ok::<String, String>(String::from_utf8(raw).map_err(|e| e.to_string())?)
    }
    .await;
    match run {
        Ok(result) => {
            sqlx::query(
                "UPDATE ocr_jobs SET status='complete',result_json=?,ended_at_ms=? WHERE id=?",
            )
            .bind(result)
            .bind(now_ms())
            .bind(&id)
            .execute(&state.pool)
            .await
            .map_err(ApiError::internal)?;
        }
        Err(error) => {
            sqlx::query("UPDATE ocr_jobs SET status='failed',error=?,ended_at_ms=? WHERE id=?")
                .bind(error)
                .bind(now_ms())
                .bind(&id)
                .execute(&state.pool)
                .await
                .map_err(ApiError::internal)?;
        }
    }
    Ok(())
}
