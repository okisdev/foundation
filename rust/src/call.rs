//! Anything that waits for an answer from outside the process.

#[cfg(unix)]
use std::{io, path::Path};
use std::{
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

#[cfg(unix)]
use tokio::net::UnixStream;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    net::{TcpStream, ToSocketAddrs},
    time::{Instant, sleep, timeout_at},
};

#[cfg(feature = "download")]
pub use crate::download::download;
use crate::{
    Failure, Kind, backoff,
    lines::{Partial, Silence},
};

const LONGEST_WAIT: Duration = Duration::from_secs(5);
/// However long a peer wants to be left alone, it is asked again after this.
pub(crate) const LONGEST_NAMED_WAIT: Duration = Duration::from_secs(86_400);
const FAR_AWAY: Duration = Duration::from_secs(86_400 * 365 * 30);

/// One call to a peer, with the deadline for all of it.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Call, Failure, call};
/// # use tokio::io::AsyncWriteExt;
/// # async fn status() -> Result<Vec<u8>, Failure> {
/// Call::to("daemon", Duration::from_secs(2))
///     .repeatable(3)
///     .run(|attempt| async move {
///         let mut stream = attempt.unix("/run/app.sock").await?;
///         stream.write_all(b"status\n").await?;
///         call::read(&mut stream, 64 * 1024).await
///     })
///     .await
/// # }
/// ```
///
/// Dropping the future is how a caller goes away. The work inside ends with it.
#[derive(Clone, Debug)]
#[must_use = "a call does nothing until it runs"]
pub struct Call {
    peer: String,
    within: Duration,
    pace: Option<Pace>,
}

impl Call {
    /// A call to `peer`, a name a person knows, that ends `within` this time whatever happens.
    pub fn to(peer: impl Into<String>, within: Duration) -> Self {
        Self {
            peer: peer.into(),
            within,
            pace: None,
        }
    }

    /// Shares a wait that the peer names with every other call of this pace.
    pub fn pace(mut self, pace: &Pace) -> Self {
        self.pace = Some(pace.clone());
        self
    }

    /// Says that the call is safe to try this many times in all. Only a failure that can pass is tried again.
    pub fn repeatable(self, attempts: u32) -> Repeatable {
        Repeatable {
            call: self,
            attempts,
        }
    }

    /// Runs the operation once, until it answers, fails, or meets the deadline.
    pub async fn run<T, F, O>(self, operation: F) -> Result<T, Failure>
    where
        F: FnOnce(Attempt) -> O,
        O: Future<Output = Result<T, Failure>>,
    {
        let deadline = self.deadline();
        if let Err(failure) = self.turn(deadline).await {
            return Err(failure.by(&self.peer, 0));
        }
        self.attempt(1, deadline, operation)
            .await
            .map_err(|failure| failure.by(&self.peer, 1))
    }

    /// Waits for as long as the peer wants to be left alone, or fails at once when that is past the deadline.
    async fn turn(&self, deadline: Instant) -> Result<(), Failure> {
        let Some(pace) = &self.pace else {
            return Ok(());
        };
        while let Some((wait, failure)) = pace.held() {
            // Not all at the same moment.
            let wait = wait + backoff::wait(1, LONGEST_WAIT);
            if wait >= deadline.saturating_duration_since(Instant::now()) {
                return Err(failure);
            }
            sleep(wait).await;
        }
        Ok(())
    }

    fn deadline(&self) -> Instant {
        let now = Instant::now();
        now.checked_add(self.within)
            .unwrap_or_else(|| now + FAR_AWAY)
    }

    async fn attempt<T, O>(
        &self,
        number: u32,
        deadline: Instant,
        operation: impl FnOnce(Attempt) -> O,
    ) -> Result<T, Failure>
    where
        O: Future<Output = Result<T, Failure>>,
    {
        let attempt = Attempt {
            number,
            within: self.within,
            deadline,
        };
        let answer = attempt.in_time(operation(attempt)).await?;
        if let (Some(pace), Err(failure)) = (&self.pace, &answer) {
            pace.note(&self.peer, failure);
        }
        let answer = answer?;
        // An operation that blocked its thread came back before the timer was looked at.
        if Instant::now() > deadline {
            return Err(attempt.late());
        }
        Ok(answer)
    }
}

/// What several calls to one peer share: a wait that it names holds for all of them, those that begin later too.
///
/// Two accounts at one service each have their own. Its clones are the same one.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Call, Failure, call::Pace};
/// # async fn ask() -> Result<(), Failure> { Ok(()) }
/// # async fn example() -> Result<(), Failure> {
/// let pace = Pace::default();
/// Call::to("registry", Duration::from_secs(5)).pace(&pace).run(|_| ask()).await
/// # }
/// ```
#[derive(Clone, Debug, Default)]
pub struct Pace(Arc<Mutex<Option<(Instant, Failure)>>>);

impl Pace {
    /// Remembers a wait that a peer named, unless it named a longer one.
    fn note(&self, peer: &str, failure: &Failure) {
        // A call further in has a peer of its own.
        let is_mine = failure.peer.is_empty() || failure.peer == peer;
        let wait = failure.retry_after.filter(|wait| !wait.is_zero());
        let (true, Kind::Unavailable, Some(wait)) = (is_mine, failure.kind, wait) else {
            return;
        };
        let until = Instant::now() + wait.min(LONGEST_NAMED_WAIT);
        let mut held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if held.as_ref().is_none_or(|(before, _)| *before < until) {
            *held = Some((until, failure.clone()));
        }
    }

    /// How long the peer still wants to be left alone, and in which words.
    fn held(&self) -> Option<(Duration, Failure)> {
        let mut held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (until, failure) = held.clone()?;
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            *held = None;
            return None;
        }
        Some((left, failure.retry_after(left)))
    }
}

/// A [`Call`] that is safe to make more than once. An operation that uses something up does not fit in here.
#[derive(Clone, Debug)]
#[must_use = "a call does nothing until it runs"]
pub struct Repeatable {
    call: Call,
    attempts: u32,
}

impl Repeatable {
    /// Runs the operation until it answers, fails for good, or meets the deadline.
    pub async fn run<T, F, O>(self, mut operation: F) -> Result<T, Failure>
    where
        F: FnMut(Attempt) -> O,
        O: Future<Output = Result<T, Failure>>,
    {
        let Self { call, attempts } = self;
        let deadline = call.deadline();
        let mut last: Option<Failure> = None;
        let mut number = 1;
        loop {
            if let Err(failure) = call.turn(deadline).await {
                return Err(failure.by(&call.peer, number - 1));
            }
            let mut failure = match call.attempt(number, deadline, &mut operation).await {
                Ok(answer) => return Ok(answer),
                Err(failure) => failure,
            };
            let over = failure.kind == Kind::Timeout && Instant::now() >= deadline;
            if let (true, Some(last)) = (over, last) {
                let reason = format!("{}, and before that: {}", failure.reason, last.reason);
                failure = failure.because(reason);
            }
            let wait =
                backoff::wait(number, LONGEST_WAIT).max(failure.retry_after.unwrap_or_default());
            let left = deadline.saturating_duration_since(Instant::now());
            if failure.kind != Kind::Unavailable || number >= attempts || wait >= left {
                return Err(failure.by(&call.peer, number));
            }
            sleep(wait).await;
            // A busy runtime can wake up late.
            if Instant::now() >= deadline {
                return Err(failure.by(&call.peer, number));
            }
            last = Some(failure);
            number += 1;
        }
    }
}

/// One attempt of a [`Call`]. Connections are opened through it, so that none exists without a deadline.
#[derive(Clone, Copy, Debug)]
pub struct Attempt {
    number: u32,
    within: Duration,
    deadline: Instant,
}

impl Attempt {
    /// Which attempt this is, starting at 1.
    pub fn number(&self) -> u32 {
        self.number
    }

    /// The time left for this attempt and every later one, for a peer that wants to be told.
    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    /// Connects to a local socket. A socket that does not exist yet counts as unavailable.
    #[cfg(unix)]
    #[expect(clippy::disallowed_methods, reason = "this is the way through")]
    pub async fn unix(&self, path: impl AsRef<Path>) -> Result<UnixStream, Failure> {
        let stream = self.in_time(UnixStream::connect(path)).await?;
        stream.map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => Failure::unavailable("it is not running"),
            _ => error.into(),
        })
    }

    /// Connects over the network. The system looks a name up, and it finishes that even when nobody waits for it any more.
    #[expect(clippy::disallowed_methods, reason = "this is the way through")]
    pub async fn tcp(&self, address: impl ToSocketAddrs) -> Result<TcpStream, Failure> {
        Ok(self.in_time(TcpStream::connect(address)).await??)
    }

    /// Keeps the deadline, for an attempt that is used outside its call too.
    async fn in_time<O: Future>(&self, operation: O) -> Result<O::Output, Failure> {
        timeout_at(self.deadline, operation)
            .await
            .map_err(|_| self.late())
    }

    fn late(&self) -> Failure {
        let reason = format!("no answer within {} ms", self.within.as_millis());
        Failure::new(Kind::Timeout, reason)
    }
}

/// Reads an answer to its end, and stops with a failure once it passes `limit` bytes.
#[expect(clippy::disallowed_methods, reason = "this is the way through")]
pub async fn read(reader: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>, Failure> {
    let mut answer = Vec::new();
    let most = u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1);
    reader.take(most).read_to_end(&mut answer).await?;
    if answer.len() > limit {
        return Err(too_large("answer", limit));
    }
    Ok(answer)
}

/// Follows the lines of something that never has to end, for as long as somebody reads.
///
/// `peer` names the other side in words a person knows, `quiet` is the longest silence while somebody waits for a line, and `limit` the longest line in bytes. [`Duration::MAX`] lets it be silent for ever, so that only its reader ends it.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Failure, call};
/// # async fn follow(body: impl tokio::io::AsyncRead + Unpin) -> Result<(), Failure> {
/// let mut lines = call::lines("events", body, Duration::from_secs(60), 64 * 1024);
/// while let Some(line) = lines.next().await? {
///     println!("{line}");
/// }
/// # Ok(())
/// # }
/// ```
pub fn lines<R: AsyncRead + Unpin>(
    peer: impl Into<String>,
    reader: R,
    quiet: Duration,
    limit: usize,
) -> Lines<R> {
    Lines {
        peer: peer.into(),
        reader: Some(reader),
        limit,
        silence: Silence::new(quiet),
        kept: Partial::default(),
        chunk: vec![0; 8192],
    }
}

/// Lines that arrive, from [`lines`]. Dropping them closes the reader.
#[derive(Debug)]
#[must_use = "nothing arrives until somebody asks for the next line"]
pub struct Lines<R> {
    peer: String,
    /// Nothing once it is over.
    reader: Option<R>,
    limit: usize,
    silence: Silence,
    kept: Partial,
    chunk: Vec<u8>,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    /// The next line without its line break, or nothing at the end. Bytes that are no text are replaced.
    ///
    /// Dropping the future loses nothing, and the silence goes on with the next one.
    pub async fn next(&mut self) -> Result<Option<String>, Failure> {
        let next = self.advance().await;
        if next.is_err() {
            self.reader = None;
            self.kept = Partial::default();
        }
        next.map_err(|failure| failure.by(&self.peer, 1))
    }

    async fn advance(&mut self) -> Result<Option<String>, Failure> {
        loop {
            let line = self.kept.line("line", self.limit, self.reader.is_none())?;
            let (None, Some(reader)) = (&line, &mut self.reader) else {
                return Ok(line);
            };
            match self.silence.wait(reader.read(&mut self.chunk)).await?? {
                0 => self.reader = None,
                count => self.kept.add(&self.chunk[..count]),
            }
        }
    }
}

pub(crate) fn too_large(what: &str, limit: usize) -> Failure {
    let reason = format!("the {what} is larger than {limit} bytes");
    Failure::new(Kind::TooLarge, reason)
}

#[cfg(test)]
mod tests {
    use std::future::pending;

    use super::*;

    /// A connection that hangs is not a peer that is away.
    #[tokio::test(start_paused = true)]
    async fn an_attempt_outside_its_call_ends_with_a_timeout() {
        let within = Duration::from_secs(1);
        let call = Call::to("peer", within);
        let attempt = call.run(async |attempt| Ok(attempt)).await.unwrap();
        let failure = attempt.in_time(pending::<()>()).await.unwrap_err();
        assert_eq!(failure.kind, Kind::Timeout);
        assert_eq!(failure.reason, "no answer within 1000 ms");
    }
}
