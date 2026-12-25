use std::time::Duration;

use tokio::time::{Instant, timeout};

use crate::{Failure, Kind, call::too_large};

/// How long somebody has waited since the other side last said something, whatever became of the waits.
#[derive(Debug)]
pub(crate) struct Silence {
    quiet: Duration,
    waited: Duration,
}

impl Silence {
    pub(crate) fn new(quiet: Duration) -> Self {
        Self {
            quiet,
            waited: Duration::ZERO,
        }
    }

    /// Waits for something, and fails once the silence is longer than allowed. One that is given up counts towards the next.
    pub(crate) async fn wait<T>(&mut self, next: impl Future<Output = T>) -> Result<T, Failure> {
        let left = self.quiet.saturating_sub(self.waited);
        let answer = {
            let _waiting = Waiting(Instant::now(), &mut self.waited);
            timeout(left, next).await
        };
        let answer = answer.map_err(|_| {
            let reason = format!("it was silent for {} ms", self.quiet.as_millis());
            Failure::new(Kind::Timeout, reason)
        })?;
        self.waited = Duration::ZERO;
        Ok(answer)
    }
}

/// Counts the time of a wait, also of one that is given up.
struct Waiting<'a>(Instant, &'a mut Duration);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        *self.1 += self.0.elapsed();
    }
}

/// Bytes that have not been handed on as lines yet.
#[derive(Debug, Default)]
pub(crate) struct Partial {
    bytes: Vec<u8>,
    /// Everything before this was handed on.
    start: usize,
    /// There is no line break between the start and this.
    searched: usize,
}

impl Partial {
    pub(crate) fn add(&mut self, chunk: &[u8]) {
        self.bytes.drain(..self.start);
        self.searched -= self.start;
        self.start = 0;
        self.bytes.extend_from_slice(chunk);
    }

    /// Takes the next line, or in the end what is left without a line break. `what` names it for the failure when it is longer than `limit`.
    pub(crate) fn line(
        &mut self,
        what: &str,
        limit: usize,
        is_over: bool,
    ) -> Result<Option<String>, Failure> {
        let found = self.bytes[self.searched..]
            .iter()
            .position(|byte| *byte == b'\n');
        let end = found.map_or(self.bytes.len(), |found| self.searched + found);
        let line = &self.bytes[self.start..end];
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.len() > limit {
            return Err(too_large(what, limit));
        }
        if found.is_none() && !(is_over && self.start < end) {
            self.searched = end;
            return Ok(None);
        }
        let line = String::from_utf8_lossy(line).into_owned();
        self.start = (end + 1).min(self.bytes.len());
        self.searched = self.start;
        Ok(Some(line))
    }
}
