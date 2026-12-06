//! PaddleOCR document-level OCR job (multi-page PDF upload).
//!
//! Companion to [`super::paddle`], which handles single-image / cropped-block
//! requests. The document path uploads the full PDF (or image) in one
//! multipart request with an optional `pageRanges` filter, polls the async
//! jobs endpoint until completion (emitting `extractProgress` events along
//! the way), then parses the JSONL result into one [`DocPageResult`] per
//! page mapped back to the **original PDF page number**.
//!
//! Flow:
//! 1. `POST {job_url}` multipart `{file, model, pageRanges, optionalPayload}`
//! 2. `GET  {job_url}/{jobId}` until `data.state == "done"` or `"failed"`.
//!    Each poll surfaces `extractProgress.extractedPages / totalPages` via
//!    the supplied progress callback so the UI can show document-level
//!    progress instead of waiting on a single final event.
//! 3. `GET  data.resultUrl.jsonUrl` → JSONL of `{result:
//!    {layoutParsingResults:[{markdown:{text,...}}, ...]}}`. One line per
//!    requested page, in the order they appear in `requested_pages`.
//!
//! Page-mapping convention: we send `pageRanges` derived from a sorted /
//! deduped `requested_pages` list (`PageRangePlan` on the frontend already
//! enforces this), and Paddle returns lines in that same order — so line N
//! corresponds to `requested_pages[N]`. The mapping is preserved across
//! local PDF chunking too (Phase 5), since the chunk manifest will be
//! responsible for translating chunk-local page indices back to originals
//! before this module sees them.
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio_util::sync::CancellationToken;

use super::openai::{is_transient_body_error, is_transient_send_error};
use super::paddle::{
    fetch_result_body, http_retryable, paddle_err, race_cancel, truncate, Envelope, ResultUrl,
    SubmitData, DEFAULT_JOB_URL, DEFAULT_MODEL, MAX_CONSECUTIVE_POLL_FAILURES,
};
use crate::config::PaddleDocumentOptions;
use crate::error::{AppError, AppResult};
use crate::ocr::paddle_json::{self, LayoutPage};

const PROVIDER_PREFIX: &str = "paddleocr/document";

/// One requested page's recognized text. `page` is the **original PDF
/// page number** (1-based), regardless of how many pages were actually
/// submitted to Paddle.
#[derive(Debug, Clone)]
pub struct DocPageResult {
    pub page: u32,
    pub text: String,
    pub layout: Option<LayoutPage>,
}

/// Progress callback signature: `(extracted_pages, total_pages, label)`.
/// `total_pages` is the count Paddle reports for the submitted file —
/// usually equal to `requested_pages.len()` but the API is authoritative.
pub type ProgressFn<'a> = &'a mut (dyn FnMut(u32, u32) + Send);

#[derive(Deserialize)]
struct PollData {
    state: String,
    #[serde(rename = "errorMsg", default)]
    error_msg: Option<String>,
    #[serde(rename = "resultUrl", default)]
    result_url: Option<ResultUrl>,
    #[serde(rename = "extractProgress", default)]
    extract_progress: Option<ExtractProgress>,
}

#[derive(Deserialize, Default)]
struct ExtractProgress {
    #[serde(rename = "extractedPages", default)]
    extracted_pages: Option<u32>,
    #[serde(rename = "totalPages", default)]
    total_pages: Option<u32>,
}

fn ocr_err(stage: &str, msg: impl Into<String>, retryable: bool) -> AppError {
    paddle_err(PROVIDER_PREFIX, stage, msg, retryable)
}

/// The settings store readable names; the Paddle serving schema only accepts
/// `rect | quad | poly | auto` and answers anything else with HTTP 422.
fn api_layout_shape_mode(value: &str) -> &str {
    match value {
        "rectangle" => "rect",
        "quadrilateral" => "quad",
        "polygon" => "poly",
        other => other,
    }
}

/// Same story as [`api_layout_shape_mode`]: the schema calls text spotting
/// `spotting`, not the settings' `text_detection_recognition`.
fn api_prompt_label(value: &str) -> &str {
    match value {
        "text_detection_recognition" => "spotting",
        other => other,
    }
}

/// Build the optional payload used by Paddle's document-level OCR endpoint.
/// This is intentionally not shared with the cropped-block Paddle path:
/// these controls ask Paddle for richer layout metadata that only the
/// whole-file PDF flow and layout-PDF exporter consume.
pub fn document_payload(options: &PaddleDocumentOptions) -> serde_json::Value {
    let mut markdown_ignore_labels: Vec<&str> = Vec::new();
    if !options.include_header {
        markdown_ignore_labels.push("header");
    }
    if !options.include_footer {
        markdown_ignore_labels.push("footer");
    }
    if !options.include_page_number {
        markdown_ignore_labels.push("page_number");
    }
    if !options.include_aside_text {
        markdown_ignore_labels.push("aside_text");
    }
    if !options.include_header_image {
        markdown_ignore_labels.push("header_image");
    }
    if !options.include_footer_image {
        markdown_ignore_labels.push("footer_image");
    }
    if !options.include_footnote {
        markdown_ignore_labels.push("footnote");
    }

    serde_json::json!({
        "markdownIgnoreLabels": markdown_ignore_labels,
        "useDocOrientationClassify": options.use_doc_orientation_classify,
        "useDocUnwarping": options.use_doc_unwarping,
        "useLayoutDetection": options.use_layout_detection,
        "useChartRecognition": options.use_chart_recognition,
        "useSealRecognition": options.use_seal_recognition,
        "useOcrForImageBlock": options.use_ocr_for_image_block,
        "mergeTables": options.merge_tables,
        "relevelTitles": options.relevel_titles,
        "layoutShapeMode": api_layout_shape_mode(&options.layout_shape_mode),
        "promptLabel": api_prompt_label(&options.prompt_label),
        "repetitionPenalty": options.repetition_penalty,
        "temperature": options.temperature,
        "topP": options.top_p,
        "minPixels": options.min_pixels,
        "maxPixels": options.max_pixels,
        "layoutNms": options.layout_nms,
        "restructurePages": options.restructure_pages,
    })
}

/// Compact a sorted page list into Paddle's `pageRanges` string format.
/// `1,2,3,5,7,8,9` → `"1-3,5,7-9"`. Input must be sorted ascending and
/// deduplicated — the frontend's `parsePageRangePlan` already guarantees
/// this, but we re-sort defensively.
pub fn pages_to_ranges_string(pages: &[u32]) -> String {
    if pages.is_empty() {
        return String::new();
    }
    let mut sorted = pages.to_vec();
    sorted.sort_unstable();
    sorted.dedup();

    let mut out = String::new();
    let mut i = 0;
    while i < sorted.len() {
        let start = sorted[i];
        let mut end = start;
        while i + 1 < sorted.len() && sorted[i + 1] == end + 1 {
            end = sorted[i + 1];
            i += 1;
        }
        if !out.is_empty() {
            out.push(',');
        }
        if start == end {
            out.push_str(&start.to_string());
        } else {
            out.push_str(&format!("{start}-{end}"));
        }
        i += 1;
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub async fn recognize_document(
    client: &reqwest::Client,
    job_url: &str,
    token: &str,
    model: &str,
    file_path: PathBuf,
    file_mime: &str,
    file_name: &str,
    page_ranges: Option<String>,
    optional_payload: serde_json::Value,
    requested_pages: Vec<u32>,
    poll_interval: Duration,
    poll_timeout: Duration,
    cancel: &CancellationToken,
    on_progress: ProgressFn<'_>,
) -> AppResult<Vec<DocPageResult>> {
    recognize_document_inner(
        client,
        job_url,
        token,
        model,
        file_path,
        file_mime,
        file_name,
        page_ranges,
        optional_payload,
        requested_pages,
        poll_interval,
        poll_timeout,
        cancel,
        on_progress,
        false,
    )
    .await
}

/// Same as [`recognize_document`], but wraps `submit` and `fetch_jsonl` in the
/// shared transient retry schedule (while keeping `poll`'s 5-failure tolerance)
/// so a single `10010` / 429 / 5xx blip never aborts a multi-page document job
/// and a result-download blip never resubmits an already-finished job.
#[allow(clippy::too_many_arguments)]
pub async fn recognize_document_with_retry(
    client: &reqwest::Client,
    job_url: &str,
    token: &str,
    model: &str,
    file_path: PathBuf,
    file_mime: &str,
    file_name: &str,
    page_ranges: Option<String>,
    optional_payload: serde_json::Value,
    requested_pages: Vec<u32>,
    poll_interval: Duration,
    poll_timeout: Duration,
    cancel: &CancellationToken,
    on_progress: ProgressFn<'_>,
) -> AppResult<Vec<DocPageResult>> {
    recognize_document_inner(
        client,
        job_url,
        token,
        model,
        file_path,
        file_mime,
        file_name,
        page_ranges,
        optional_payload,
        requested_pages,
        poll_interval,
        poll_timeout,
        cancel,
        on_progress,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn recognize_document_inner(
    client: &reqwest::Client,
    job_url: &str,
    token: &str,
    model: &str,
    file_path: PathBuf,
    file_mime: &str,
    file_name: &str,
    page_ranges: Option<String>,
    optional_payload: serde_json::Value,
    requested_pages: Vec<u32>,
    poll_interval: Duration,
    poll_timeout: Duration,
    cancel: &CancellationToken,
    on_progress: ProgressFn<'_>,
    retry_transient: bool,
) -> AppResult<Vec<DocPageResult>> {
    if token.is_empty() {
        return Err(AppError::Config(
            crate::tr!(
                "PaddleOCR：尚未配置 Token，请在设置中填入。",
                "PaddleOCR: no token configured — set one in Settings."
            )
            .into(),
        ));
    }
    if requested_pages.is_empty() {
        return Err(AppError::Config(
            crate::tr!(
                "文档级 OCR 没有可识别的页面",
                "Document-level OCR has no pages to recognize"
            )
            .into(),
        ));
    }
    let job_url = if job_url.is_empty() {
        DEFAULT_JOB_URL
    } else {
        job_url.trim_end_matches('/')
    };
    let model = if model.is_empty() {
        DEFAULT_MODEL
    } else {
        model
    };

    let file_bytes = race_cancel(cancel, "paddle document read", async {
        tokio::fs::read(&file_path)
            .await
            .map_err(|e| AppError::Internal(format!("read {}: {e}", file_path.display())))
    })
    .await?;

    let job_id = if retry_transient {
        super::with_retry_t(
            || {
                race_cancel(
                    cancel,
                    "paddle document submit",
                    submit(
                        client,
                        job_url,
                        token,
                        model,
                        file_bytes.clone(),
                        file_mime,
                        file_name,
                        page_ranges.as_deref(),
                        &optional_payload,
                    ),
                )
            },
            cancel,
        )
        .await?
    } else {
        race_cancel(
            cancel,
            "paddle document submit",
            submit(
                client,
                job_url,
                token,
                model,
                file_bytes,
                file_mime,
                file_name,
                page_ranges.as_deref(),
                &optional_payload,
            ),
        )
        .await?
    };

    let json_url = poll(
        client,
        job_url,
        token,
        &job_id,
        poll_interval,
        poll_timeout,
        cancel,
        on_progress,
    )
    .await?;

    let pages = if retry_transient {
        super::with_retry_t(|| fetch_jsonl(client, &json_url, cancel), cancel).await?
    } else {
        fetch_jsonl(client, &json_url, cancel).await?
    };
    map_jsonl_pages_to_requested(pages, &requested_pages)
}

#[allow(clippy::too_many_arguments)]
async fn submit(
    client: &reqwest::Client,
    job_url: &str,
    token: &str,
    model: &str,
    file_bytes: Vec<u8>,
    file_mime: &str,
    file_name: &str,
    page_ranges: Option<&str>,
    optional_payload: &serde_json::Value,
) -> AppResult<String> {
    let part = reqwest::multipart::Part::bytes(file_bytes)
        .file_name(file_name.to_string())
        .mime_str(file_mime)
        .map_err(|e| AppError::Internal(format!("multipart mime: {e}")))?;
    let mut form = reqwest::multipart::Form::new()
        .text("model", model.to_string())
        .text("optionalPayload", optional_payload.to_string())
        .part("file", part);
    if let Some(ranges) = page_ranges {
        if !ranges.is_empty() {
            form = form.text("pageRanges", ranges.to_string());
        }
    }

    // The document endpoint can carry a 50 MB PDF; the shared `AppState`
    // client's 120s default timeout covers the whole request including body
    // upload, which is too tight on anything but a fast connection. Override
    // it per-request rather than raising the shared default (which would
    // also mask genuine hangs on the much smaller cropped-block calls).
    const SUBMIT_TIMEOUT: Duration = Duration::from_secs(600);

    let resp = client
        .post(job_url)
        .header("Authorization", format!("Bearer {token}"))
        .multipart(form)
        .timeout(SUBMIT_TIMEOUT)
        .send()
        .await
        .map_err(|e| {
            ocr_err(
                "submit",
                format!("network: {e}"),
                is_transient_send_error(&e),
            )
        })?;

    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(ocr_err(
            "submit",
            format!("HTTP {status}: {}", truncate(&body, 200)),
            http_retryable(status),
        ));
    }

    let env: Envelope<SubmitData> = resp.json().await.map_err(|e| {
        ocr_err(
            "submit",
            format!("parse: {e}"),
            is_transient_body_error(&e),
        )
    })?;
    Ok(env.into_data(PROVIDER_PREFIX, "submit")?.job_id)
}

#[allow(clippy::too_many_arguments)]
async fn poll(
    client: &reqwest::Client,
    job_url: &str,
    token: &str,
    job_id: &str,
    interval: Duration,
    overall_timeout: Duration,
    cancel: &CancellationToken,
    on_progress: ProgressFn<'_>,
) -> AppResult<String> {
    let url = format!("{job_url}/{job_id}");
    let start = Instant::now();
    let auth = format!("Bearer {token}");
    let mut consecutive_failures: u32 = 0;
    loop {
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled("paddle document poll".into()));
        }
        if start.elapsed() > overall_timeout {
            return Err(ocr_err("poll", "timeout waiting for job to finish", false));
        }

        match race_cancel(cancel, "paddle document poll", poll_once(client, &url, &auth)).await {
            Ok((progress, PollOutcome::Pending)) => {
                consecutive_failures = 0;
                if let Some((done, total)) = progress {
                    on_progress(done, total);
                }
            }
            Ok((progress, PollOutcome::Done(json_url))) => {
                if let Some((done, total)) = progress {
                    on_progress(done, total);
                }
                return Ok(json_url);
            }
            Ok((_, PollOutcome::Failed(msg))) => {
                return Err(ocr_err("job", format!("job failed: {msg}"), false));
            }
            Err(e) if e.is_retryable() => {
                consecutive_failures += 1;
                if consecutive_failures >= MAX_CONSECUTIVE_POLL_FAILURES {
                    return Err(e);
                }
            }
            Err(e) => return Err(e),
        }

        tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                return Err(AppError::Cancelled("paddle document poll".into()));
            }
            _ = tokio::time::sleep(interval) => {}
        }
    }
}

enum PollOutcome {
    Pending,
    Done(String),
    Failed(String),
}

async fn poll_once(
    client: &reqwest::Client,
    url: &str,
    auth: &str,
) -> AppResult<(Option<(u32, u32)>, PollOutcome)> {
    let resp = client
        .get(url)
        .header("Authorization", auth)
        .send()
        .await
        .map_err(|e| {
            ocr_err(
                "poll",
                format!("network: {e}"),
                is_transient_send_error(&e),
            )
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(ocr_err(
            "poll",
            format!("HTTP {status}"),
            http_retryable(status),
        ));
    }
    let env: Envelope<PollData> = resp.json().await.map_err(|e| {
        ocr_err(
            "poll",
            format!("parse: {e}"),
            is_transient_body_error(&e),
        )
    })?;
    let data = env.into_data(PROVIDER_PREFIX, "poll")?;

    let progress = data.extract_progress.as_ref().and_then(|progress| {
        match (progress.extracted_pages, progress.total_pages) {
            (Some(done), Some(total)) => Some((done, total)),
            _ => None,
        }
    });

    let outcome = match data.state.as_str() {
        "done" => {
            let json_url = data
                .result_url
                .and_then(|r| r.json_url)
                .ok_or_else(|| ocr_err("poll", "done state missing resultUrl.jsonUrl", false))?;
            PollOutcome::Done(json_url)
        }
        "failed" => PollOutcome::Failed(data.error_msg.unwrap_or_else(|| "unknown error".into())),
        _ => PollOutcome::Pending,
    };
    Ok((progress, outcome))
}

async fn fetch_jsonl(
    client: &reqwest::Client,
    json_url: &str,
    cancel: &CancellationToken,
) -> AppResult<Vec<serde_json::Value>> {
    let body = fetch_result_body(client, json_url, PROVIDER_PREFIX, cancel).await?;

    let mut pages: Vec<serde_json::Value> = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|e| ocr_err("result", format!("jsonl line: {e}"), false))?;
        pages.push(parsed);
    }
    Ok(pages)
}

/// Zip JSONL pages back onto the original page numbers. Paddle's JSONL rows
/// carry no page identifier of their own — the only documented contract is
/// "line N corresponds to `requested_pages[N]`" — so a positional zip is the
/// only mapping available. That makes a **count mismatch** dangerous rather
/// than merely incomplete: if Paddle silently drops a row from the middle
/// (as opposed to truncating the tail), every subsequent row would shift
/// onto the wrong page number, attaching page 4's text to page 3 and so on,
/// with no empty-text signal to catch it. Since we can't tell a genuine
/// trailing truncation apart from a middle-of-the-list drop without a page
/// field to check against, we refuse to zip on any mismatch and fail the
/// whole batch loudly instead — the caller (the whole-file runner) already
/// turns such an error into one failed row per requested page, so the user
/// sees "识别失败" and can retry, rather than getting silently mis-attributed
/// text on the wrong newspaper page. The JSONL page payload is also
/// normalized through the Paddle JSON importer so the layout-rebuilt PDF
/// exporter can consume the same `LayoutPage` model as manual Paddle JSON
/// imports.
fn map_jsonl_pages_to_requested(
    pages: Vec<serde_json::Value>,
    requested_pages: &[u32],
) -> AppResult<Vec<DocPageResult>> {
    if pages.len() != requested_pages.len() {
        return Err(ocr_err(
            "result",
            crate::trf!(
                "结果页数（{}）与请求页数（{}）不一致，为避免文本错位到错误页面已中止映射",
                "The result has {} pages but {} were requested — mapping was aborted so text cannot land on the wrong page",
                pages.len(),
                requested_pages.len()
            ),
            false,
        ));
    }
    let page_texts = pages.iter().map(jsonl_page_text).collect::<Vec<_>>();
    let import = paddle_json::analyze_value(serde_json::Value::Array(pages))?;
    let mut out: Vec<DocPageResult> = Vec::with_capacity(requested_pages.len());
    for (idx, page) in requested_pages.iter().enumerate() {
        let text = page_texts
            .get(idx)
            .filter(|text| !text.is_empty())
            .cloned()
            .or_else(|| import.page_texts.get(idx).map(|p| p.text.clone()))
            .unwrap_or_default();
        let layout = import.document.pages.get(idx).cloned().map(|mut layout| {
            layout.index = *page;
            layout
        });
        out.push(DocPageResult {
            page: *page,
            text,
            layout,
        });
    }
    Ok(out)
}

fn jsonl_page_text(page: &serde_json::Value) -> String {
    let results = page
        .get("result")
        .and_then(|r| r.get("layoutParsingResults"))
        .or_else(|| page.get("layoutParsingResults"))
        .and_then(|v| v.as_array());
    let Some(results) = results else {
        return String::new();
    };
    results
        .iter()
        .filter_map(|item| {
            item.get("markdown")
                .and_then(|m| m.get("text"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const FAST_POLL: Duration = Duration::from_millis(5);
    const POLL_CAP: Duration = Duration::from_secs(10);

    fn never_cancelled() -> CancellationToken {
        CancellationToken::new()
    }

    fn write_temp_pdf(contents: &[u8]) -> tempfile::NamedTempFile {
        use std::io::Write;
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(contents).unwrap();
        f
    }

    fn default_payload() -> serde_json::Value {
        document_payload(&PaddleDocumentOptions::default())
    }

    #[test]
    fn pages_to_ranges_string_compacts_runs() {
        assert_eq!(pages_to_ranges_string(&[]), "");
        assert_eq!(pages_to_ranges_string(&[1]), "1");
        assert_eq!(pages_to_ranges_string(&[1, 2, 3]), "1-3");
        assert_eq!(
            pages_to_ranges_string(&[1, 2, 3, 5, 7, 8, 9, 12]),
            "1-3,5,7-9,12"
        );
    }

    #[test]
    fn document_payload_uses_paddle_document_options() {
        let options = PaddleDocumentOptions {
            include_header: false,
            include_header_image: false,
            use_chart_recognition: true,
            layout_shape_mode: "polygon".into(),
            prompt_label: "table".into(),
            temperature: 0.2,
            ..Default::default()
        };

        let payload = document_payload(&options);
        assert_eq!(payload["useChartRecognition"], true);
        assert_eq!(payload["layoutShapeMode"], "poly");
        assert_eq!(payload["promptLabel"], "table");
        assert_eq!(payload["temperature"], 0.2);
        assert_eq!(
            payload["markdownIgnoreLabels"],
            json!(["header", "header_image", "footer_image"])
        );
    }

    #[test]
    fn map_jsonl_pages_to_requested_zips_pages_with_originals() {
        let pages = vec![
            json!({ "result": { "layoutParsingResults": [
                { "markdown": { "text": "a" }, "block_bbox": [0, 0, 10, 10] }
            ]}}),
            json!({ "result": { "layoutParsingResults": [
                { "markdown": { "text": "b" }, "block_bbox": [0, 0, 20, 20] }
            ]}}),
            json!({ "result": { "layoutParsingResults": [
                { "markdown": { "text": "c" }, "block_bbox": [0, 0, 30, 30] }
            ]}}),
        ];
        let mapped = map_jsonl_pages_to_requested(pages, &[1, 5, 8]).unwrap();
        assert_eq!(mapped.len(), 3);
        assert_eq!(mapped[0].page, 1);
        assert_eq!(mapped[0].text, "a");
        assert_eq!(mapped[1].page, 5);
        assert_eq!(mapped[1].text, "b");
        assert_eq!(mapped[1].layout.as_ref().unwrap().index, 5);
        assert_eq!(mapped[1].layout.as_ref().unwrap().blocks.len(), 1);
        assert_eq!(mapped[2].page, 8);
        assert_eq!(mapped[2].text, "c");
    }

    #[test]
    fn map_jsonl_pages_to_requested_errors_on_count_mismatch() {
        // Paddle's JSONL rows carry no page identifier, so a row count that
        // doesn't match the request could mean a dropped row anywhere in
        // the list — not necessarily the tail. Zipping positionally anyway
        // would risk silently attaching page N's text to page N-1's slot.
        // Failing loudly (surfaced by the caller as one failed row per
        // requested page) is safer than a plausible-looking wrong answer.
        let pages = vec![json!({ "result": { "layoutParsingResults": [
            { "markdown": { "text": "only" }, "block_bbox": [0, 0, 10, 10] }
        ]}})];
        let err = map_jsonl_pages_to_requested(pages, &[1, 2, 3]).unwrap_err();
        assert!(!err.is_retryable());
    }

    #[tokio::test]
    async fn happy_path_submits_polls_and_maps_pages() {
        let server = MockServer::start().await;
        let base = server.uri();
        let json_url = format!("{base}/doc-result.jsonl");

        Mock::given(method("POST"))
            .and(path("/api/v2/ocr/jobs"))
            .and(header("Authorization", "Bearer tk"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0, "data": { "jobId": "doc-job-1" }
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/ocr/jobs/doc-job-1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "data": {
                    "state": "done",
                    "resultUrl": { "jsonUrl": json_url.clone() },
                    "extractProgress": { "extractedPages": 3, "totalPages": 3 }
                }
            })))
            .mount(&server)
            .await;
        let jsonl = [
            json!({ "result": { "layoutParsingResults": [
                { "markdown": { "text": "page A body" } }
            ]}}),
            json!({ "result": { "layoutParsingResults": [
                { "markdown": { "text": "page B body" } },
                { "markdown": { "text": "" } },
                { "markdown": { "text": "page B footer" } }
            ]}}),
            json!({ "result": { "layoutParsingResults": [
                { "markdown": { "text": "page C body" } }
            ]}}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n");
        Mock::given(method("GET"))
            .and(path("/doc-result.jsonl"))
            .respond_with(ResponseTemplate::new(200).set_body_string(jsonl))
            .mount(&server)
            .await;

        let pdf = write_temp_pdf(b"%PDF-1.4 test");
        let cancel = never_cancelled();
        let mut events: Vec<(u32, u32)> = Vec::new();
        let mut on_progress = |done: u32, total: u32| {
            events.push((done, total));
        };

        let out = recognize_document(
            &reqwest::Client::new(),
            &format!("{base}/api/v2/ocr/jobs"),
            "tk",
            "PaddleOCR-VL-1.6",
            pdf.path().to_path_buf(),
            "application/pdf",
            "x.pdf",
            Some("1-2,5".to_string()),
            default_payload(),
            vec![1, 2, 5],
            FAST_POLL,
            POLL_CAP,
            &cancel,
            &mut on_progress,
        )
        .await
        .unwrap();

        assert_eq!(out.len(), 3);
        assert_eq!(out[0].page, 1);
        assert_eq!(out[0].text, "page A body");
        assert_eq!(out[1].page, 2);
        assert_eq!(out[1].text, "page B body\npage B footer");
        assert_eq!(out[2].page, 5);
        assert_eq!(out[2].text, "page C body");
        assert!(events.last() == Some(&(3, 3)));
    }

    #[tokio::test]
    async fn cancellation_short_circuits_poll() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/v2/ocr/jobs"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0, "data": { "jobId": "stuck-doc" }
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/ocr/jobs/stuck-doc"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0, "data": { "state": "pending" }
            })))
            .mount(&server)
            .await;

        let pdf = write_temp_pdf(b"%PDF-1.4");
        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            cancel_clone.cancel();
        });
        let mut on_progress = |_: u32, _: u32| {};
        let started = Instant::now();
        let err = recognize_document(
            &reqwest::Client::new(),
            &format!("{}/api/v2/ocr/jobs", server.uri()),
            "tk",
            "PaddleOCR-VL-1.6",
            pdf.path().to_path_buf(),
            "application/pdf",
            "x.pdf",
            None,
            default_payload(),
            vec![1],
            Duration::from_secs(5),
            Duration::from_secs(30),
            &cancel,
            &mut on_progress,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Cancelled(_)));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn submit_api_code_10010_with_missing_data_is_retryable() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/v2/ocr/jobs"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 10010, "msg": "任务提交队列已满"
            })))
            .mount(&server)
            .await;
        let pdf = write_temp_pdf(b"%PDF-1.4");
        let cancel = never_cancelled();
        let mut on_progress = |_: u32, _: u32| {};
        let err = recognize_document(
            &reqwest::Client::new(),
            &format!("{}/api/v2/ocr/jobs", server.uri()),
            "tk",
            "",
            pdf.path().to_path_buf(),
            "application/pdf",
            "x.pdf",
            None,
            default_payload(),
            vec![1],
            FAST_POLL,
            POLL_CAP,
            &cancel,
            &mut on_progress,
        )
        .await
        .unwrap_err();
        assert!(err.is_retryable());
        match err {
            AppError::Ocr { message, .. } => assert!(message.contains("code 10010")),
            other => panic!("expected Ocr, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn recognize_document_with_retry_recovers_from_transient_10010() {
        let server = MockServer::start().await;
        let base = server.uri();
        let json_url = format!("{base}/recovered.jsonl");

        Mock::given(method("POST"))
            .and(path("/api/v2/ocr/jobs"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 10010, "msg": "queue full"
            })))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/v2/ocr/jobs"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0, "data": { "jobId": "doc-retry-ok" }
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/ocr/jobs/doc-retry-ok"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "data": { "state": "done", "resultUrl": { "jsonUrl": json_url } }
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/recovered.jsonl"))
            .respond_with(ResponseTemplate::new(200).set_body_string(
                json!({ "result": { "layoutParsingResults": [{ "markdown": { "text": "ok" } }] } }).to_string(),
            ))
            .mount(&server)
            .await;

        let pdf = write_temp_pdf(b"%PDF-1.4");
        let cancel = never_cancelled();
        let mut on_progress = |_: u32, _: u32| {};
        let pages = recognize_document_with_retry(
            &reqwest::Client::new(),
            &format!("{base}/api/v2/ocr/jobs"),
            "tk",
            "",
            pdf.path().to_path_buf(),
            "application/pdf",
            "x.pdf",
            None,
            default_payload(),
            vec![1],
            FAST_POLL,
            POLL_CAP,
            &cancel,
            &mut on_progress,
        )
        .await
        .unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].text, "ok");
    }

    #[tokio::test]
    async fn cancellation_short_circuits_in_flight_submit() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/v2/ocr/jobs"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_secs(30))
                    .set_body_json(json!({ "code": 0, "data": { "jobId": "late" } })),
            )
            .mount(&server)
            .await;

        let pdf = write_temp_pdf(b"%PDF-1.4");
        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel_clone.cancel();
        });
        let mut on_progress = |_: u32, _: u32| {};
        let started = Instant::now();
        let err = recognize_document(
            &reqwest::Client::new(),
            &format!("{}/api/v2/ocr/jobs", server.uri()),
            "tk",
            "",
            pdf.path().to_path_buf(),
            "application/pdf",
            "x.pdf",
            None,
            default_payload(),
            vec![1],
            FAST_POLL,
            POLL_CAP,
            &cancel,
            &mut on_progress,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Cancelled(_)));
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
