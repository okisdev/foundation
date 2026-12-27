use std::{
    fmt,
    hash::{BuildHasher, RandomState},
    io,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    code::{Code, Codes},
    log,
};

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

/// What a failure is about, when it needs another answer than the rest of its kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum About {
    /// This person may not see it, or do it.
    Denied,
    /// The caller asked too often.
    Busy,
}

/// A failure that says who failed and why. What to tell a person about it comes from [`meaning`](Self::meaning).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "Arrived")]
pub struct Failure {
    /// What went wrong.
    pub kind: Kind,
    /// The other side. A [`Call`](crate::Call) fills it in.
    pub peer: String,
    /// The peer's own words, cut at 2,000 characters. They are for the one who repairs the program.
    pub reason: String,
    /// How often the call was tried.
    pub attempts: u32,
    /// What decides the next step, beside the kind.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub about: Option<About>,
    /// What the app wants to tell a person about it.
    #[serde(flatten)]
    pub code: Option<Code>,
    /// The name under which the log of a service holds the whole of it, when this is only a part. A person can show it to the one who repairs the program.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip)]
    pub(crate) retry_after: Option<Duration>,
    /// Nobody chose its words for others to read.
    #[serde(skip)]
    raw: bool,
}

/// A failure as another program wrote it, which can have a newer version.
#[derive(Deserialize)]
struct Arrived {
    kind: Kind,
    peer: String,
    reason: String,
    attempts: u32,
    about: Option<Value>,
    code: Option<Value>,
    with: Option<Value>,
    id: Option<Value>,
}

impl From<Arrived> for Failure {
    fn from(arrived: Arrived) -> Self {
        let code = match arrived.code {
            Some(Value::String(name)) => Some(Code::arrived(name, arrived.with)),
            _ => None,
        };
        Self {
            peer: arrived.peer,
            attempts: arrived.attempts,
            about: arrived
                .about
                .and_then(|about| About::deserialize(about).ok()),
            code,
            id: arrived.id.and_then(|id| String::deserialize(id).ok()),
            ..Self::new(arrived.kind, arrived.reason)
        }
    }
}

/// What to tell a person about a failure. Match on it without a `_` arm.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Meaning<C> {
    /// One of the codes of the app.
    Code(C),
    /// This person may not see it, or do it.
    Denied,
    /// They asked too often.
    Busy,
    /// See [`Kind::Timeout`].
    Timeout,
    /// See [`Kind::Unavailable`].
    Unavailable,
    /// See [`Kind::Refused`].
    Refused,
    /// See [`Kind::TooLarge`].
    TooLarge,
    /// See [`Kind::Broken`].
    Broken,
    /// See [`Kind::Cancelled`].
    Cancelled,
}

impl Failure {
    /// A failure of this kind, for this reason.
    pub fn new(kind: Kind, reason: impl Into<String>) -> Self {
        Self {
            kind,
            peer: String::new(),
            reason: String::new(),
            attempts: 0,
            about: None,
            code: None,
            id: None,
            retry_after: None,
            raw: false,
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
            about: Some(About::Denied),
            ..Self::refused(reason)
        }
    }

    /// Whether it was refused because of who asked.
    pub fn is_denied(&self) -> bool {
        self.about == Some(About::Denied)
    }

    /// The caller asked too often, and may come back after this long.
    pub fn busy(reason: impl Into<String>, wait: Duration) -> Self {
        Self {
            about: Some(About::Busy),
            ..Self::unavailable(reason).retry_after(wait)
        }
    }

    /// Whether the caller asked too often.
    pub fn is_busy(&self) -> bool {
        self.about == Some(About::Busy)
    }

    /// Says what to tell a person about it, with one of the [`codes!`](crate::codes) of the app.
    pub fn coded(mut self, code: impl Codes) -> Self {
        self.code = Some(code.code());
        self
    }

    /// What to tell a person: the code when the app knows it, then what it is about, then the kind.
    pub fn meaning<C: Codes>(&self) -> Meaning<C> {
        if let Some(code) = self.code.as_ref().and_then(C::read) {
            return Meaning::Code(code);
        }
        match (self.about, self.kind) {
            (Some(About::Denied), _) => Meaning::Denied,
            (Some(About::Busy), _) => Meaning::Busy,
            (None, Kind::Timeout) => Meaning::Timeout,
            (None, Kind::Unavailable) => Meaning::Unavailable,
            (None, Kind::Refused) => Meaning::Refused,
            (None, Kind::TooLarge) => Meaning::TooLarge,
            (None, Kind::Broken) => Meaning::Broken,
            (None, Kind::Cancelled) => Meaning::Cancelled,
        }
    }

    /// What is left of it for somebody outside of this service. Use it before a [`View`](crate::View) that leaves the service takes the failure.
    ///
    /// A failure that names a peer is the failure of that peer, and an error of the system was not written for others. Of both only the kind is told.
    ///
    /// Whatever is held back goes to the [`log`](crate::log), under the `id` that the result has. So tell a failure once, and hand on what comes out of it: telling that again changes and records nothing.
    pub fn told(&self) -> Self {
        let is_ours = self.peer.is_empty() && !self.raw;
        let kind = match self.kind {
            Kind::Unavailable | Kind::Cancelled => self.kind,
            Kind::Timeout if !self.raw => self.kind,
            _ if is_ours => self.kind,
            _ => Kind::Broken,
        };
        let is_whole = match kind {
            Kind::Unavailable => self.is_busy(),
            Kind::Broken | Kind::Cancelled => false,
            Kind::Timeout | Kind::Refused | Kind::TooLarge => true,
        };
        let code = self.code.clone().filter(|_| is_ours);
        if is_ours && is_whole {
            return Self {
                about: self.about,
                code,
                id: self.id.clone(),
                ..Self::new(kind, self.reason.clone())
            };
        }
        let told = Self {
            code,
            ..Self::new(kind, "")
        };
        if kind == Kind::Cancelled {
            return told;
        }
        let id = self.id.clone().unwrap_or_else(new_id);
        let told = Self {
            id: Some(id.clone()),
            ..told
        };
        if *self != told {
            let begin = match self.kind {
                Kind::Timeout | Kind::Unavailable => log::warning,
                _ => log::error,
            };
            let whole = Self {
                id: Some(id),
                ..self.clone()
            };
            begin("service", "somebody was told less than this")
                .failure(&whole)
                .write();
        }
        told
    }

    /// Whether it is an error of the system, whose words may tell too much.
    #[cfg(feature = "async")]
    pub(crate) fn is_raw(&self) -> bool {
        self.raw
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
            raw: false,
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

/// Eight letters and digits, without those that are taken for one another.
fn new_id() -> String {
    const SIGNS: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let mut rest = RandomState::new().hash_one(0);
    let count = SIGNS.len() as u64;
    let mut sign = || {
        let sign = SIGNS[(rest % count) as usize];
        rest /= count;
        char::from(sign)
    };
    (0..8).map(|_| sign()).collect()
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
            raw: true,
            ..Self::new(kind, error.to_string())
        }
    }
}
