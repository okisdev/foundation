//! Others ask this program: who may, how much and how often, and what they hear.

use std::{
    collections::HashMap,
    hash::{BuildHasher, RandomState},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::{
    io::AsyncRead,
    time::{Instant, timeout, timeout_at},
};

use crate::{
    Failure, Kind,
    call::{read, too_large},
};

/// How many names one process remembers. Whoever makes names up must not fill its memory.
const MOST_NAMES: usize = 100_000;
/// Whoever asks chooses the names, so they do not fill the memory with long ones.
const LONGEST_NAME: usize = 1024;

/// Reads what somebody sent, `within` this time, and stops once it passes `limit` bytes. `announced` is the size that the sender names, if it does.
///
/// Its failures name no peer, because they are those of whoever asks. See [`told`].
pub async fn receive(
    reader: impl AsyncRead + Unpin,
    announced: Option<u64>,
    limit: usize,
    within: Duration,
) -> Result<Vec<u8>, Failure> {
    let too_large = || too_large("body", limit);
    if announced.is_some_and(|size| usize::try_from(size).is_ok_and(|size| size > limit)) {
        return Err(too_large());
    }
    match timeout(within, read(reader, limit)).await {
        Ok(Err(failure)) if failure.kind == Kind::TooLarge => Err(too_large()),
        Ok(body) => body,
        Err(_) => {
            let reason = format!("it did not arrive within {} ms", within.as_millis());
            Err(Failure::new(Kind::Timeout, reason))
        }
    }
}

/// How often something was tried under one name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Count {
    /// The number of tries, with this one.
    pub tries: u32,
    /// When it starts again at zero.
    pub ends_in: Duration,
}

/// Where tries are counted, such as a database that several processes share.
pub trait Counts: Send + Sync {
    /// Counts one more try under this name, and starts at zero `per` this time after the first one. Both in one step, so that of a hundred at once each one gets a number of its own.
    fn count(
        &self,
        name: &str,
        per: Duration,
    ) -> impl Future<Output = Result<Count, Failure>> + Send;
}

/// What happens to a try when the count cannot be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Away {
    /// It goes ahead. For something harmless.
    Admit,
    /// It is refused. For a login, because an outage would open it for guessing.
    Refuse,
}

/// How often something may be tried under one name, such as a guess at the password of an account.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Failure, service::Tries};
/// # async fn login(name: &str) -> Result<(), Failure> {
/// let tries = Tries::new(5, Duration::from_secs(15 * 60));
/// // Before the password is looked at.
/// tries.count(name).await?;
/// # Ok(())
/// # }
/// ```
#[derive(Clone, Debug)]
pub struct Tries<C = CountsHere> {
    counts: C,
    most: u32,
    per: Duration,
    within: Duration,
    away: Away,
}

impl Tries {
    /// So many tries in this time, counted in this process. Its clones share the count.
    pub fn new(most: u32, per: Duration) -> Self {
        // It never waits, and refuses when it has no room for one more name.
        Self::shared(
            CountsHere::default(),
            most,
            per,
            Duration::MAX,
            Away::Refuse,
        )
    }
}

impl<C: Counts> Tries<C> {
    /// The same with a count that lies somewhere else, which has to answer `within` this time.
    pub fn shared(counts: C, most: u32, per: Duration, within: Duration, away: Away) -> Self {
        Self {
            counts,
            most,
            per,
            within,
            away,
        }
    }

    /// Counts a try, and refuses it when it is one too many. Call it before the try is judged. The refusal says when the next one makes sense, see [`Failure::busy`].
    pub async fn count(&self, name: &str) -> Result<(), Failure> {
        match timeout(self.within, self.counts.count(name, self.per)).await {
            Ok(Ok(count)) if count.tries <= self.most => Ok(()),
            Ok(Ok(count)) => Err(Failure::busy("too many tries", count.ends_in)),
            Ok(Err(_)) | Err(_) if self.away == Away::Admit => Ok(()),
            Ok(Err(failure)) => {
                let reason = format!("the tries cannot be counted: {failure}");
                Err(Failure::unavailable(reason))
            }
            Err(_) => Err(Failure::unavailable("the tries were not counted in time")),
        }
    }
}

/// Counts the tries in this process.
///
/// It has room for 100,000 names. While all of them are taken it counts no new one, because forgetting one would open that name for guessing.
#[derive(Clone, Debug, Default)]
pub struct CountsHere(Arc<Mutex<Names<u32>>>);

impl Counts for CountsHere {
    async fn count(&self, name: &str, per: Duration) -> Result<Count, Failure> {
        let mut names = lock(&self.0);
        let now = Instant::now();
        let (tries, until) = names.entry(name, now, || (0, after(now, per)))?;
        *tries = tries.saturating_add(1);
        Ok(Count {
            tries: *tries,
            ends_in: until.saturating_duration_since(now),
        })
    }
}

/// What this process remembers under a name until a moment.
#[derive(Debug)]
struct Names<T> {
    known: HashMap<String, (T, Instant)>,
    /// Nothing can be forgotten before this.
    next: Option<Instant>,
}

impl<T> Default for Names<T> {
    fn default() -> Self {
        Self {
            known: HashMap::new(),
            next: None,
        }
    }
}

impl<T> Names<T> {
    fn get(&self, name: &str, now: Instant) -> Option<&(T, Instant)> {
        self.known.get(name).filter(|(_, until)| *until > now)
    }

    /// What is known under this name, or something new.
    fn entry(
        &mut self,
        name: &str,
        now: Instant,
        new: impl FnOnce() -> (T, Instant),
    ) -> Result<&mut (T, Instant), Failure> {
        if self.get(name, now).is_none() {
            if name.len() > LONGEST_NAME {
                let reason = format!("the name is longer than {LONGEST_NAME} bytes");
                return Err(Failure::refused(reason));
            }
            self.make_room(now)?;
            let new = new();
            self.next = Some(self.next.map_or(new.1, |next| next.min(new.1)));
            self.known.insert(name.to_owned(), new);
        }
        self.known
            .get_mut(name)
            .ok_or_else(|| Failure::broken("it was forgotten at once"))
    }

    /// Forgets what is over. It looks through all of them only when one is.
    fn make_room(&mut self, now: Instant) -> Result<(), Failure> {
        let is_large = self.known.len() >= self.known.capacity() || self.known.len() >= MOST_NAMES;
        if is_large && self.next.is_some_and(|next| next <= now) {
            self.known.retain(|_, (_, until)| *until > now);
            self.next = self.known.values().map(|(_, until)| *until).min();
        }
        if self.known.len() >= MOST_NAMES {
            let reason = format!("it remembers {MOST_NAMES} names already");
            return Err(Failure::unavailable(reason));
        }
        Ok(())
    }
}

/// What is known about something that is asked for under a name.
#[derive(Clone, Debug, PartialEq)]
pub enum Known {
    /// Nobody has done it, and now it is yours. The number tells you apart from whoever comes after your time.
    Yours(u64),
    /// Somebody is at it.
    UnderWay,
    /// It was done, and this was the answer.
    Done(Value),
    /// The name was used for something else.
    Another,
}

/// Where it is written down what was done, such as a table of a database.
pub trait Deeds: Send + Sync {
    /// Looks the name up. When nobody has done it, or whoever began did not finish `within` their time, it is written down as begun. Both in one step.
    fn begin(
        &self,
        name: &str,
        content: &str,
        within: Duration,
    ) -> impl Future<Output = Result<Known, Failure>> + Send;

    /// Keeps the answer, if the number is still the one from [`Known::Yours`].
    fn finish(
        &self,
        name: &str,
        number: u64,
        answer: Value,
    ) -> impl Future<Output = Result<(), Failure>> + Send;

    /// Forgets the name, if the number is still the one from [`Known::Yours`].
    fn forget(&self, name: &str, number: u64) -> impl Future<Output = Result<(), Failure>> + Send;
}

/// Does something that was asked for under a name, unless it was done already. Then it answers with what came of it the first time.
///
/// `content` is what was asked for, or its digest, and the same name with another one is refused. `within` is the time for the work. Only a failure of the work itself frees the name at once. When the program dies over it, the work takes too long, or the future is dropped, nobody knows what was done, and the next one can do it after that time.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Failure, service::{DeedsHere, once}};
/// # async fn charge() -> Result<String, Failure> { Ok("paid".into()) }
/// # async fn pay(key: &str, body: &str) -> Result<String, Failure> {
/// let deeds = DeedsHere::new(Duration::from_secs(24 * 3600));
/// once(&deeds, key, body, Duration::from_secs(30), || charge()).await
/// # }
/// ```
pub async fn once<A, W>(
    deeds: &impl Deeds,
    name: &str,
    content: &str,
    within: Duration,
    work: impl FnOnce() -> W,
) -> Result<A, Failure>
where
    A: Serialize + DeserializeOwned,
    W: Future<Output = Result<A, Failure>>,
{
    // Its time in the place begins no earlier than this, so the work has ended when somebody else may begin.
    let end = after(Instant::now(), within);
    let begun = timeout_at(end, deeds.begin(name, content, within)).await;
    let number = match begun.unwrap_or_else(|_| Err(late("what was done", within)))? {
        Known::Yours(number) => number,
        Known::UnderWay => return Err(Failure::unavailable("it is under way")),
        Known::Done(answer) => {
            return serde_json::from_value(answer)
                .map_err(|error| Failure::broken(format!("the answer makes no sense: {error}")));
        }
        Known::Another => {
            let reason = "this name was used for another content";
            return Err(Failure::refused(reason));
        }
    };
    // Of work that was cut off nobody knows what was done, so the name stays until its time is over.
    let done = timeout_at(end, work())
        .await
        .map_err(|_| late("the work", within))?;
    let noted = async {
        match &done {
            Ok(answer) => match serde_json::to_value(answer) {
                Ok(answer) => deeds.finish(name, number, answer).await,
                Err(_) => Ok(()),
            },
            Err(_) => deeds.forget(name, number).await,
        }
    };
    // What was done is done, also when that cannot be written down. A repeat finds it under way then, and after its time does it again.
    let _ = timeout(within, noted).await;
    done
}

/// It names a peer, because whoever asks could not have been faster.
fn late(peer: &str, within: Duration) -> Failure {
    let reason = format!("no answer within {} ms", within.as_millis());
    Failure::new(Kind::Timeout, reason).by(peer, 1)
}

/// Remembers in this process what was done. It is forgotten when the process ends.
///
/// It has room for 100,000 names. While all of them are taken, a new one is `unavailable`.
#[derive(Clone, Debug)]
pub struct DeedsHere {
    keeps: Duration,
    names: Arc<Mutex<Written>>,
}

/// Two numbers and the length of a content, because a content can be large. Whoever sends one does not know the keys, and cannot make up another with the same.
type Digest = (usize, u64, u64);

#[derive(Debug, Default)]
struct Written {
    last: u64,
    keys: [RandomState; 2],
    known: Names<Deed>,
}

#[derive(Debug)]
struct Deed {
    number: u64,
    content: Digest,
    answer: Option<Value>,
}

impl DeedsHere {
    /// Keeps each answer this long.
    pub fn new(keeps: Duration) -> Self {
        Self {
            keeps,
            names: Arc::default(),
        }
    }
}

impl Deeds for DeedsHere {
    async fn begin(&self, name: &str, content: &str, within: Duration) -> Result<Known, Failure> {
        let mut names = lock(&self.names);
        let now = Instant::now();
        let [one, two] = &names.keys;
        let content = (content.len(), one.hash_one(content), two.hash_one(content));
        if let Some((deed, _)) = names.known.get(name, now) {
            return Ok(match &deed.answer {
                _ if deed.content != content => Known::Another,
                Some(answer) => Known::Done(answer.clone()),
                None => Known::UnderWay,
            });
        }
        let number = names.last + 1;
        names.last = number;
        let deed = Deed {
            number,
            content,
            answer: None,
        };
        names
            .known
            .entry(name, now, || (deed, after(now, within)))?;
        Ok(Known::Yours(number))
    }

    async fn finish(&self, name: &str, number: u64, answer: Value) -> Result<(), Failure> {
        let until = after(Instant::now(), self.keeps);
        let mut names = lock(&self.names);
        if let Some((deed, ends)) = names.known.known.get_mut(name)
            && deed.number == number
        {
            deed.answer = Some(answer);
            *ends = until;
        }
        Ok(())
    }

    async fn forget(&self, name: &str, number: u64) -> Result<(), Failure> {
        let mut names = lock(&self.names);
        let is_mine = |(deed, _): &(Deed, Instant)| deed.number == number;
        if names.known.known.get(name).is_some_and(is_mine) {
            names.known.known.remove(name);
        }
        Ok(())
    }
}

/// What whoever asked over HTTP hears of a failure. Everything else is for the log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Told {
    /// The status of the answer.
    pub status: u16,
    /// What to say about it, when it is the business of whoever asked.
    pub reason: Option<String>,
    /// The seconds for `Retry-After`.
    pub retry_after: Option<u64>,
}

/// Turns a failure into an answer over HTTP.
///
/// One that names a peer is the failure of that peer, and not of the request. An error of the system is not either, so its words stay here.
pub fn told(failure: &Failure) -> Told {
    let is_ours = failure.peer.is_empty();
    let (status, is_told) = match failure.kind {
        Kind::Timeout if is_ours => (408, true),
        Kind::Timeout => (504, false),
        Kind::Unavailable if is_ours && failure.is_busy() => (429, true),
        Kind::Unavailable => (503, false),
        _ if !is_ours => (502, false),
        Kind::Refused | Kind::TooLarge if failure.is_raw() => (500, false),
        Kind::Refused if failure.is_denied() => (403, true),
        Kind::Refused => (400, true),
        Kind::TooLarge => (413, true),
        Kind::Broken => (500, false),
        Kind::Cancelled => (499, false),
    };
    let wait = failure.named_wait().filter(|_| is_ours);
    Told {
        status,
        reason: is_told.then(|| failure.reason.clone()),
        retry_after: wait.map(|wait| {
            wait.as_secs()
                .saturating_add(u64::from(wait.subsec_nanos() > 0))
        }),
    }
}

fn after(now: Instant, time: Duration) -> Instant {
    const FAR_AWAY: Duration = Duration::from_secs(86_400 * 365 * 30);
    now + time.min(FAR_AWAY)
}

/// A thread that panicked while it held one of these left nothing half done.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
