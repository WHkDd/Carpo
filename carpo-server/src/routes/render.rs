use std::path::PathBuf;

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use carpo_core::{
    error::AppError,
    image::pack_binary_image,
    jobs::grouped::FileKind,
    pdf::{clamp_preview_dimensions, encode_preview_jpeg, PdfInfoData},
};
use serde::Deserialize;
use uuid::Uuid;

use crate::{app_state::ServerState, error::ServerResult};

#[derive(Debug, Deserialize)]
pub struct RenderQuery {
    pub dpi: Option<u32>,
    pub purpose: Option<String>,
}

pub async fn pdf_info(
    State(state): State<ServerState>,
    Path(file_id): Path<Uuid>,
) -> ServerResult<Json<PdfInfoData>> {
    let record = file_record(&state, file_id)?;
    if record.kind != FileKind::Pdf {
        return Err(AppError::Pdf("file is not a PDF".into()).into());
    }
    let info = state.core.pdf.info(record.path).await?;
    Ok(Json(info))
}

pub async fn render_page(
    State(state): State<ServerState>,
    Path((file_id, page)): Path<(Uuid, u32)>,
    Query(query): Query<RenderQuery>,
) -> ServerResult<Response> {
    let record = file_record(&state, file_id)?;
    if record.kind != FileKind::Pdf {
        return Err(AppError::Pdf("file is not a PDF".into()).into());
    }
    let dpi = query.dpi.unwrap_or(150);
    let _purpose = query.purpose.as_deref().unwrap_or("preview");
    let rendered = state.core.pdf.render_png(record.path, page, dpi).await?;
    Ok(binary_image_response(pack_binary_image(
        rendered.width,
        rendered.height,
        &rendered.bytes,
    )))
}

pub async fn raster(
    State(state): State<ServerState>,
    Path(file_id): Path<Uuid>,
) -> ServerResult<Response> {
    let record = file_record(&state, file_id)?;
    if record.kind != FileKind::Image {
        return Err(AppError::Image("file is not a raster image".into()).into());
    }
    let path: PathBuf = record.path;
    let img = tokio::task::spawn_blocking(move || carpo_core::image::load_from_disk(&path))
        .await
        .map_err(|e| AppError::Internal(format!("blocking join: {e}")))??;
    let width = img.width();
    let height = img.height();
    // Native width/height, clamped bitmap — see `load_raster_image` in the
    // Tauri command of the same shape for why the two must disagree.
    let bytes =
        tokio::task::spawn_blocking(move || encode_preview_jpeg(clamp_preview_dimensions(img)))
            .await
            .map_err(|e| AppError::Internal(format!("blocking join: {e}")))??;
    Ok(binary_image_response(pack_binary_image(
        width, height, &bytes,
    )))
}

fn file_record(state: &ServerState, file_id: Uuid) -> ServerResult<crate::app_state::FileRecord> {
    state
        .file(file_id)
        .ok_or_else(|| AppError::FileNotFound(file_id.to_string()).into())
}

fn binary_image_response(bytes: Vec<u8>) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    (StatusCode::OK, headers, Body::from(bytes)).into_response()
}
