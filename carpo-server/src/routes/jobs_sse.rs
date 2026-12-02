use axum::{
    extract::State,
    response::sse::{Event, KeepAlive, Sse},
};
use futures::StreamExt;
use tokio_stream::wrappers::BroadcastStream;

use crate::app_state::ServerState;

pub async fn events(
    State(state): State<ServerState>,
) -> Sse<impl futures::Stream<Item = Result<Event, std::convert::Infallible>>> {
    let stream = BroadcastStream::new(state.core.events.subscribe()).filter_map(|event| async {
        match event {
            Ok(event) => Some(Ok(Event::default()
                .event(event.kind.as_sse_name())
                .data(event.payload.to_string()))),
            Err(tokio_stream::wrappers::errors::BroadcastStreamRecvError::Lagged(skipped)) => {
                tracing::warn!("job event stream lagged by {skipped} events");
                // Notify the client so it can reconcile in-flight jobs via
                // `GET /api/jobs/:id/result` instead of staying stuck on "running".
                Some(Ok(Event::default()
                    .event("lagged")
                    .data(format!("{{\"skipped\":{skipped}}}"))))
            }
        }
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}
