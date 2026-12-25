use std::{fmt, io, time::Duration};

use serde::{Deserialize, Serialize};

pub(crate) const LONGEST_REASON: usize = 2000;

/// What went wrong, as one of six kinds that every implementation of the standard shares.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// The deadline came first.
    Timeout,
    /// The peer could not be reached, or said to come back later. The only kind that can pass by itself.
    Unavailable,
    /// The peer answered, and the answer is no.
    Refused,
    /// The answer passed the size the caller allowed.
    TooLarge,
    /// The answer arrived and makes no sense.
    Broken,
    /// The caller stopped it.
    Cancelled,
}

/// A failure that says who failed and why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Failure {
    /// What went wrong.
    pub kind: Kind,
    /// The other side, in words a person knows. A [`Call`](crate::Call) fills it in.
    pub peer: String,
    /// The peer's own words, cut at 2,000 characters.
    pub reason: String,
    /// How often the call was tried.
    pub attempts: u32,
    #[serde(skip)]
    pub(crate) retry_after: Option<Duration>,
    #[serde(skip)]
    mark: Option<Mark>,
}

/// What a kind does not tell. It stays in this process, because the JSON of a failure has no room for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mark {
    Denied,
    Busy,
    /// Nobody chose its words for others to read.
    Raw,
}

impl Failure {
    /// A failure of this kind, for this reason.
    pub fn new(kind: Kind, reason: impl Into<String>) -> Self {
        Self {
            kind,
            peer: String::new(),
            reason: String::new(),
            attempts: 0,
            retry_after: None,
            mark: None,
        }
        .because(reason)
    }

    /// Gives it another reason, cut like the first.
    pub(crate) fn because(mut self, reason: impl Into<String>) -> Self {
        self.reason = reason.into();
        if let Some((end, _)) = self.reason.char_indices().nth(LONGEST_REASON) {
            self.reason.truncate(end);
        }
        self
    }

    /// The peer could not be reached, or said to come back later.
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self::new(Kind::Unavailable, reason)
    }

    /// The peer said no.
    pub fn refused(reason: impl Into<String>) -> Self {
        Self::new(Kind::Refused, reason)
    }

    /// The peer said no because of who asked. A [`View`](crate::View) does not go on showing its value after that.
    pub fn denied(reason: impl Into<String>) -> Self {
        Self {
            mark: Some(Mark::Denied),
            ..Self::refused(reason)
        }
    }

    /// Whether it was refused because of who asked. A failure that came from another process does not know.
    pub fn is_denied(&self) -> bool {
        self.mark == Some(Mark::Denied)
    }

    /// The caller asked too often, and may come back after this long.
    pub fn busy(reason: impl Into<String>, wait: Duration) -> Self {
        Self {
            mark: Some(Mark::Busy),
            ..Self::unavailable(reason).retry_after(wait)
        }
    }

    /// Whether the caller asked too often. A failure that came from another process does not know.
    pub fn is_busy(&self) -> bool {
        self.mark == Some(Mark::Busy)
    }

    /// Marks it as one that says so about the person, for one that came from another process.
    #[cfg(feature = "async")]
    pub(crate) fn marked_denied(mut self) -> Self {
        self.mark = Some(Mark::Denied);
        self
    }

    /// Whether it is an error of the system, whose words may tell too much.
    #[cfg(feature = "async")]
    pub(crate) fn is_raw(&self) -> bool {
        self.mark == Some(Mark::Raw)
    }

    /// The peer's answer makes no sense.
    pub fn broken(reason: impl Into<String>) -> Self {
        Self::new(Kind::Broken, reason)
    }

    /// The peer named the least time to wait before trying again.
    pub fn retry_after(mut self, wait: Duration) -> Self {
        self.retry_after = Some(wait);
        self
    }

    /// The least time to wait before trying again, when the peer named one.
    pub fn named_wait(&self) -> Option<Duration> {
        self.retry_after
    }

    /// What is left of it once it was stored.
    #[cfg(feature = "async")]
    pub(crate) fn stored(self) -> Self {
        Self {
            retry_after: None,
            mark: None,
            ..self
        }
    }

    /// Names the peer, unless a call further in already did.
    pub(crate) fn by(mut self, peer: &str, attempts: u32) -> Self {
        if self.peer.is_empty() {
            self.peer = peer.to_owned();
            self.attempts = attempts;
        }
        self
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.peer.is_empty() {
            out.write_str(&self.reason)
        } else {
            write!(out, "{}: {}", self.peer, self.reason)
        }
    }
}

impl std::error::Error for Failure {}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        let kind = match error.kind() {
            io::ErrorKind::NotFound
            | io::ErrorKind::PermissionDenied
            | io::ErrorKind::InvalidInput
            | io::ErrorKind::Unsupported => Kind::Refused,
            io::ErrorKind::InvalidData => Kind::Broken,
            _ => Kind::Unavailable,
        };
        Self {
            mark: Some(Mark::Raw),
            ..Self::new(kind, error.to_string())
        }
    }
}
