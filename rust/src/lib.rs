//! One type for each boundary of a program. None of them can be used without deciding how it fails.
//!
//! | Boundary | Start here |
//! | --- | --- |
//! | Failure | [`Failure`], and [`codes!`] for what a person hears |
//! | Call | [`Call`], and [`Program`] for a child process |
//! | Work | [`Work`], and [`work::queue`] between two pieces of it |
//! | Link | [`Link`], with a [`link::Side`] of the app |
//! | State | [`Store`], and [`Store::reconcile`] to make it true |
//! | Delivery | [`Outbox`], and [`delivery::deliver`] to empty it |
//! | Identity | [`Identity`], and [`identity::accept`] for the callers of a service |
//! | Login | [`Login`], with a [`login::Provider`] and a [`login::Place`] of the app |
//! | Language | [`language::pick`], and [`language::accepted`] for a request |
//! | Log | [`mod@log`], and [`log::to`] to say where it goes |
//! | View | [`View`], and [`Latest`] for others to follow one |
//! | Service | [`service::receive`], [`Tries`](service::Tries), [`service::once`], and [`service::told`] |
//!
//! Programs, local sockets, and the callers of a service need macOS or Linux. Everything else runs on Windows too.
//!
//! The rules they follow are in the [standard](https://github.com/okisdev/foundation/tree/main/standard).

#[cfg(feature = "async")]
mod backoff;
#[cfg(feature = "async")]
pub mod call;
mod code;
#[cfg(feature = "async")]
pub mod delivery;
#[cfg(feature = "download")]
mod download;
mod failure;
pub mod identity;
pub mod language;
#[cfg(feature = "async")]
mod lines;
#[cfg(feature = "async")]
pub mod link;
pub mod log;
#[cfg(feature = "async")]
pub mod login;
#[cfg(all(feature = "async", unix))]
mod program;
#[cfg(feature = "async")]
pub mod service;
pub mod state;
mod view;
#[cfg(feature = "async")]
pub mod work;

#[cfg(feature = "async")]
pub use call::Call;
pub use code::{Code, CodeValue, Codes, InCode};
#[cfg(feature = "async")]
pub use delivery::Outbox;
pub use failure::{About, Failure, Kind, Meaning};
pub use identity::Identity;
#[cfg(feature = "async")]
pub use link::Link;
#[cfg(feature = "async")]
pub use login::Login;
#[cfg(all(feature = "async", unix))]
pub use program::{Lines, Output, Program, Talking, TalkingTo};
pub use state::Store;
pub use view::View;
#[cfg(feature = "async")]
pub use view::{Latest, Numbered};
#[cfg(feature = "async")]
pub use work::Work;

// The runners of cases that need a clock of their own see the crate as the others do.
#[cfg(all(test, feature = "async"))]
extern crate self as foundation;
#[cfg(all(test, feature = "async"))]
#[path = "../tests/standard/support.rs"]
mod support;
