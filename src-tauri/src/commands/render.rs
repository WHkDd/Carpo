use std::{path::PathBuf, sync::Arc};

use carpo_core::{error::AppResult, image::pack_binary_image, pdf::PdfInfoData, state::AppState};
use serde::Deserialize;
use tauri::{ipc::Response, State};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenderPurpose {
    Preview,
    Ocr,
}

#[tauri::command]
pub async fn get_pdf_info(path: String, state: State<'_, Arc<AppState>>) -> AppResult<PdfInfoData> {
    state.pdf.info(PathBuf::from(path)).await
}

/// Returns the preview-grade page bitmap as raw binary:
/// `[width:u32 LE][height:u32 LE][JPEG bytes]`. The frontend wraps the JPEG
/// slice in a Blob and hands the object URL to Konva. JPEG (vs the older
/// PNG payload) shrinks the IPC payload ~6× for the same visual quality on
/// newspaper scans and roughly halves encode CPU time.
#[tauri::command]
pub async fn render_page(
    path: String,
    page: u32,
    dpi: u32,
    purpose: RenderPurpose,
    state: State<'_, Arc<AppState>>,
) -> AppResult<Response> {
    log::info!("rendering PDF page {page} at {dpi} dpi for {purpose:?}");
    let rendered = state.pdf.render_png(PathBuf::from(path), page, dpi).await?;
    Ok(Response::new(pack_binary_image(
        rendered.width,
        rendered.height,
        &rendered.bytes,
    )))
}
