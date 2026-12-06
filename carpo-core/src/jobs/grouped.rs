//! Grouped OCR job runner.
//!
//! Drives the user-marked articles → ordered block refs → cropped page bitmap
//! → `ocr::recognize_with_retry` pipeline. Runs blocks concurrently (bounded
//! by `OCR_CONCURRENCY`) and emits fine-grained progress events: one at job
//! start, one when each block starts, and one when each block finishes.
//! Page bitmaps are loaded lazily through [`PageLoader`]; work items are
//! sorted by source page so consecutive workers tend to hit the LRU.
//! The shared `CancellationToken` threads through every level — the OCR
//! retry-backoff, the Paddle poll loop, and the per-block tokio::select! —
//! so a user cancel reaches the network call within milliseconds rather than
//! waiting for the next polling cycle.

use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use futures::stream::{self, StreamExt};
use image::{DynamicImage, GenericImageView};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::{page_loader::PageLoader, JobEventKind, ProgressStage};
use crate::config::{self, NonSecretSettings, Provider};
use crate::error::{AppError, AppResult};
use crate::ocr::{self, OcrRequest};
use crate::secrets::SecretKey;
use crate::state::AppState;

// Per-provider in-flight OCR call ceiling now lives in `ocr::concurrency_for`
// so each runner reads the same source of truth.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    Image,
    Pdf,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    /// Degrees clockwise about the rect's centre (the canvas convention).
    /// Older clients omit it.
    #[serde(default)]
    pub rotation: f32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BlockRef {
    pub page: u32,
    pub block_id: String,
    pub rect: Rect,
    pub order: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ArticleOcrPlan {
    pub id: String,
    pub title: String,
    pub num: u32,
    pub blocks: Vec<BlockRef>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GroupedOcrRequest {
    pub file_id: String,
    pub path: String,
    pub kind: FileKind,
    /// DPI the frontend was rendering at when the user drew these blocks.
    /// Ignored for `FileKind::Image` (image files have a single native
    /// resolution; block rects are already in native pixel coords).
    pub preview_dpi: u32,
    /// Legacy / informational only. The backend now derives the OCR-grade
    /// render DPI from `settings.ocr_profile`; this field is preserved on
    /// the wire so old frontends keep deserializing cleanly, but its value
    /// is ignored.
    #[serde(default)]
    pub ocr_dpi: u32,
    pub articles: Vec<ArticleOcrPlan>,
    #[serde(default)]
    pub newspaper_name: String,
    #[serde(default)]
    pub newspaper_date: String,
}

#[derive(Debug, Clone, Serialize)]
struct ProgressEvent {
    job_id: String,
    done: u32,
    total: u32,
    label: String,
    stage: ProgressStage,
    current_block: u32,
    article_total: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArticleResultPayload {
    pub article_id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArticleErrorPayload {
    pub article_id: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
struct DoneEvent {
    job_id: String,
    results: Vec<ArticleResultPayload>,
    errors: Vec<ArticleErrorPayload>,
    cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
struct ErrorEvent {
    job_id: String,
    error: String,
}

/// Spawns the worker task. The caller has already registered the job in the
/// `JobRegistry` and holds the matching id + token. When the task exits it
/// removes itself from the registry so cancel commands stop seeing a phantom.
pub fn spawn_with_settings(
    state: Arc<AppState>,
    req: GroupedOcrRequest,
    job_id: Uuid,
    token: CancellationToken,
    settings: config::NonSecretSettings,
) {
    // Progress labels and failure messages emitted below are shown verbatim
    // in the UI, so pin the language to the settings this job runs with —
    // a caller-supplied override never went through `config::load`.
    crate::i18n::set_language(settings.language.unwrap_or_default());
    tokio::spawn(async move {
        let outcome = run(Arc::clone(&state), req, job_id, token, settings).await;
        state.jobs.remove(job_id);
        if let Err(e) = outcome {
            log::error!("grouped ocr job {job_id} crashed: {e}");
            state.events.emit(
                JobEventKind::Error,
                ErrorEvent {
                    job_id: job_id.to_string(),
                    error: e.to_string(),
                },
            );
        }
    });
}

async fn run(
    state: Arc<AppState>,
    req: GroupedOcrRequest,
    job_id: Uuid,
    token: CancellationToken,
    settings: config::NonSecretSettings,
) -> AppResult<()> {
    let secret_key = secret_key_for_provider(settings.provider);
    let secret = state.secrets.get(secret_key).await?;
    // Backend owns the OCR-DPI decision now: the request still carries
    // `ocr_dpi` for backwards compat (see DTO doc) but the source of truth
    // is `settings.ocr_profile`. This keeps profile and DPI in lockstep
    // even if the frontend forgets to recompute.
    let ocr_dpi = settings.ocr_profile.ocr_dpi();
    let scale = page_scale(&req, ocr_dpi);

    // Lazy bitmap loader: pages are rendered on demand and cached in a small
    // LRU sized to the worker-pool width plus one slack slot, so a full
    // complement of in-flight workers spread across different pages can't
    // thrash the cache. This caps the resident decoded-page footprint at
    // `(concurrency + 1) × page_size` regardless of how many pages the
    // articles span.
    let concurrency = ocr::concurrency_for(settings.provider);
    let loader = Arc::new(PageLoader::new(
        Arc::clone(&state),
        req.kind,
        PathBuf::from(&req.path),
        ocr_dpi,
        concurrency + 1,
        // No long-edge clamp here on purpose: `crop_block` scales the
        // user-drawn rects by `ocr_dpi / preview_dpi`, so the rendered page
        // must match that ratio exactly or every crop lands off-target — and
        // the crops are small enough that the resolution is genuinely used.
        None,
    ));
    let client = state.http.clone();

    let mut items: Vec<WorkItem> = Vec::new();
    for article in &req.articles {
        let mut blocks = article.blocks.clone();
        blocks.sort_by_key(|b| b.order);
        let article_block_total = blocks.len();
        for (idx, block) in blocks.into_iter().enumerate() {
            items.push(WorkItem {
                article_id: article.id.clone(),
                article_num: article.num,
                article_block_idx: idx + 1,
                article_block_total,
                block,
            });
        }
    }
    // Sort work items by source page. With `buffer_unordered(OCR_CONCURRENCY)`
    // this keeps consecutive workers focused on the same page so the LRU hit
    // rate stays high — without sorting, two workers might bounce between
    // pages and force re-renders.
    items.sort_by_key(|item| item.block.page);
    let total: u32 = items.len() as u32;
    let job_id_str = job_id.to_string();

    state.events.emit(
        JobEventKind::Progress,
        ProgressEvent {
            job_id: job_id_str.clone(),
            done: 0,
            total,
            label: crate::trf!("准备识别 · 共 {} 块", "Preparing · {} blocks", total),
            stage: ProgressStage::PreparingBlocks { total },
            current_block: 0,
            article_total: 0,
        },
    );

    let settings = Arc::new(settings);
    let secret_arc: Arc<Option<String>> = Arc::new(secret);
    let done_counter = Arc::new(AtomicU32::new(0));

    let outcomes: Vec<BlockOutcome> = stream::iter(items)
        .map(|item| {
            run_one_block(
                Arc::clone(&state),
                client.clone(),
                token.clone(),
                job_id_str.clone(),
                total,
                scale,
                Arc::clone(&loader),
                Arc::clone(&settings),
                Arc::clone(&secret_arc),
                Arc::clone(&done_counter),
                item,
            )
        })
        .buffer_unordered(concurrency)
        .collect()
        .await;

    let (results, errors, cancelled) = aggregate_outcomes(&req.articles, outcomes);

    state.events.emit(
        JobEventKind::Done,
        DoneEvent {
            job_id: job_id_str,
            results,
            errors,
            cancelled,
        },
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_one_block(
    state: Arc<AppState>,
    client: reqwest::Client,
    token: CancellationToken,
    job_id_str: String,
    total: u32,
    scale: f32,
    loader: Arc<PageLoader>,
    settings: Arc<NonSecretSettings>,
    secret: Arc<Option<String>>,
    done_counter: Arc<AtomicU32>,
    item: WorkItem,
) -> BlockOutcome {
    if token.is_cancelled() {
        return BlockOutcome::Cancelled {
            article_id: item.article_id,
        };
    }

    let cur_done = done_counter.load(Ordering::SeqCst);
    state.events.emit(
        JobEventKind::Progress,
        ProgressEvent {
            job_id: job_id_str.clone(),
            done: cur_done,
            total,
            label: crate::trf!(
                "识别中 · 报道{} 第{}/{}块",
                "Recognizing · article {} block {}/{}",
                item.article_num,
                item.article_block_idx,
                item.article_block_total
            ),
            stage: ProgressStage::BlockRunning {
                article_num: item.article_num,
                index: item.article_block_idx as u32,
                count: item.article_block_total as u32,
            },
            current_block: item.article_block_idx as u32,
            article_total: item.article_block_total as u32,
        },
    );

    let bitmap = match loader.get(item.block.page, &token).await {
        Ok(b) => b,
        Err(AppError::Cancelled(_)) => {
            return BlockOutcome::Cancelled {
                article_id: item.article_id,
            }
        }
        Err(e) => {
            return BlockOutcome::Failed {
                article_id: item.article_id,
                message: crate::trf!(
                    "page {} 加载失败: {}",
                    "page {} failed to load: {}",
                    item.block.page,
                    e
                ),
            }
        }
    };

    // Crop + JPEG encode are pure-CPU work — seconds on a 300-DPI A3 page.
    // Run them on the blocking pool so `buffer_unordered` workers don't pin
    // tokio worker threads (which would stall progress events and IPC while
    // several blocks encode at once).
    let rect = item.block.rect;
    let bitmap_for_encode = Arc::clone(&bitmap);
    let encoded = tokio::task::spawn_blocking(move || {
        let cropped = crop_block(&bitmap_for_encode, &rect, scale)?;
        encode_ocr_jpeg(&cropped)
    })
    .await
    .map_err(|e| AppError::Internal(format!("encode task join: {e}")))
    .and_then(|inner| inner);
    let image_bytes = match encoded {
        Ok(b) => b,
        Err(e) => {
            return BlockOutcome::Failed {
                article_id: item.article_id,
                message: crate::trf!(
                    "block {} 裁切/编码失败: {}",
                    "block {} failed to crop/encode: {}",
                    item.block.block_id,
                    e
                ),
            }
        }
    };

    if token.is_cancelled() {
        return BlockOutcome::Cancelled {
            article_id: item.article_id,
        };
    }

    let prompt = settings.ocr_prompt.clone();
    let secret_ref: Option<&str> = secret.as_ref().as_deref();
    let ocr_call = ocr::recognize_with_retry(
        &client,
        &settings,
        secret_ref,
        OcrRequest {
            image_bytes: &image_bytes,
            prompt: &prompt,
        },
        &token,
    );
    let recognized = tokio::select! {
        biased;
        _ = token.cancelled() => {
            return BlockOutcome::Cancelled { article_id: item.article_id };
        }
        r = ocr_call => r,
    };

    match recognized {
        Ok(text) => {
            let n = done_counter.fetch_add(1, Ordering::SeqCst) + 1;
            state.events.emit(
                JobEventKind::Progress,
                ProgressEvent {
                    job_id: job_id_str,
                    done: n,
                    total,
                    label: crate::trf!(
                        "完成 · 报道{} 第{}/{}块",
                        "Done · article {} block {}/{}",
                        item.article_num,
                        item.article_block_idx,
                        item.article_block_total
                    ),
                    stage: ProgressStage::BlockDone {
                        article_num: item.article_num,
                        index: item.article_block_idx as u32,
                        count: item.article_block_total as u32,
                    },
                    current_block: item.article_block_idx as u32,
                    article_total: item.article_block_total as u32,
                },
            );
            BlockOutcome::Done {
                article_id: item.article_id,
                order: item.block.order,
                text,
            }
        }
        Err(AppError::Cancelled(_)) => BlockOutcome::Cancelled {
            article_id: item.article_id,
        },
        Err(e) => BlockOutcome::Failed {
            article_id: item.article_id,
            message: crate::trf!(
                "block {} OCR 失败: {}",
                "block {} OCR failed: {}",
                item.block.block_id,
                e
            ),
        },
    }
}

/// Reduces per-block outcomes back into the article-level shape that the
/// frontend's JOB_DONE handler expects.
///
/// Semantics mirror the previous sequential implementation:
/// - An article with any cancelled block is dropped entirely.
/// - An article with any failed block goes to `errors` with the first
///   failure message.
/// - An article with all blocks completed goes to `results` with the per-
///   block texts joined by `\n` in `block.order` ascending.
fn aggregate_outcomes(
    articles: &[ArticleOcrPlan],
    outcomes: Vec<BlockOutcome>,
) -> (Vec<ArticleResultPayload>, Vec<ArticleErrorPayload>, bool) {
    let mut texts_by_article: HashMap<String, Vec<(u32, String)>> = HashMap::new();
    let mut errors_by_article: HashMap<String, String> = HashMap::new();
    let mut cancelled_articles: HashSet<String> = HashSet::new();
    let mut cancelled = false;
    for o in outcomes {
        match o {
            BlockOutcome::Done {
                article_id,
                order,
                text,
            } => {
                texts_by_article
                    .entry(article_id)
                    .or_default()
                    .push((order, text));
            }
            BlockOutcome::Failed {
                article_id,
                message,
            } => {
                errors_by_article.entry(article_id).or_insert(message);
            }
            BlockOutcome::Cancelled { article_id } => {
                cancelled = true;
                cancelled_articles.insert(article_id);
            }
        }
    }

    let mut results: Vec<ArticleResultPayload> = Vec::new();
    let mut errors: Vec<ArticleErrorPayload> = Vec::new();
    for article in articles {
        if cancelled_articles.contains(&article.id) {
            continue;
        }
        if let Some(msg) = errors_by_article.remove(&article.id) {
            errors.push(ArticleErrorPayload {
                article_id: article.id.clone(),
                message: msg,
            });
            continue;
        }
        if let Some(mut blocks) = texts_by_article.remove(&article.id) {
            blocks.sort_by_key(|(o, _)| *o);
            let text = blocks
                .into_iter()
                .map(|(_, t)| t)
                .collect::<Vec<_>>()
                .join("\n");
            results.push(ArticleResultPayload {
                article_id: article.id.clone(),
                text,
            });
        }
    }
    (results, errors, cancelled)
}

struct WorkItem {
    article_id: String,
    article_num: u32,
    article_block_idx: usize,
    article_block_total: usize,
    block: BlockRef,
}

enum BlockOutcome {
    Done {
        article_id: String,
        order: u32,
        text: String,
    },
    Failed {
        article_id: String,
        message: String,
    },
    Cancelled {
        article_id: String,
    },
}

/// One page to run layout detection on (the draw-mode "识别版面" button).
#[derive(Debug, Clone, Deserialize)]
pub struct DetectLayoutRequest {
    pub path: String,
    pub kind: FileKind,
    pub page: u32,
}

/// Layout detection is one page, but the hosted queue is the bottleneck: on
/// 2026-12-06 single PaddleOCR-VL-1.8 pages sat queued for tens of minutes,
/// far past the 5-minute `PADDLE_POLL_TIMEOUT` sized for block OCR.
const LAYOUT_POLL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// Sends the whole page to Paddle and returns its layout blocks, in the
/// coordinate space of the uploaded image (`width`/`height`). Always Paddle,
/// whatever the OCR provider — the other providers return text, not layout.
/// The caller maps the blocks onto its canvas by page-size ratio.
pub async fn detect_layout(
    state: Arc<AppState>,
    req: DetectLayoutRequest,
    settings: &NonSecretSettings,
) -> AppResult<ocr::paddle_json::LayoutPage> {
    let token = state
        .secrets
        .get(SecretKey::PaddleToken)
        .await?
        .unwrap_or_default();
    let job_url = if settings.paddle_url.is_empty() {
        ocr::paddle::DEFAULT_JOB_URL
    } else {
        settings.paddle_url.as_str()
    };
    ocr::check_endpoint(job_url)?;

    let cancel = CancellationToken::new();
    let loader = PageLoader::new(
        state.clone(),
        req.kind,
        PathBuf::from(&req.path),
        settings.ocr_profile.ocr_dpi(),
        1,
        crate::pdf::ocr_max_long_edge(),
    );
    let bitmap = loader.get(req.page, &cancel).await?;
    let (upload_w, upload_h) = bitmap.dimensions();
    let image_bytes = tokio::task::spawn_blocking(move || encode_ocr_jpeg(&bitmap))
        .await
        .map_err(|e| AppError::Internal(format!("encode task join: {e}")))??;

    let rows = ocr::paddle::recognize_raw(
        &state.http,
        job_url,
        &token,
        &settings.paddle_model,
        image_bytes,
        ocr::PADDLE_POLL_INTERVAL,
        LAYOUT_POLL_TIMEOUT,
        &cancel,
    )
    .await?;
    // `prunedResult.width/height` is the space `block_bbox` lives in (equal
    // to the upload on every page probed); `paddle_json` doesn't read those
    // keys, so take them here and fall back to the upload size.
    let pruned = rows
        .first()
        .and_then(|row| row.pointer("/result/layoutParsingResults/0/prunedResult"));
    let measured = pruned.and_then(|p| {
        Some((
            p.get("width")?.as_f64().filter(|w| *w > 0.0)?,
            p.get("height")?.as_f64().filter(|h| *h > 0.0)?,
        ))
    });
    let (width, height) = measured.unwrap_or((upload_w as f64, upload_h as f64));

    let import = ocr::paddle_json::analyze_value(serde_json::Value::Array(rows))?;
    let mut page = import.document.pages.into_iter().next().ok_or_else(|| {
        AppError::Internal(
            crate::tr!("版面识别结果为空", "Layout detection returned no page").into(),
        )
    })?;
    page.width = width;
    page.height = height;
    page.dimensions_approximate = false;
    Ok(page)
}

pub fn secret_key_for_provider(p: Provider) -> SecretKey {
    match p {
        Provider::Paddleocr => SecretKey::PaddleToken,
        Provider::Openai => SecretKey::OpenaiKey,
        Provider::Openrouter => SecretKey::OpenrouterKey,
        Provider::OpenaiCompatible => SecretKey::OpenaiCompatibleKey,
    }
}

/// PDF blocks are stored in preview-pixel coordinates; rendering at `ocr_dpi`
/// gives a larger bitmap, so block rects must scale up by `ocr_dpi /
/// preview_dpi`. `preview_dpi` is genuinely a per-request input — it
/// describes the DPI the user *drew* the rectangles at, which can differ
/// from the current preview DPI if the profile or canvas DPI changed
/// between drawing and triggering OCR. `ocr_dpi` now flows from
/// `settings.ocr_profile`, so it's passed in rather than read off `req`.
/// Image files have a single native resolution — no scaling.
fn page_scale(req: &GroupedOcrRequest, ocr_dpi: u32) -> f32 {
    match req.kind {
        FileKind::Image => 1.0,
        FileKind::Pdf if req.preview_dpi > 0 => ocr_dpi as f32 / req.preview_dpi as f32,
        FileKind::Pdf => 1.0,
    }
}

/// Crops a rectangle from `bitmap`. Scales the user-supplied rect by `scale`
/// before sampling — for PDFs that's `ocr_dpi/preview_dpi`; for images it's
/// `1.0`. Returns the intersection of the rect and the bitmap bounds when the
/// rect partially exceeds them, and errors when there is no overlap at all.
pub fn crop_block(bitmap: &DynamicImage, rect: &Rect, scale: f32) -> AppResult<DynamicImage> {
    if ![
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        rect.rotation,
        scale,
    ]
    .iter()
    .all(|v| v.is_finite())
        || rect.width <= 0.0
        || rect.height <= 0.0
        || scale <= 0.0
    {
        return Err(AppError::Image("invalid block crop rectangle".into()));
    }
    let turn = rect.rotation.rem_euclid(360.0);
    if turn.min(360.0 - turn) > 1e-3 {
        return crop_rotated(bitmap, rect, scale);
    }
    let (w, h) = bitmap.dimensions();
    let wf = w as f64;
    let hf = h as f64;
    let sx0 = (rect.x as f64 * scale as f64).round();
    let sy0 = (rect.y as f64 * scale as f64).round();
    let sx1 = ((rect.x as f64 + rect.width as f64) * scale as f64).round();
    let sy1 = ((rect.y as f64 + rect.height as f64) * scale as f64).round();

    let x0 = sx0.clamp(0.0, wf) as u32;
    let y0 = sy0.clamp(0.0, hf) as u32;
    let x1 = sx1.clamp(0.0, wf) as u32;
    let y1 = sy1.clamp(0.0, hf) as u32;

    if x0 >= x1 || y0 >= y1 {
        return Err(AppError::Image(format!(
            "block crop is outside the page bitmap ({w}x{h})"
        )));
    }
    Ok(bitmap.crop_imm(x0, y0, x1 - x0, y1 - y0))
}

/// Straightens a rotated rect into an upright `width × height` image, so a
/// column traced on a tilted scan reaches OCR level and without its
/// neighbours. Bilinear sampling; pixels past the bitmap edge are white,
/// i.e. blank paper.
fn crop_rotated(bitmap: &DynamicImage, rect: &Rect, scale: f32) -> AppResult<DynamicImage> {
    let s = scale as f64;
    let (bw, bh) = bitmap.dimensions();
    let out_w = (rect.width as f64 * s).round().max(1.0) as u32;
    let out_h = (rect.height as f64 * s).round().max(1.0) as u32;
    let cx = (rect.x as f64 + rect.width as f64 / 2.0) * s;
    let cy = (rect.y as f64 + rect.height as f64 / 2.0) * s;
    let (sin, cos) = (rect.rotation as f64).to_radians().sin_cos();
    let half_w = (out_w as f64 * cos.abs() + out_h as f64 * sin.abs()) / 2.0;
    let half_h = (out_w as f64 * sin.abs() + out_h as f64 * cos.abs()) / 2.0;

    // Only the rotated rect's bounding box is converted to RGB, never the
    // whole page.
    let x0 = (cx - half_w).floor().clamp(0.0, bw as f64) as u32;
    let y0 = (cy - half_h).floor().clamp(0.0, bh as f64) as u32;
    let x1 = (cx + half_w).ceil().clamp(0.0, bw as f64) as u32;
    let y1 = (cy + half_h).ceil().clamp(0.0, bh as f64) as u32;
    if x0 >= x1 || y0 >= y1 {
        return Err(AppError::Image(format!(
            "block crop is outside the page bitmap ({bw}x{bh})"
        )));
    }
    let src = bitmap.crop_imm(x0, y0, x1 - x0, y1 - y0).to_rgb8();
    let (sw, sh) = src.dimensions();
    let ox = cx - x0 as f64;
    let oy = cy - y0 as f64;

    let mut out = image::RgbImage::from_pixel(out_w, out_h, image::Rgb([255, 255, 255]));
    for v in 0..out_h {
        for u in 0..out_w {
            let lx = u as f64 + 0.5 - out_w as f64 / 2.0;
            let ly = v as f64 + 0.5 - out_h as f64 / 2.0;
            // Pixel centres sit at +0.5; shift back to sample-grid coordinates.
            let px = ox + lx * cos - ly * sin - 0.5;
            let py = oy + lx * sin + ly * cos - 0.5;
            if px < -0.5 || py < -0.5 || px > sw as f64 - 0.5 || py > sh as f64 - 0.5 {
                continue;
            }
            let fx = px.floor();
            let fy = py.floor();
            let (tx, ty) = (px - fx, py - fy);
            let at = |x: f64, y: f64| {
                let x = x.clamp(0.0, (sw - 1) as f64) as u32;
                let y = y.clamp(0.0, (sh - 1) as f64) as u32;
                src.get_pixel(x, y).0
            };
            let (p00, p10, p01, p11) = (
                at(fx, fy),
                at(fx + 1.0, fy),
                at(fx, fy + 1.0),
                at(fx + 1.0, fy + 1.0),
            );
            let mut px_out = [0u8; 3];
            for c in 0..3 {
                let top = p00[c] as f64 * (1.0 - tx) + p10[c] as f64 * tx;
                let bottom = p01[c] as f64 * (1.0 - tx) + p11[c] as f64 * tx;
                px_out[c] = (top * (1.0 - ty) + bottom * ty).round() as u8;
            }
            out.put_pixel(u, v, image::Rgb(px_out));
        }
    }
    Ok(DynamicImage::ImageRgb8(out))
}

/// JPEG quality for OCR uploads. Newspaper scans are lossy-compressed at the
/// source already, so q90 is visually lossless for recognition purposes while
/// cutting the payload ~5-10× vs the previous PNG encode (the OpenAI path
/// additionally base64-inflates whatever we send by 33%). Kept above
/// `pdf::PREVIEW_JPEG_QUALITY` (85) to give glyph edges extra headroom.
pub(super) const OCR_JPEG_QUALITY: u8 = 90;

/// Encodes a bitmap as a JPEG for the OCR upload path. JPEG carries no
/// alpha channel, so RGBA inputs are flattened to RGB first; RGB8 inputs are
/// borrowed directly without cloning the pixel buffer.
pub(super) fn encode_ocr_jpeg(img: &DynamicImage) -> AppResult<Vec<u8>> {
    use image::codecs::jpeg::JpegEncoder;

    let owned;
    let rgb = match img.as_rgb8() {
        Some(borrowed) => borrowed,
        None => {
            owned = img.to_rgb8();
            &owned
        }
    };
    let (w, h) = rgb.dimensions();
    let mut buf = Cursor::new(Vec::new());
    let mut encoder = JpegEncoder::new_with_quality(&mut buf, OCR_JPEG_QUALITY);
    encoder
        .encode(rgb.as_raw(), w, h, image::ExtendedColorType::Rgb8)
        .map_err(|e| AppError::Image(format!("ocr jpeg encode: {e}")))?;
    Ok(buf.into_inner())
}

/// Pre-flight validation called by the `start_grouped_ocr` command before
/// spawning the worker. Returning `Err` lets the command refuse the request
/// up front instead of emitting an empty done event.
pub fn validate(req: &GroupedOcrRequest) -> AppResult<()> {
    if req.path.is_empty() {
        return Err(AppError::Config(
            crate::tr!("缺少文件路径", "No file path given").into(),
        ));
    }
    if req.articles.is_empty() {
        return Err(AppError::Config(
            crate::tr!("没有可识别的报道", "No articles to recognize").into(),
        ));
    }
    for article in &req.articles {
        if article.blocks.is_empty() {
            return Err(AppError::Config(crate::trf!(
                "报道 {} 没有版块",
                "Article {} has no blocks",
                article.title
            )));
        }
    }
    if matches!(req.kind, FileKind::Pdf) && req.preview_dpi == 0 {
        return Err(AppError::Config(
            crate::tr!("PDF 必须提供 preview_dpi", "A PDF must carry preview_dpi").into(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    fn flat_image(w: u32, h: u32) -> DynamicImage {
        let buf: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(w, h, Rgba([1, 2, 3, 255]));
        DynamicImage::ImageRgba8(buf)
    }

    fn make_req(kind: FileKind) -> GroupedOcrRequest {
        GroupedOcrRequest {
            file_id: "f1".into(),
            path: "/tmp/x.pdf".into(),
            kind,
            preview_dpi: 150,
            ocr_dpi: 300,
            articles: vec![ArticleOcrPlan {
                id: "a1".into(),
                title: "T".into(),
                num: 1,
                blocks: vec![BlockRef {
                    page: 1,
                    block_id: "b1".into(),
                    rect: Rect {
                        x: 0.0,
                        y: 0.0,
                        width: 10.0,
                        height: 10.0,
                        rotation: 0.0,
                    },
                    order: 1,
                }],
            }],
            newspaper_name: String::new(),
            newspaper_date: String::new(),
        }
    }

    #[test]
    fn page_scale_pdf_uses_dpi_ratio() {
        let r = make_req(FileKind::Pdf);
        assert!((page_scale(&r, 300) - 2.0).abs() < f32::EPSILON);
    }

    #[test]
    fn crop_block_scales_input_rect() {
        let img = flat_image(200, 100);
        let rect = Rect {
            x: 10.0,
            y: 10.0,
            width: 20.0,
            height: 30.0,
            rotation: 0.0,
        };
        let out = crop_block(&img, &rect, 2.0).unwrap();
        assert_eq!(out.dimensions(), (40, 60));
    }

    #[test]
    fn crop_block_clamps_to_image_bounds() {
        let img = flat_image(50, 50);
        let rect = Rect {
            x: 40.0,
            y: 40.0,
            width: 100.0,
            height: 100.0,
            rotation: 0.0,
        };
        let out = crop_block(&img, &rect, 1.0).unwrap();
        assert_eq!(out.dimensions(), (10, 10));
    }

    #[test]
    fn crop_block_entirely_outside_errors() {
        let img = flat_image(50, 50);
        let rect = Rect {
            x: 100.0,
            y: 100.0,
            width: 10.0,
            height: 10.0,
            rotation: 0.0,
        };
        let err = crop_block(&img, &rect, 1.0).unwrap_err();
        assert!(matches!(err, AppError::Image(_)));
    }

    #[test]
    fn validate_rejects_pdf_with_zero_preview_dpi() {
        let mut r = make_req(FileKind::Pdf);
        r.preview_dpi = 0;
        assert!(validate(&r).is_err());
    }

    #[test]
    fn crop_block_negative_origin_intersects_without_shifting() {
        let img = flat_image(100, 100);
        // Starts at x=-20 with width 50 → overlaps [0, 30), not [0, 50).
        let rect = Rect {
            x: -20.0,
            y: -10.0,
            width: 50.0,
            height: 40.0,
            rotation: 0.0,
        };
        let out = crop_block(&img, &rect, 1.0).unwrap();
        assert_eq!(out.dimensions(), (30, 30));

        // Completely to the left of the canvas must error, not clamp to a
        // shifted slice at x=0.
        let off_left = Rect {
            x: -50.0,
            y: 10.0,
            width: 20.0,
            height: 20.0,
            rotation: 0.0,
        };
        assert!(matches!(
            crop_block(&img, &off_left, 1.0),
            Err(AppError::Image(_))
        ));
    }

    #[test]
    fn crop_block_straightens_rotated_rect() {
        // A dark 20×40 column tilted 10° on a white page, with a dark
        // neighbour column 15px to its right. The upright crop of the tilted
        // rect must be all column and none of the neighbour.
        let (w, h) = (120u32, 120u32);
        let (cx, cy) = (50.0f64, 60.0f64);
        let (sin, cos) = 10f64.to_radians().sin_cos();
        let page = ImageBuffer::from_fn(w, h, |x, y| {
            let (dx, dy) = (x as f64 + 0.5 - cx, y as f64 + 0.5 - cy);
            // Into the column's own frame (inverse rotation).
            let (lx, ly) = (dx * cos + dy * sin, -dx * sin + dy * cos);
            let in_col = lx.abs() < 10.0 && ly.abs() < 20.0;
            let in_neighbour = lx > 25.0 && lx < 45.0 && ly.abs() < 20.0;
            if in_col {
                Rgba([0, 0, 0, 255])
            } else if in_neighbour {
                Rgba([10, 10, 10, 255])
            } else {
                Rgba([255, 255, 255, 255])
            }
        });
        let img = DynamicImage::ImageRgba8(page);
        let rect = Rect {
            x: 40.0,
            y: 40.0,
            width: 20.0,
            height: 40.0,
            rotation: 10.0,
        };
        let out = crop_block(&img, &rect, 1.0).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (20, 40));
        // Skip the 1px antialiased rim; the interior is solid column.
        for y in 1..39 {
            for x in 1..19 {
                assert!(out.get_pixel(x, y).0[0] < 64, "({x},{y}) not column");
            }
        }
        // Unrotated, the same rect would catch white paper at its corners.
        let flat = crop_block(
            &img,
            &Rect {
                rotation: 0.0,
                ..rect
            },
            1.0,
        )
        .unwrap()
        .to_rgb8();
        assert!(flat.pixels().any(|p| p.0[0] > 200));
    }

    #[test]
    fn crop_block_rejects_non_finite_or_non_positive_inputs() {
        let img = flat_image(50, 50);
        for (rect, scale) in [
            (
                Rect {
                    x: f32::NAN,
                    y: 0.0,
                    width: 10.0,
                    height: 10.0,
                    rotation: 0.0,
                },
                1.0,
            ),
            (
                Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: 10.0,
                    rotation: 0.0,
                },
                1.0,
            ),
            (
                Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 10.0,
                    height: 10.0,
                    rotation: 0.0,
                },
                0.0,
            ),
        ] {
            assert!(matches!(
                crop_block(&img, &rect, scale),
                Err(AppError::Image(_))
            ));
        }
    }
}
