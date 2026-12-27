//! Something that has to arrive, also when nobody is there to see that it does.

use std::{
    hash::{BuildHasher, RandomState},
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::task::spawn_blocking;

use crate::{Call, Failure, Kind, Store, backoff, call::LONGEST_NAMED_WAIT, log, state::Stored};

const FIRST_WAIT: Duration = Duration::from_secs(1);
const LONGEST_WAIT: Duration = Duration::from_secs(3600);

/// One thing that has to arrive, and how far it has come. Times are milliseconds since 1970.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Item<T> {
    /// The same for every try, so that the receiver can tell a repeat. Send it along.
    pub id: String,
    /// What has to arrive.
    pub value: T,
    /// From when its time counts.
    pub since: u64,
    /// When the next try is due.
    pub at: u64,
    /// How often it was tried.
    pub tries: u32,
    /// Why the last try failed. Nothing after a try means that its program ended over it.
    pub failure: Option<Failure>,
    /// Nobody tries it any more.
    pub is_lost: bool,
}

impl<T> Item<T> {
    /// A new one, for a database that saves it together with what caused it. `now` is the time of day.
    pub fn new(id: impl Into<String>, value: T, now: u64) -> Self {
        Self {
            id: id.into(),
            value,
            since: now,
            at: now,
            tries: 0,
            failure: None,
            is_lost: false,
        }
    }

    /// Whether it wants a try: `at` has come, or it is after `horizon`, because then the clock was set back.
    pub fn is_due(&self, now: u64, horizon: u64) -> bool {
        !self.is_lost && (self.at <= now || self.at > horizon)
    }

    /// Gives it its full time again, for somebody who wants to try one that was given up.
    pub fn again(self, now: u64) -> Self {
        Self::new(self.id, self.value, now)
    }

    fn give_up(&mut self, failure: Failure) {
        self.failure = Some(failure.stored());
        self.is_lost = true;
    }
}

/// An id that no other item has.
pub fn new_id() -> String {
    // Each of them has random keys of its own.
    let half = |number: u8| RandomState::new().hash_one((number, SystemTime::now()));
    format!("{:016x}{:016x}", half(1), half(2))
}

/// The time of day, in milliseconds since 1970.
pub fn time_of_day() -> u64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    millis(since)
}

/// Where items wait: an [`Outbox`], or a table of a database.
pub trait Place<T> {
    /// The time of day. A database that several programs share answers with its own clock.
    fn now(&self) -> u64 {
        time_of_day()
    }

    /// The one that is due, see [`Item::is_due`], and among several the one with the smallest `at`.
    fn due(&self, now: u64, horizon: u64)
    -> impl Future<Output = Result<Option<Item<T>>, Failure>>;

    /// The smallest `at` of all that wait and are not lost.
    fn next(&self) -> impl Future<Output = Result<Option<u64>, Failure>>;

    /// Stores the item under its id, if the one that is stored was tried this often and is not lost, and says whether it was. Look and change have to be one step, such as an `UPDATE … WHERE id = ? AND tries = ? AND NOT is_lost`, because that keeps two programs from sending the same item.
    fn change(&self, item: &Item<T>, tries: u32) -> impl Future<Output = Result<bool, Failure>>;

    /// Removes the item with this id. It is no failure when there is none.
    fn remove(&self, id: &str) -> impl Future<Output = Result<(), Failure>>;
}

/// How long the delivery of an item may take.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// How long one try may take.
    pub within: Duration,
    /// How long an item is tried in all. The first try that fails after that is the last one.
    pub lasts: Duration,
}

/// Makes one pass: tries each item that is due once, and returns how long the next one can wait, or nothing when none does.
///
/// `peer` names the receiver in words a person knows. Run it when the program starts, after each new item, and when the time that it returned is over. A failure of an item is kept with the item. Dropping the future in the middle of a try looks like a program that died over it, so let `send` end with a `cancelled` failure instead when there is a choice. The pass itself fails only when the place does.
///
/// ```no_run
/// # use std::time::Duration;
/// # use foundation::{Failure, Outbox, delivery::{Item, Limits, deliver}, state::Stored};
/// # #[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
/// # struct Message(String);
/// # impl Stored for Message { const VERSION: u32 = 1; }
/// # async fn send(id: &str, message: &Message) -> Result<(), Failure> { Ok(()) }
/// # async fn example() -> Result<(), Failure> {
/// let outbox = Outbox::open("outbox.json", 1000)?;
/// outbox.add(Message("hello".to_owned()))?;
/// let limits = Limits {
///     within: Duration::from_secs(10),
///     lasts: Duration::from_secs(24 * 3600),
/// };
/// let next = deliver("chat", &outbox, limits, async |item: Item<Message>| {
///     send(&item.id, &item.value).await
/// })
/// .await?;
/// # Ok(())
/// # }
/// ```
pub async fn deliver<T: Clone>(
    peer: &str,
    place: &impl Place<T>,
    limits: Limits,
    mut send: impl AsyncFnMut(Item<T>) -> Result<(), Failure>,
) -> Result<Option<Duration>, Failure> {
    let (within, lasts) = (millis(limits.within), millis(limits.lasts));
    // What becomes due meanwhile is for the next pass, because this one would never end otherwise.
    let mut started = place.now();
    let horizon = |now: u64| {
        now.saturating_add(within)
            .saturating_add(millis(LONGEST_NAMED_WAIT))
    };
    loop {
        let now = place.now();
        // A clock that is set back meanwhile would let everything be due again at once.
        started = started.min(now);
        let Some(mut item) = place.due(started, horizon(now)).await? else {
            break;
        };
        let tries = item.tries;
        // After a clock that was set back, its time counts from now.
        item.since = item.since.min(now);
        let end = item.since.saturating_add(lasts);
        if tries > 0 && item.failure.is_none() && now >= end {
            let reason = "the program ended over it each time";
            item.give_up(Failure::broken(reason).by(peer, tries));
            if place.change(&item, tries).await? {
                record_lost(&item);
            }
            continue;
        }
        // Written down first, for the case that this program does not survive it.
        item.tries = tries.saturating_add(1);
        let before = item.failure.take();
        let wait = backoff::wait_from(FIRST_WAIT, item.tries, LONGEST_WAIT);
        item.at = now.saturating_add(within).saturating_add(millis(wait));
        if !place.change(&item, tries).await? {
            // Another program was faster.
            continue;
        }
        let sent = Call::to(peer, limits.within)
            .run(|_| send(item.clone()))
            .await;
        let Err(failure) = sent else {
            place.remove(&item.id).await?;
            continue;
        };
        let now = place.now();
        let named = failure.named_wait().unwrap_or_default();
        item.at = now.saturating_add(millis(wait.max(named.min(LONGEST_NAMED_WAIT))));
        match failure.kind {
            // It was cut off here, which says nothing about the item.
            Kind::Cancelled => item.failure = Some(before.unwrap_or(failure.stored())),
            Kind::Refused | Kind::TooLarge => item.give_up(failure),
            _ if now >= end => item.give_up(failure),
            _ => item.failure = Some(failure.stored()),
        }
        // When this took so long that another program has it now, its word counts.
        if place.change(&item, item.tries).await? && item.is_lost {
            record_lost(&item);
        }
    }
    let now = place.now();
    let next = place.next().await?;
    Ok(next.map(|at| Duration::from_millis(at.saturating_sub(now))))
}

fn record_lost<T>(item: &Item<T>) {
    let record = log::error("delivery", "it was never delivered").with("tries", item.tries);
    match &item.failure {
        Some(failure) => record.failure(failure),
        None => record,
    }
    .private("item", item.id.as_str())
    .write();
}

/// Items in a [`Store`], for one program. Its clones share it.
///
/// A program that keeps its state in a database saves the items there, together with what caused them, and gives the table a [`Place`].
#[derive(Clone, Debug)]
pub struct Outbox<T: Stored> {
    store: Arc<Mutex<Store<Items<T>>>>,
    path: String,
    room: usize,
    clock: fn() -> u64,
}

/// They have the version of what is in them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(transparent, bound(deserialize = "T: DeserializeOwned"))]
struct Items<T>(Vec<Item<T>>);

impl<T> Default for Items<T> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<T: Stored> Stored for Items<T> {
    const VERSION: u32 = T::VERSION;

    fn step(from: u32, mut data: Value) -> Result<Value, String> {
        let items = data.as_array_mut().ok_or("it is no list of items")?;
        for item in items {
            let value = item.get_mut("value").ok_or("an item holds nothing")?;
            *value = T::step(from, value.take())?;
        }
        Ok(data)
    }
}

impl<T: Stored> Outbox<T> {
    /// Reads the file. It takes no more than `room` items, and those that were given up count too.
    pub fn open(path: impl Into<PathBuf>, room: usize) -> Result<Self, Failure> {
        let path = path.into();
        Ok(Self {
            path: path.display().to_string(),
            store: Arc::new(Mutex::new(Store::open(path)?)),
            room,
            clock: time_of_day,
        })
    }

    /// Where the old file is, when it could not be read. Tell the person, because what is in it has not arrived.
    pub fn set_aside(&self) -> Option<PathBuf> {
        self.store().set_aside().map(Into::into)
    }

    /// Saves something that has to arrive, and returns its id. Once this returns, it is not lost.
    pub fn add(&self, value: T) -> Result<String, Failure> {
        let id = new_id();
        self.add_as(&id, value)?;
        Ok(id)
    }

    /// The same with an id of the app. One that waits already under this id is the same thing.
    pub fn add_as(&self, id: &str, value: T) -> Result<(), Failure> {
        let now = (self.clock)();
        self.save(|items| {
            if let Some(item) = items.iter().find(|item| item.id == id) {
                if item.is_lost {
                    let reason = "it was given up, so try that one again or remove it";
                    return Err(Failure::refused(reason));
                }
                return Ok(());
            }
            if items.len() >= self.room {
                let reason = format!("there is no room, it holds {} items", items.len());
                return Err(Failure::unavailable(reason));
            }
            items.push(Item::new(id, value, now));
            Ok(())
        })
    }

    /// Everything that has not arrived. Show those that are lost, because nobody tries them any more.
    pub fn items(&self) -> Vec<Item<T>> {
        self.store().get().0.clone()
    }

    /// Tries one that was given up again, with its full time. It is due at once.
    pub fn again(&self, id: &str) -> Result<(), Failure> {
        let now = (self.clock)();
        self.save(|items| {
            for item in items
                .iter_mut()
                .filter(|item| item.id == id && item.is_lost)
            {
                *item = item.clone().again(now);
            }
            Ok(())
        })
    }

    /// Removes an item, whether or not it was given up.
    pub fn remove(&self, id: &str) -> Result<(), Failure> {
        self.save(|items| {
            items.retain(|item| item.id != id);
            Ok(())
        })
    }

    fn store(&self) -> MutexGuard<'_, Store<Items<T>>> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn save<R>(
        &self,
        change: impl FnOnce(&mut Vec<Item<T>>) -> Result<R, Failure>,
    ) -> Result<R, Failure> {
        let mut store = self.store();
        let mut items = store.get().clone();
        let answer = change(&mut items.0).map_err(|failure| failure.by(&self.path, 1))?;
        store.set(items)?;
        Ok(answer)
    }
}

impl<T: Stored + Send + 'static> Outbox<T> {
    /// Runs a step that waits for the disk where it holds up nobody.
    async fn beside<R: Send + 'static>(
        &self,
        step: impl FnOnce(&Self) -> Result<R, Failure> + Send + 'static,
    ) -> Result<R, Failure> {
        let outbox = self.clone();
        let done = spawn_blocking(move || step(&outbox)).await;
        done.unwrap_or_else(|_| Err(Failure::broken("the change crashed")))
    }
}

impl<T: Stored + Send + 'static> Place<T> for Outbox<T> {
    fn now(&self) -> u64 {
        (self.clock)()
    }

    async fn due(&self, now: u64, horizon: u64) -> Result<Option<Item<T>>, Failure> {
        let store = self.store();
        let due = store
            .get()
            .0
            .iter()
            .filter(|item| item.is_due(now, horizon));
        Ok(due.min_by_key(|item| item.at).cloned())
    }

    async fn next(&self) -> Result<Option<u64>, Failure> {
        let store = self.store();
        let waiting = store.get().0.iter().filter(|item| !item.is_lost);
        Ok(waiting.map(|item| item.at).min())
    }

    async fn change(&self, item: &Item<T>, tries: u32) -> Result<bool, Failure> {
        let item = item.clone();
        let change = move |items: &mut Vec<Item<T>>| {
            let stored = items
                .iter_mut()
                .find(|stored| stored.id == item.id && stored.tries == tries && !stored.is_lost);
            Ok(stored.map(|stored| *stored = item).is_some())
        };
        self.beside(|outbox| outbox.save(change)).await
    }

    async fn remove(&self, id: &str) -> Result<(), Failure> {
        let id = id.to_owned();
        self.beside(move |outbox| Outbox::remove(outbox, &id)).await
    }
}

/// When the periods of something regular begin.
#[derive(Clone, Copy, Debug)]
pub struct Every {
    /// How long a period is.
    pub period: Duration,
    /// When one of them starts, in milliseconds since 1970. None is before it.
    pub offset: u64,
    /// How many are still worth doing after a long absence. The newest ones are.
    pub most: usize,
}

/// The starts of the periods that have ended since the last one that was `done`, the oldest first. Without a last one, or with one in the future, that is the newest one that has ended.
///
/// Do each of them, and write its start down as done before the next one. All times are milliseconds since 1970.
///
/// # Panics
///
/// When the period is shorter than a millisecond.
pub fn periods(done: Option<u64>, now: u64, every: Every) -> Vec<u64> {
    let period = millis(every.period);
    assert!(period > 0, "a period takes time");
    // How many have ended.
    let ended = now.saturating_sub(every.offset) / period;
    let most = u64::try_from(every.most).unwrap_or(u64::MAX);
    let first = match done.filter(|done| *done <= now) {
        Some(done) if done >= every.offset => (done - every.offset) / period + 1,
        Some(_) => 0,
        None => ended.saturating_sub(1),
    };
    (first.max(ended.saturating_sub(most))..ended)
        .map(|number| every.offset + number * period)
        .collect()
}

fn millis(time: Duration) -> u64 {
    u64::try_from(time.as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
#[path = "../tests/standard/delivery.rs"]
mod tests;
