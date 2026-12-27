//! Anything that goes on without someone waiting for it.

use std::{
    any::Any,
    future::{pending, poll_fn},
    panic::{AssertUnwindSafe, catch_unwind},
    pin::pin,
    task::Poll,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::{
    sync::{mpsc, watch},
    task::{JoinError, JoinHandle, JoinSet},
    time::{Instant, sleep, sleep_until, timeout},
};

use crate::{Call, Failure, Kind, backoff, log};

const RESTARTS: u32 = 5;
const LONGEST_WAIT: Duration = Duration::from_secs(30);
/// A run that lasts this long makes the next wait a short one again.
const STEADY: Duration = Duration::from_secs(60);
/// A run that lasts this long starts the count of restarts again.
const RECOVERED: Duration = Duration::from_secs(600);
/// How long a run that was cut off gets to reach its next `await`, and one that has to rest gets to end.
const LAST_STEP: Duration = Duration::from_secs(1);
/// How often a run is looked at within the silence its owner accepts. A look that comes late by more than the time between two means that the whole program stood still.
const LOOKS: u32 = 4;

/// What the owner asks of the work.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Stop {
    No,
    Asked,
    Forced,
}

/// What supervised work is doing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Status {
    /// It is running.
    Running {
        /// Restarts in a row so far.
        restarts: u32,
    },
    /// It failed and starts again soon.
    Waiting {
        /// Restarts in a row so far.
        restarts: u32,
        /// Why the last run ended.
        failure: Failure,
    },
    /// It failed too often and nobody is trying any more.
    Failed {
        /// Restarts in a row before giving up.
        restarts: u32,
        /// Why the last run ended.
        failure: Failure,
    },
    /// Something it needs is missing. It starts again when that is back.
    Resting {
        /// What is missing.
        failure: Failure,
    },
    /// It finished what it had to do.
    Done,
    /// Its owner stopped it.
    Stopped,
}

/// Work to be supervised, with the longest silence its owner accepts.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Failure, Work};
/// # async fn sync() -> Result<(), Failure> { Ok(()) }
/// # #[tokio::main(flavor = "current_thread")] async fn main() {
/// let worker = Work::new("sync", Duration::from_secs(60)).start(|run| async move {
///     loop {
///         run.alive();
///         sync().await?;
///         tokio::select! {
///             () = run.stopping() => return Ok(()),
///             () = tokio::time::sleep(Duration::from_secs(30)) => {}
///         }
///     }
/// });
/// worker.stop(Duration::from_secs(5)).await;
/// # }
/// ```
#[derive(Clone, Debug)]
#[must_use = "work does nothing until it starts"]
pub struct Work {
    name: String,
    quiet: Duration,
    restarts: u32,
    needs: Vec<Need>,
}

/// Something outside that work cannot do without, such as a network. It comes from [`need`].
#[derive(Clone, Debug)]
pub struct Need(watch::Receiver<Gap>);

/// Says whether something is there that work needs. When it is dropped, everything stays as it was said last.
#[derive(Debug)]
pub struct Presence(watch::Sender<Gap>);

#[derive(Clone, Debug, Default)]
struct Gap {
    /// What a person hears while it is missing.
    failure: Option<Failure>,
    /// How often it went missing. A gap can be over before anyone looks.
    count: u64,
}

/// Something that work can need, and the handle that says whether it is there. It is, until the handle says otherwise.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Failure, Work, work::need};
/// # #[tokio::main(flavor = "current_thread")] async fn main() {
/// let (network, online) = need();
/// let worker = Work::new("sync", Duration::from_secs(60)).needs(online).start(|run| async move {
///     run.stopping().await;
///     Ok(())
/// });
/// network.missing(Failure::unavailable("no network"));
/// network.there();
/// # drop(worker);
/// # }
/// ```
pub fn need() -> (Presence, Need) {
    let (presence, need) = watch::channel(Gap::default());
    (Presence(presence), Need(need))
}

impl Presence {
    /// It is missing. A person hears this failure meanwhile, so give it a code. Those of the standard are `no_network` and `in_background`.
    pub fn missing(&self, failure: Failure) {
        let failure = Some(failure);
        self.0.send_if_modified(|gap| {
            let news = gap.failure != failure;
            if news && gap.failure.is_none() {
                gap.count += 1;
            }
            gap.failure = failure;
            news
        });
    }

    /// It is there.
    pub fn there(&self) {
        self.0.send_if_modified(|gap| gap.failure.take().is_some());
    }
}

impl Work {
    /// Work that gives a sign of life at least this often. The [`log`] says under this name when it fails.
    pub fn new(name: impl Into<String>, quiet: Duration) -> Self {
        Self {
            name: name.into(),
            quiet,
            restarts: RESTARTS,
            needs: Vec::new(),
        }
    }

    /// Allows another number of restarts in a row than 5. `u32::MAX` fits work that only follows something that can be away for hours, such as a server.
    pub fn restarts(mut self, restarts: u32) -> Self {
        self.restarts = restarts;
        self
    }

    /// Lets it rest while this is missing. When it is back, the work starts at once with a count of zero, also after it was given up.
    pub fn needs(mut self, need: Need) -> Self {
        self.needs.push(need);
        self
    }

    /// Starts it, and starts it again when a run fails, panics, or goes silent.
    ///
    /// A run ends at its next `await`. One that blocks its thread cannot be ended, so move blocking work to `spawn_blocking`.
    #[expect(clippy::disallowed_methods, reason = "this is the way through")]
    pub fn start<F, R>(self, run: F) -> Worker
    where
        F: FnMut(Run) -> R + Send + 'static,
        R: Future<Output = Result<(), Failure>> + Send + 'static,
    {
        let (status, _) = watch::channel(Status::Running { restarts: 0 });
        let (stop, stopping) = watch::channel(Stop::No);
        let supervisor = tokio::spawn(supervise(self, run, status.clone(), stopping));
        Worker {
            status,
            stop,
            supervisor,
        }
    }
}

/// The handle of supervised work. Dropping it ends the work.
#[derive(Debug)]
#[must_use = "dropping the handle ends the work"]
pub struct Worker {
    status: watch::Sender<Status>,
    stop: watch::Sender<Stop>,
    supervisor: JoinHandle<()>,
}

/// How work came to its end.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ended {
    /// It ended when it was asked to, or before.
    Itself,
    /// It did not end in time and was cut off.
    Forced,
}

impl Worker {
    /// What it is doing now.
    pub fn status(&self) -> Status {
        self.status.borrow().clone()
    }

    /// Follows what it is doing.
    pub fn watch(&self) -> Watch {
        Watch(self.status.subscribe())
    }

    /// Asks the work to end, waits this long, and then ends it by force. It has ended when this returns.
    pub async fn stop(mut self, within: Duration) -> Ended {
        self.stop.send_replace(Stop::Asked);
        if timeout(within, &mut self.supervisor).await.is_ok() {
            return Ended::Itself;
        }
        self.stop.send_replace(Stop::Forced);
        // The supervisor gives up on a run that blocks its thread, so this ends.
        let _ = (&mut self.supervisor).await;
        Ended::Forced
    }
}

/// Follows a [`Worker`]. It outlives the worker and keeps its last status.
#[derive(Clone, Debug)]
pub struct Watch(watch::Receiver<Status>);

impl Watch {
    /// What the work is doing now.
    pub fn status(&self) -> Status {
        self.0.borrow().clone()
    }

    /// Waits for the next change. Returns nothing once the worker is gone.
    pub async fn next(&mut self) -> Option<Status> {
        self.0.changed().await.ok()?;
        Some(self.0.borrow_and_update().clone())
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.supervisor.abort();
    }
}

/// One run of supervised work.
#[derive(Clone, Debug)]
pub struct Run {
    life: watch::Sender<Instant>,
    asked: watch::Receiver<bool>,
}

impl Run {
    /// Gives a sign of life. Call it where the work moves forward, never on a timer beside it.
    pub fn alive(&self) {
        self.life.send_replace(Instant::now());
    }

    /// Waits until the run has to end, because its owner stops it or something it needs is missing.
    pub async fn stopping(&self) {
        // An error means that the owner is gone, which asks for the same.
        let _ = self.asked.clone().wait_for(|asked| *asked).await;
    }
}

async fn reached(stopping: &mut watch::Receiver<Stop>, stop: Stop) {
    // An error means that the owner is gone, which asks for the same.
    let _ = stopping.wait_for(|now| *now >= stop).await;
}

/// Everything a piece of work needs.
struct Needs(Vec<Need>);

impl Needs {
    /// The failure of the first thing that is missing.
    fn missing(&self) -> Option<Failure> {
        self.0
            .iter()
            .find_map(|need| need.0.borrow().failure.clone())
    }

    /// How often anything went missing so far.
    fn gaps(&self) -> u64 {
        self.0.iter().map(|need| need.0.borrow().count).sum()
    }

    /// Waits until something went missing after that many gaps.
    async fn gap_after(&mut self, gaps: u64) {
        while self.gaps() == gaps {
            self.changed().await;
        }
    }

    /// Waits until something else is missing than this, or nothing.
    async fn other_than(&mut self, failure: &Failure) {
        while self.missing().as_ref() == Some(failure) {
            self.changed().await;
        }
    }

    async fn changed(&mut self) {
        let mut changes: Vec<_> = self
            .0
            .iter_mut()
            .map(|need| {
                Box::pin(async {
                    // Nobody says any more whether it is there, so it stays as it was.
                    if need.0.changed().await.is_err() {
                        pending::<()>().await;
                    }
                })
            })
            .collect();
        poll_fn(|context| {
            for change in &mut changes {
                if change.as_mut().poll(context).is_ready() {
                    return Poll::Ready(());
                }
            }
            Poll::Pending
        })
        .await;
    }
}

async fn supervise<F, R>(
    work: Work,
    mut run: F,
    status: watch::Sender<Status>,
    mut stopping: watch::Receiver<Stop>,
) where
    F: FnMut(Run) -> R,
    R: Future<Output = Result<(), Failure>> + Send + 'static,
{
    let Work {
        name,
        quiet,
        restarts: most,
        needs,
    } = work;
    let mut needs = Needs(needs);
    let mut restarts = 0;
    let mut waits = 0;
    loop {
        // Counted first, so that a gap that begins right after this is not missed.
        let gaps = needs.gaps();
        if let Some(failure) = needs.missing() {
            status.send_replace(Status::Resting {
                failure: failure.clone(),
            });
            tokio::select! {
                biased;
                () = reached(&mut stopping, Stop::Asked) => {
                    status.send_replace(Status::Stopped);
                    return;
                }
                () = needs.other_than(&failure) => {}
            }
            (restarts, waits) = (0, 0);
            continue;
        }
        status.send_replace(Status::Running { restarts });
        let started = Instant::now();
        let (life, signs) = watch::channel(started);
        let (ask, asked) = watch::channel(false);
        let handle = Run {
            life: life.clone(),
            asked,
        };
        // The closure can panic too, before there is a task that would notice.
        let end = match catch_unwind(AssertUnwindSafe(|| run(handle))) {
            Ok(body) => {
                let gap = needs.gap_after(gaps);
                one_run(body, quiet, life, ask, &mut stopping, gap).await
            }
            Err(panic) => End::Failed(Failure::broken(words(panic.as_ref()))),
        };
        let failure = match end {
            End::Stopped => {
                status.send_replace(Status::Stopped);
                return;
            }
            End::Done => {
                status.send_replace(Status::Done);
                return;
            }
            End::Rests => {
                (restarts, waits) = (0, 0);
                continue;
            }
            End::Failed(failure) => failure,
        };
        let lasted = signs.borrow().duration_since(started);
        if lasted >= STEADY {
            waits = 0;
        }
        if lasted >= RECOVERED {
            restarts = 0;
        }
        let gave_up = restarts >= most;
        if gave_up {
            log::error(&name, "it failed too often and was given up")
        } else {
            log::warning(&name, "it failed and starts again")
        }
        .with("restarts", restarts)
        .failure(&failure)
        .write();
        status.send_replace(if gave_up {
            Status::Failed { restarts, failure }
        } else {
            Status::Waiting { restarts, failure }
        });
        restarts += 1;
        waits += 1;
        let again = async {
            if gave_up {
                pending::<()>().await;
            }
            sleep(backoff::wait(waits, LONGEST_WAIT)).await;
        };
        tokio::select! {
            biased;
            () = reached(&mut stopping, Stop::Asked) => {
                if !gave_up {
                    status.send_replace(Status::Stopped);
                }
                return;
            }
            () = needs.gap_after(gaps) => (restarts, waits) = (0, 0),
            () = again => {}
        }
    }
}

/// How one run came to its end.
#[derive(Clone, Debug, PartialEq, Eq)]
enum End {
    Done,
    Failed(Failure),
    /// Its owner stopped it.
    Stopped,
    /// Something it needs went missing.
    Rests,
}

/// Runs the work once.
async fn one_run(
    body: impl Future<Output = Result<(), Failure>> + Send + 'static,
    quiet: Duration,
    life: watch::Sender<Instant>,
    ask: watch::Sender<bool>,
    stopping: &mut watch::Receiver<Stop>,
    gap: impl Future<Output = ()>,
) -> End {
    // A set, because dropping it ends the task inside.
    let mut task = JoinSet::new();
    task.spawn(body);
    let mut gap = pin!(gap);
    let pause = quiet / LOOKS;
    let mut counted = Instant::now();
    let mut due = counted + pause;
    let mut forced = pin!({
        let mut stopping = stopping.clone();
        async move { reached(&mut stopping, Stop::Forced).await }
    });
    // Why it was asked to end, and when it has to have ended when nobody else says so.
    let mut asked: Option<(End, Option<Instant>)> = None;
    let end = loop {
        let last = asked.as_ref().and_then(|(_, last)| *last);
        let owner = matches!(asked, Some((End::Stopped, _)));
        tokio::select! {
            ended = task.join_next() => {
                return match asked {
                    Some((end, _)) => end,
                    None => ended.map_or(End::Done, end_of),
                };
            }
            () = &mut forced => break End::Stopped,
            () = reached(stopping, Stop::Asked), if !owner => {
                ask.send_replace(true);
                asked = Some((End::Stopped, None));
            }
            () = &mut gap, if asked.is_none() => {
                ask.send_replace(true);
                asked = Some((End::Rests, Some(Instant::now() + LAST_STEP)));
            }
            () = sleep_until(last.unwrap_or(due)), if last.is_some() => break End::Rests,
            () = sleep_until(due), if asked.is_none() => {
                let now = Instant::now();
                if now - due > pause {
                    counted = now;
                }
                let end = (*life.borrow()).max(counted) + quiet;
                if now >= end {
                    let reason = format!("no sign of life for {} ms", quiet.as_millis());
                    break End::Failed(Failure::new(Kind::Timeout, reason));
                }
                due = end.min(now + pause);
            }
        }
    };
    // Wait for its end, so that the next run or the owner does not meet it.
    let _ = timeout(LAST_STEP, task.shutdown()).await;
    end
}

fn end_of(ended: Result<Result<(), Failure>, JoinError>) -> End {
    match ended {
        Ok(Ok(())) => End::Done,
        Ok(Err(failure)) => End::Failed(failure),
        Err(error) => End::Failed(Failure::broken(match error.try_into_panic() {
            Ok(panic) => words(panic.as_ref()),
            Err(error) => error.to_string(),
        })),
    }
}

pub(crate) fn words(panic: &(dyn Any + Send)) -> String {
    panic
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| {
            panic
                .downcast_ref::<&str>()
                .map(|words| (*words).to_owned())
        })
        .unwrap_or_else(|| "it panicked".to_owned())
}

/// A queue with room for `capacity` items, named for the failures it gives.
///
/// # Panics
///
/// When `capacity` is zero.
pub fn queue<T>(name: impl Into<String>, capacity: usize) -> (Sender<T>, mpsc::Receiver<T>) {
    let (items, receiver) = mpsc::channel(capacity);
    let name = name.into();
    (Sender { name, items }, receiver)
}

/// The end of a [`queue`] that items go into.
#[derive(Debug)]
pub struct Sender<T> {
    name: String,
    items: mpsc::Sender<T>,
}

impl<T> Clone for Sender<T> {
    fn clone(&self) -> Self {
        Self {
            name: self.name.clone(),
            items: self.items.clone(),
        }
    }
}

impl<T> Sender<T> {
    /// Adds an item, and waits at most this long for room.
    pub async fn send(&self, item: T, within: Duration) -> Result<(), Failure> {
        let room = Call::to(&self.name, within)
            .run(|_| async {
                self.items
                    .reserve()
                    .await
                    .map_err(|_| Failure::refused("nobody reads it any more"))
            })
            .await
            .map_err(|failure| match failure.kind {
                Kind::Timeout => {
                    let reason = format!("it stayed full, {}", failure.reason);
                    failure.because(reason)
                }
                _ => failure,
            })?;
        room.send(item);
        Ok(())
    }
}
