//! One type for each boundary of a program. None of them can be used without deciding how it fails.
//!
//! | Boundary | Start here |
//! | --- | --- |
//! | Call | [`Call`], and [`Program`] for a child process |
//! | Work | [`Work`], and [`work::queue`] between two pieces of it |
//! | State | [`Store`], and [`Store::reconcile`] to make it true |
//! | Identity | [`Identity`], and [`identity::accept`] for the callers of a service |
//! | Login | [`Login`], with a [`login::Provider`] and a [`login::Place`] of the app |
//! | View | [`View`], and [`Latest`] for others to follow one |
//!
//! The rules they follow are in the [standard](https://github.com/okisdev/foundation/tree/main/standard).

#[cfg(not(unix))]
compile_error!("foundation supports macOS and Linux");

#[cfg(feature = "async")]
mod backoff;
#[cfg(feature = "async")]
pub mod call;
mod failure;
pub mod identity;
#[cfg(feature = "async")]
pub mod login;
#[cfg(feature = "async")]
mod program;
pub mod state;
mod view;
#[cfg(feature = "async")]
pub mod work;

#[cfg(feature = "async")]
pub use call::Call;
pub use failure::{Failure, Kind};
pub use identity::Identity;
#[cfg(feature = "async")]
pub use login::Login;
#[cfg(feature = "async")]
pub use program::{Output, Program};
pub use state::Store;
pub use view::View;
#[cfg(feature = "async")]
pub use view::{Latest, Numbered};
#[cfg(feature = "async")]
pub use work::Work;
