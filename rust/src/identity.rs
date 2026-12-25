//! How a program knows who or what it is dealing with.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Whether a thing that is seen now is the one that is remembered.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[must_use = "`Unsure` is not `Same`"]
pub enum Match {
    /// It is the same one.
    Same,
    /// It is another one.
    Different,
    /// It looks the same, and nothing about it is unique. Ask again.
    Unsure,
}

/// Everything that tells one thing apart from another.
///
/// It has no `==`, because two things without a unique part can look equal and not be the same.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    parts: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unique: Option<String>,
}

impl Identity {
    /// The parts that describe it, such as a port and a model, and the one that is unique, such as a serial number, when it has one.
    pub fn new<K: Into<String>, V: Into<String>>(
        parts: impl IntoIterator<Item = (K, V)>,
        unique: Option<String>,
    ) -> Self {
        Self {
            parts: parts
                .into_iter()
                .map(|(name, value)| (name.into(), value.into()))
                .collect(),
            unique: unique.filter(|unique| !unique.is_empty()),
        }
    }

    /// Compares what is remembered with what is seen.
    pub fn compare(&self, seen: &Self) -> Match {
        if self.parts != seen.parts {
            return Match::Different;
        }
        // Stored data does not come through `new`.
        let known = |unique: &Option<String>| unique.clone().filter(|unique| !unique.is_empty());
        match (known(&self.unique), known(&seen.unique)) {
            (Some(remembered), Some(seen)) if remembered == seen => Match::Same,
            (Some(_), Some(_)) => Match::Different,
            _ => Match::Unsure,
        }
    }
}

#[cfg(all(feature = "async", unix))]
pub use caller::{Caller, accept, me};

#[cfg(all(feature = "async", unix))]
mod caller {
    use tokio::net::{UnixListener, UnixStream};

    use crate::Failure;

    /// The process at the other end of a local socket, as the operating system reports it.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct Caller {
        user: u32,
        process: Option<i32>,
    }

    impl Caller {
        /// Asks the system who is at the other end.
        pub fn of(stream: &UnixStream) -> Result<Self, Failure> {
            let credentials = stream.peer_cred()?;
            Ok(Self {
                user: credentials.uid(),
                process: credentials.pid(),
            })
        }

        /// The user it runs as.
        pub fn user(&self) -> u32 {
            self.user
        }

        /// Its process, when the system knows it. For a log, because the number can be reused.
        pub fn process(&self) -> Option<i32> {
            self.process
        }

        /// Refuses everyone but this user.
        pub fn must_be(&self, owner: u32) -> Result<(), Failure> {
            if self.user == owner {
                Ok(())
            } else {
                Err(Failure::refused(format!(
                    "user {} is not user {owner}, who owns this service",
                    self.user
                )))
            }
        }
    }

    /// Takes the next connection of the user who owns the service, usually [`me`].
    ///
    /// The connection of another user, or of one that left before the system could say who it was, is closed and reported as `refused`, and the service goes on accepting. Any other failure means that the listener itself is in trouble.
    #[expect(clippy::disallowed_methods, reason = "this is the way through")]
    pub async fn accept(listener: &UnixListener, owner: u32) -> Result<UnixStream, Failure> {
        let (stream, _) = listener.accept().await?;
        // One that has left already is no trouble of the listener either.
        let caller = Caller::of(&stream).map_err(|failure| {
            Failure::refused(format!("nobody knows who called: {}", failure.reason))
        })?;
        caller.must_be(owner)?;
        Ok(stream)
    }

    /// The user this process runs as.
    #[expect(unsafe_code, reason = "the standard library does not offer it")]
    pub fn me() -> u32 {
        // SAFETY: `geteuid` takes nothing, touches no memory, and cannot fail.
        unsafe { libc::geteuid() }
    }

    #[cfg(test)]
    mod tests {
        use serde::Deserialize;

        use super::Caller;
        use crate::Kind;

        #[derive(Deserialize)]
        struct Case {
            id: String,
            owner: u32,
            caller: u32,
            expect: String,
        }

        /// Runs `identity.caller` of the standard. It is here because nothing outside can make up a caller.
        #[test]
        fn callers() {
            let file = include_str!("../../standard/identity.json");
            let mut groups: serde_json::Value = serde_json::from_str(file).unwrap();
            let cases: Vec<Case> = serde_json::from_value(groups["caller"].take()).unwrap();
            assert!(!cases.is_empty());
            for case in cases {
                let caller = Caller {
                    user: case.caller,
                    process: None,
                };
                let answer = match caller.must_be(case.owner) {
                    Ok(()) => "admitted",
                    Err(failure) if failure.kind == Kind::Refused => "refused",
                    Err(_) => "failed",
                };
                assert_eq!(answer, case.expect, "{}", case.id);
            }
        }
    }
}
