//! Anything that waits for an answer from outside the process.

use std::{io, path::Path, time::Duration};

use tokio::{
    io::{AsyncRead, AsyncReadExt},
    net::{TcpStream, ToSocketAddrs, UnixStream},
    time::{Instant, sleep, timeout_at},
};

use crate::{Failure, Kind, backoff};

const LONGEST_WAIT: Duration = Duration::from_secs(5);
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
}

impl Call {
    /// A call to `peer`, a name a person knows, that ends `within` this time whatever happens.
    pub fn to(peer: impl Into<String>, within: Duration) -> Self {
        Self {
            peer: peer.into(),
            within,
        }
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
        self.attempt(1, self.deadline(), operation)
            .await
            .map_err(|failure| failure.by(&self.peer, 1))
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
        let answer = attempt.in_time(operation(attempt)).await??;
        // An operation that blocked its thread came back before the timer was looked at.
        if Instant::now() > deadline {
            return Err(attempt.late());
        }
        Ok(answer)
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
        return Err(Failure::new(
            Kind::TooLarge,
            format!("the answer is larger than {limit} bytes"),
        ));
    }
    Ok(answer)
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
