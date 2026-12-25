#[cfg(feature = "async")]
use std::{
    hash::{BuildHasher, RandomState},
    time::Duration,
};

use serde::{Deserialize, Serialize};
#[cfg(feature = "async")]
use tokio::{sync::watch, time::timeout};

use crate::Failure;

/// What a person sees of something that takes time or can fail. Match on it without a `_` arm.
///
/// Its JSON is the same in every implementation of the standard, so a service can send it to any client. Times are milliseconds since 1970.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum View<T> {
    /// It is turned off or not supported here.
    Off {
        /// Why, and how to turn it on.
        reason: String,
    },
    /// It is on its way.
    Loading {
        /// When it counts as failed.
        until: u64,
    },
    /// The value.
    Ready {
        /// The value.
        value: T,
    },
    /// The last value, which could not be renewed.
    Stale {
        /// The last value.
        value: T,
        /// Why it is not newer.
        reason: String,
    },
    /// There is nothing to show.
    Failed {
        /// What went wrong.
        reason: String,
    },
}

impl<T> View<T> {
    /// Turned off, for this reason.
    pub fn off(reason: impl Into<String>) -> Self {
        Self::Off {
            reason: reason.into(),
        }
    }

    /// Turned on, with this long to load.
    pub fn on(self, until: u64) -> Self {
        match self {
            Self::Off { .. } => Self::Loading { until },
            view => view.load(until),
        }
    }

    /// Someone asks for the value. What is shown already stays, and so does an earlier end.
    pub fn load(self, until: u64) -> Self {
        match self {
            Self::Failed { .. } => Self::Loading { until },
            view => view,
        }
    }

    /// The answer arrives. A failure keeps the last value, unless it says that this person may not see it, see [`Failure::denied`].
    pub fn settle(self, answer: Result<T, Failure>) -> Self {
        match (self, answer) {
            (Self::Off { reason }, _) => Self::Off { reason },
            (_, Ok(value)) => Self::Ready { value },
            (Self::Ready { value } | Self::Stale { value, .. }, Err(failure))
                if !failure.is_denied() =>
            {
                Self::Stale {
                    value,
                    reason: failure.to_string(),
                }
            }
            (_, Err(failure)) => Self::Failed {
                reason: failure.to_string(),
            },
        }
    }

    /// Time passes. Loading that took too long becomes a failure.
    pub fn at(self, now: u64) -> Self {
        match self {
            Self::Loading { until } if now >= until => Self::Failed {
                reason: "no answer in time".to_owned(),
            },
            view => view,
        }
    }
}

/// A value that changes, for a window or a client in another program to follow.
///
/// A follower asks with the number it has seen last, again and again, and never misses what is true now.
#[cfg(feature = "async")]
#[derive(Debug)]
pub struct Latest<T>(watch::Sender<Numbered<T>>);

/// A value with its number. The number means nothing but "another one".
#[cfg(feature = "async")]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Numbered<T> {
    /// What to ask with next time.
    pub number: u64,
    /// The newest value.
    pub value: T,
}

#[cfg(feature = "async")]
impl<T: Clone + PartialEq> Latest<T> {
    /// Begins with this value, at a random number.
    pub fn new(value: T) -> Self {
        // JavaScript counts exactly up to 53 bits, and this leaves room to count on.
        let number = RandomState::new().hash_one(0) >> 12;
        Self(watch::Sender::new(Numbered { number, value }))
    }

    /// Changes the value. An equal one is no news.
    pub fn set(&self, value: T) {
        self.0.send_if_modified(|now| {
            let news = now.value != value;
            if news {
                *now = Numbered {
                    number: now.number + 1,
                    value,
                };
            }
            news
        });
    }

    /// The newest value: at once when it is not the one that was `seen`, and otherwise when it changes or after this long.
    pub async fn after(&self, seen: Option<u64>, within: Duration) -> Numbered<T> {
        let mut now = self.0.subscribe();
        let _ = timeout(within, now.wait_for(|now| Some(now.number) != seen)).await;
        now.borrow().clone()
    }
}
