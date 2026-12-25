//! The proof that a person has signed in, kept for as long as the provider agrees.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use tokio::{
    sync::{Mutex, watch},
    task::{JoinHandle, spawn_blocking},
    time::timeout,
};

use crate::{Failure, Kind, Store, state::Stored};

/// The service that signs people in, and how to talk to it.
pub trait Provider: Send + Sync + 'static {
    /// What a login consists of: at least an access token, when that ends, and a refresh token.
    type Login: Clone + PartialEq + Send + Sync + 'static;

    /// How long the access token still lasts, and zero once it has ended.
    fn left(&self, login: &Self::Login) -> Duration;

    /// Spends the refresh token for a new login.
    ///
    /// A failure says nothing about the login, which stays. Only [`Refreshed::Over`] ends it, so answer that only when the provider itself refuses the login, such as with `invalid_grant`.
    fn refresh(
        &self,
        login: &Self::Login,
    ) -> impl Future<Output = Result<Refreshed<Self::Login>, Failure>> + Send;

    /// Tells the provider that the login has ended.
    fn end(&self, login: &Self::Login) -> impl Future<Output = Result<(), Failure>> + Send;
}

/// What a provider makes of a refresh token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refreshed<L> {
    /// The login that takes the place of the old one.
    Login(L),
    /// The provider has ended the login. The person has to sign in again.
    Over,
}

/// Where a login is kept: a [`Store`] of an `Option`, or the keychain of the system.
///
/// Its functions may block, and only one runs at a time. One that never comes back keeps the runtime from shutting down. A [`Store`] that had to set a file aside says so before it is handed over, see [`Store::set_aside`].
pub trait Place<L>: Send + 'static {
    /// The login as it is stored now, or nothing when nobody is signed in. Another process can have changed it.
    fn read(&mut self) -> Result<Option<L>, Failure>;
    /// Replaces the login completely or not at all, and removes it with nothing.
    fn write(&mut self, login: Option<&L>) -> Result<(), Failure>;
}

impl<L: Stored + Send + 'static> Place<L> for Store<Option<L>> {
    fn read(&mut self) -> Result<Option<L>, Failure> {
        self.reload()?;
        Ok(self.get().clone())
    }

    fn write(&mut self, login: Option<&L>) -> Result<(), Failure> {
        self.set(login.cloned())
    }
}

/// How long a login may take, and when it is due.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// How long one request to the provider, and one change of the place, may take.
    pub within: Duration,
    /// A login whose access token has less time left than this is refreshed before it is used.
    pub early: Duration,
}

/// The one login of a program. Its clones share it.
///
/// Whatever has begun is finished, also when nobody waits for it any more, because the provider may already have taken the old token. Only the end of the runtime cuts it off, so call [`Login::close`] before that.
///
/// The place is read again before a token is spent, so that a login which another process has refreshed is found. Two processes are not kept apart when one refreshes at the moment the other refreshes or signs out.
///
/// ```no_run
/// # use std::time::Duration;
/// # use foundation::{Failure, Login, login::{Limits, Place, Provider}};
/// # async fn token<P: Provider>(provider: P, place: impl Place<P::Login>) -> Result<(), Failure> {
/// let limits = Limits {
///     within: Duration::from_secs(10),
///     early: Duration::from_secs(5 * 60),
/// };
/// let login = Login::open("Example", provider, place, limits).await?;
/// match login.current().await? {
///     Some(_login) => { /* send its access token */ }
///     None => { /* ask the person to sign in, and then `login.sign_in(…)` */ }
/// }
/// # Ok(())
/// # }
/// ```
pub struct Login<P: Provider>(Arc<Inner<P>>);

impl<P: Provider> Clone for Login<P> {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

struct Inner<P: Provider> {
    peer: String,
    provider: P,
    limits: Limits,
    held: Arc<Mutex<Held<P::Login>>>,
    /// How much is under way that nobody may wait for.
    running: watch::Sender<usize>,
}

struct Held<L> {
    place: Box<dyn Place<L>>,
    /// What the place holds.
    login: Option<L>,
    /// What a refresh of that login brought back and the place did not take.
    unsaved: Option<L>,
    /// A service refused the access token of that login.
    is_refused: bool,
    refresh: Option<Refresh<L>>,
}

impl<L: PartialEq + 'static> Held<L> {
    /// Finds what another process stored in the meantime, and says whether there was something. What is under way here was made for the login before that.
    fn look(&mut self) -> Result<bool, Failure> {
        let found = self.place.read()?;
        if found == self.login {
            return Ok(false);
        }
        self.login = found;
        self.unsaved = None;
        self.is_refused = false;
        self.refresh = None;
        Ok(true)
    }

    fn write(&mut self, login: Option<L>) -> Result<(), Failure> {
        self.place.write(login.as_ref())?;
        self.login = login;
        self.unsaved = None;
        self.is_refused = false;
        // Whatever is under way was made for the login before this one.
        self.refresh = None;
        Ok(())
    }
}

/// A refresh that is under way.
struct Refresh<L> {
    outcome: watch::Receiver<Option<Outcome<L>>>,
    signed_out: Arc<AtomicBool>,
}

impl<L> Clone for Refresh<L> {
    fn clone(&self) -> Self {
        Self {
            outcome: self.outcome.clone(),
            signed_out: Arc::clone(&self.signed_out),
        }
    }
}

impl<L: Clone> Refresh<L> {
    /// One that ended takes itself away, unless the code of the app panicked in it.
    fn is_running(&self) -> bool {
        self.outcome.has_changed().is_ok() && self.outcome.borrow().is_none()
    }

    /// Waits for as long as its requests to the provider and a change of the place may take.
    async fn outcome(mut self, within: Duration) -> Outcome<L> {
        let settled = timeout(
            within.saturating_mul(3),
            self.outcome.wait_for(Option::is_some),
        );
        match settled.await {
            Ok(Ok(outcome)) => outcome.clone().unwrap_or(Outcome::Replaced),
            Ok(Err(_)) => Outcome::Crashed,
            Err(_) => Outcome::Answer(Err(silent())),
        }
    }
}

#[derive(Clone)]
enum Outcome<L> {
    Answer(Result<Option<L>, Failure>),
    /// Another login took its place, so ask again.
    Replaced,
    /// The new login is stored, and its access token has already ended.
    Expired,
    /// The code of the app panicked.
    Crashed,
    /// The person signed out meanwhile, and this is what the provider said to that.
    Ended(Result<(), Failure>),
}

enum Next<L> {
    Answer(Option<L>),
    Wait(Refresh<L>),
}

impl<P: Provider> Login<P> {
    /// Reads the place. `peer` names the provider in words a person knows.
    pub async fn open(
        peer: impl Into<String>,
        provider: P,
        place: impl Place<P::Login>,
        limits: Limits,
    ) -> Result<Self, Failure> {
        let login = Self(Arc::new(Inner {
            peer: peer.into(),
            provider,
            limits,
            held: Arc::new(Mutex::new(Held {
                place: Box::new(place),
                login: None,
                unsaved: None,
                is_refused: false,
                refresh: None,
            })),
            running: watch::Sender::new(0),
        }));
        login
            .0
            .change(Held::look)
            .await
            .map_err(|failure| login.0.name(failure))?;
        Ok(login)
    }

    /// The login with an access token that lasts, refreshed first when it is due, or nothing when nobody is signed in.
    ///
    /// An outage leaves the login in use until its access token ends, and is a failure after that. Only the provider ends a login.
    pub async fn current(&self) -> Result<Option<P::Login>, Failure> {
        self.usable(None).await
    }

    /// The login to use in place of one whose access token a service refused, although it had time left.
    ///
    /// It is refreshed first, unless that happened already. During an outage this fails, and so does [`Login::current`], because the refused token is of no use. Ask once for each refusal: a service that refuses the new token too refuses the person and not the token.
    pub async fn instead_of(&self, refused: &P::Login) -> Result<Option<P::Login>, Failure> {
        self.usable(Some(refused.clone())).await
    }

    async fn usable(&self, mut refused: Option<P::Login>) -> Result<Option<P::Login>, Failure> {
        let mut was_expired = false;
        loop {
            let inner = Arc::clone(&self.0);
            // Only the first time, because what comes after that is another login.
            let refused = refused.take();
            let next = self.0.change(move |held| {
                if refused.is_some() && refused == held.login {
                    held.is_refused = true;
                }
                inner.next(held)
            });
            let refresh = match next.await.map_err(|failure| self.0.name(failure))? {
                Next::Answer(login) => return Ok(login),
                Next::Wait(refresh) => refresh,
            };
            match refresh.outcome(self.0.limits.within).await {
                Outcome::Answer(answer) => return answer.map_err(|failure| self.0.name(failure)),
                Outcome::Crashed => return Err(self.0.name(crashed())),
                Outcome::Expired if was_expired => {
                    let reason = "the access token that a refresh brought back has already ended";
                    return Err(self.0.name(Failure::broken(reason)));
                }
                Outcome::Expired => was_expired = true,
                Outcome::Replaced | Outcome::Ended(_) => {}
            }
        }
    }

    /// Stores the login of a person who has just signed in, in place of the one before.
    pub async fn sign_in(&self, login: P::Login) -> Result<(), Failure> {
        let running = Running::new(Arc::clone(&self.0));
        let stored = self.0.change(move |held| {
            // It goes on when nobody waits for it any more.
            let _running = running;
            held.look()?;
            held.write(Some(login))
        });
        stored.await.map_err(|failure| self.0.name(failure))
    }

    /// Forgets the login, and then ends it at the provider.
    ///
    /// When only the second fails, nobody is signed in here any more. When the first fails, the login stays.
    pub async fn sign_out(&self) -> Result<(), Failure> {
        let inner = Arc::clone(&self.0);
        let ended = self.0.finish(async move { inner.sign_out().await });
        // The place, a refresh that is under way, and the provider.
        let longest = self.0.limits.within.saturating_mul(4);
        match timeout(longest, ended).await {
            Ok(ended) => ended.unwrap_or_else(|_| Err(crashed())),
            Err(_) => Err(silent()),
        }
        .map_err(|failure| self.0.name(failure))
    }

    /// Waits for everything that has begun. Call it before the program ends, because a refresh that is cut off loses the login.
    pub async fn close(&self) {
        let mut running = self.0.running.subscribe();
        // It cannot fail while this login holds the sender.
        let _ = running.wait_for(|running| *running == 0).await;
    }
}

impl<P: Provider> Inner<P> {
    fn name(&self, failure: Failure) -> Failure {
        failure.by(&self.peer, 1)
    }

    /// Makes one change to what is held. Once it has begun it ends, whether or not anybody waits, so that the place and the memory of it agree.
    async fn change<R: Send + 'static>(
        &self,
        step: impl FnOnce(&mut Held<P::Login>) -> Result<R, Failure> + Send + 'static,
    ) -> Result<R, Failure> {
        let done = timeout(self.limits.within, self.change_in_turn(step));
        done.await.unwrap_or_else(|_| Err(silent()))
    }

    /// The same without a deadline, for what must not be lost while the place is busy.
    async fn change_in_turn<R: Send + 'static>(
        &self,
        step: impl FnOnce(&mut Held<P::Login>) -> Result<R, Failure> + Send + 'static,
    ) -> Result<R, Failure> {
        let mut held = Arc::clone(&self.held).lock_owned().await;
        let done = spawn_blocking(move || step(&mut held)).await;
        done.unwrap_or_else(|_| Err(crashed()))
    }

    fn is_due(&self, held: &Held<P::Login>) -> bool {
        let is_short = |login| self.provider.left(login) <= self.limits.early;
        held.unsaved.is_some() || held.is_refused || held.login.as_ref().is_some_and(is_short)
    }

    fn next(self: Arc<Self>, held: &mut Held<P::Login>) -> Result<Next<P::Login>, Failure> {
        if held.login.is_none() || self.is_due(held) {
            held.look()?;
        }
        let Some(login) = held.login.clone().filter(|_| self.is_due(held)) else {
            return Ok(Next::Answer(held.login.clone()));
        };
        if let Some(refresh) = held.refresh.as_ref().filter(|refresh| refresh.is_running()) {
            return Ok(Next::Wait(refresh.clone()));
        }
        let (send, outcome) = watch::channel(None);
        let signed_out = Arc::new(AtomicBool::new(false));
        let refresh = Refresh {
            outcome,
            signed_out: Arc::clone(&signed_out),
        };
        held.refresh = Some(refresh.clone());
        let unsaved = held.unsaved.clone();
        let inner = Arc::clone(&self);
        drop(self.finish(async move {
            let outcome = inner.refresh(login, unsaved, &signed_out, &send).await;
            send.send_replace(Some(outcome));
        }));
        Ok(Next::Wait(refresh))
    }

    /// Gets a new login for the one that is due, and keeps it.
    async fn refresh(
        &self,
        login: P::Login,
        unsaved: Option<P::Login>,
        signed_out: &AtomicBool,
        this: &watch::Sender<Option<Outcome<P::Login>>>,
    ) -> Outcome<P::Login> {
        let was_unsaved = unsaved.is_some();
        let refreshed = match unsaved {
            Some(login) => Ok(Refreshed::Login(login)),
            None => self.ask(self.provider.refresh(&login)).await,
        };
        let newest = match &refreshed {
            Ok(Refreshed::Login(new)) => Some(new.clone()),
            Ok(Refreshed::Over) => None,
            Err(_) => Some(login.clone()),
        };
        let lasts = refreshed.is_err() && !self.provider.left(&login).is_zero();
        let is_expired =
            matches!(&refreshed, Ok(Refreshed::Login(new)) if self.provider.left(new).is_zero());
        let receiver = this.subscribe();
        let kept = self
            .change_in_turn(move |held| {
                let is_mine = |one: &Refresh<_>| one.outcome.same_channel(&receiver);
                if !held.refresh.as_ref().is_some_and(is_mine) {
                    return Ok(Outcome::Replaced);
                }
                held.refresh = None;
                if let Ok(Refreshed::Login(new)) = &refreshed {
                    // Before the place has a chance to fail.
                    held.unsaved = Some(new.clone());
                }
                if held.look()? {
                    return Ok(Outcome::Replaced);
                }
                Ok(match refreshed {
                    Ok(Refreshed::Login(new)) => match held.write(Some(new.clone())) {
                        // It can be due again by now.
                        Ok(()) if was_unsaved => Outcome::Replaced,
                        Ok(()) if is_expired => Outcome::Expired,
                        Ok(()) => Outcome::Answer(Ok(Some(new))),
                        Err(failure) => Outcome::Answer(Err(failure)),
                    },
                    Ok(Refreshed::Over) => Outcome::Answer(held.write(None).map(|()| None)),
                    Err(_) if lasts && !held.is_refused => Outcome::Answer(Ok(held.login.clone())),
                    Err(failure) => Outcome::Answer(Err(failure)),
                })
            })
            .await;
        match kept {
            Ok(Outcome::Replaced) if signed_out.load(Ordering::Acquire) => {
                Outcome::Ended(match newest {
                    Some(login) => self.ask(self.provider.end(&login)).await,
                    None => Ok(()),
                })
            }
            Ok(outcome) => outcome,
            Err(failure) => Outcome::Answer(Err(failure)),
        }
    }

    async fn sign_out(&self) -> Result<(), Failure> {
        let forgotten = self.change_in_turn(|held| {
            held.look()?;
            let refresh = held.refresh.clone().filter(|refresh| refresh.is_running());
            let newest = held.unsaved.clone().or_else(|| held.login.clone());
            if held.login.is_some() {
                held.write(None)?;
            }
            if let Some(refresh) = &refresh {
                refresh.signed_out.store(true, Ordering::Release);
            }
            Ok((refresh, newest))
        });
        let (refresh, newest) = forgotten.await?;
        if let Some(refresh) = refresh {
            // The refresh ends the token that it brings back.
            match refresh.outcome(self.limits.within).await {
                Outcome::Ended(ended) => return ended,
                Outcome::Answer(answer) => return answer.map(|_| ()),
                Outcome::Replaced | Outcome::Expired => return Ok(()),
                Outcome::Crashed => {}
            }
        }
        match newest {
            Some(login) => self.ask(self.provider.end(&login)).await,
            None => Ok(()),
        }
    }

    /// Runs something to its end. A caller that goes away would otherwise take a token with it that the provider has already spent.
    #[expect(
        clippy::disallowed_methods,
        reason = "it ends by itself, and whoever still waits learns how"
    )]
    fn finish<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl Future<Output = T> + Send + 'static,
    ) -> JoinHandle<T> {
        let running = Running::new(Arc::clone(self));
        tokio::spawn(async move {
            let _running = running;
            work.await
        })
    }

    async fn ask<R>(
        &self,
        request: impl Future<Output = Result<R, Failure>> + Send,
    ) -> Result<R, Failure> {
        let within = self.limits.within;
        timeout(within, request).await.unwrap_or_else(|_| {
            let reason = format!("no answer within {} ms", within.as_millis());
            Err(Failure::new(Kind::Timeout, reason))
        })
    }
}

fn silent() -> Failure {
    let reason = "the place that keeps the login does not answer";
    Failure::new(Kind::Timeout, reason)
}

fn crashed() -> Failure {
    Failure::broken("the code that keeps the login crashed")
}

/// Counts one thing that is under way, also when it panics.
struct Running<P: Provider>(Arc<Inner<P>>);

impl<P: Provider> Running<P> {
    fn new(inner: Arc<Inner<P>>) -> Self {
        inner.running.send_modify(|running| *running += 1);
        Self(inner)
    }
}

impl<P: Provider> Drop for Running<P> {
    fn drop(&mut self) {
        self.0.running.send_modify(|running| *running -= 1);
    }
}
