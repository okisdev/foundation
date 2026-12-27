//! Runs `delivery` of the standard. The crate includes it, because only there a test can set the time of day.

use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    future::pending,
    time::Duration,
};

use foundation::{
    Failure, Kind,
    delivery::{Every, Item, Limits, Outbox, Place, deliver, periods},
};
use serde::Deserialize;
use serde_json::json;
use tokio::time::{Instant, sleep, sleep_until};

use crate::support::{Expected, Report, cases};

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, Deserialize)]
struct Text(String);

impl foundation::state::Stored for Text {
    const VERSION: u32 = 1;
}

thread_local! {
    static START: Cell<Option<Instant>> = const { Cell::new(None) };
}

fn now() -> u64 {
    let start = START.get().expect("the case has begun");
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OutboxCase {
    stored: Vec<StoredItem>,
    room: usize,
    within: u64,
    lasts: u64,
    peer: BTreeMap<String, Vec<Step>>,
    r#do: Vec<Action>,
    expect: OutboxExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredItem {
    id: String,
    #[serde(default)]
    since: u64,
    #[serde(default)]
    at: u64,
    #[serde(default)]
    tries: u32,
    failure: Option<Expected>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Step {
    #[serde(default)]
    after: u64,
    #[serde(default)]
    arrives: bool,
    unavailable: Option<String>,
    refused: Option<String>,
    retry_after: Option<u64>,
    #[serde(default)]
    hang: bool,
    #[serde(default)]
    dies: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    at: u64,
    add: Option<String>,
    #[serde(default)]
    pass: bool,
    #[serde(default)]
    once: bool,
    again: Option<String>,
    remove: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OutboxExpect {
    sent: Vec<String>,
    waiting: Vec<Waiting>,
    lost: Vec<Lost>,
    #[serde(default, deserialize_with = "present")]
    next: Option<Option<[u64; 2]>>,
    failure: Option<Expected>,
}

/// Tells `null` from a field that is left out.
fn present<'de, D: serde::Deserializer<'de>>(
    value: D,
) -> Result<Option<Option<[u64; 2]>>, D::Error> {
    Option::deserialize(value).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Waiting {
    id: String,
    tries: u32,
    due: [u64; 2],
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Lost {
    id: String,
    kind: Kind,
}

/// The other side, and the end of a program over it.
struct World {
    steps: BTreeMap<String, Vec<Step>>,
    tried: RefCell<BTreeMap<String, usize>>,
    sent: RefCell<Vec<String>>,
    died: tokio::sync::Notify,
}

impl World {
    async fn receive(&self, item: Item<Text>) -> Result<(), Failure> {
        assert_eq!(item.value.0, item.id);
        self.sent.borrow_mut().push(item.id.clone());
        let index = {
            let mut tried = self.tried.borrow_mut();
            let tried = tried.entry(item.id.clone()).or_default();
            *tried += 1;
            *tried - 1
        };
        let steps = &self.steps[&item.id];
        let step = steps.get(index).or(steps.last()).unwrap().clone();
        sleep(Duration::from_millis(step.after)).await;
        if step.dies {
            self.died.notify_one();
            pending::<()>().await;
        }
        if step.hang {
            pending::<()>().await;
        }
        if let Some(reason) = step.refused {
            return Err(Failure::refused(reason));
        }
        if let Some(reason) = step.unavailable {
            let failure = Failure::unavailable(reason);
            return Err(match step.retry_after {
                Some(wait) => failure.retry_after(Duration::from_millis(wait)),
                None => failure,
            });
        }
        assert!(step.arrives);
        Ok(())
    }

    /// Nothing when the program died over it.
    async fn pass(&self, outbox: &Outbox<Text>, limits: Limits) -> Option<Option<Duration>> {
        let pass = deliver("peer", outbox, limits, async |item| {
            self.receive(item).await
        });
        tokio::select! {
            next = pass => Some(next.unwrap()),
            () = self.died.notified() => None,
        }
    }
}

#[tokio::test(start_paused = true)]
async fn outboxes() {
    let mut report = Report::default();
    for (name, case) in cases::<OutboxCase>("delivery", "outbox") {
        let start = Instant::now();
        START.set(Some(start));
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("outbox.json");
        let stored: Vec<_> = case.stored.into_iter().map(item_of).collect();
        let stored = json!({ "version": 1, "data": stored });
        foundation::state::replace(&path, stored.to_string().as_bytes()).unwrap();
        let mut outbox = Outbox::<Text>::open(&path, case.room).unwrap();
        outbox.clock = now;
        let limits = Limits {
            within: Duration::from_millis(case.within),
            lasts: Duration::from_millis(case.lasts),
        };
        let world = World {
            steps: case.peer,
            tried: RefCell::default(),
            sent: RefCell::default(),
            died: tokio::sync::Notify::new(),
        };
        let mut next = None;
        let mut failure = None;
        for action in case.r#do {
            sleep_until(start + Duration::from_millis(action.at)).await;
            if let Some(id) = action.add {
                failure = outbox.add_as(&id, Text(id.clone())).err();
            } else if let Some(id) = action.again {
                outbox.again(&id).unwrap();
            } else if let Some(id) = action.remove {
                outbox.remove(&id).unwrap();
            } else if action.once {
                let (one, other) = (outbox.clone(), outbox.clone());
                // The one that ends last has seen everything.
                let last = Cell::new(None);
                let pass = async |outbox| last.set(world.pass(outbox, limits).await);
                tokio::join!(pass(&one), pass(&other));
                next = last.get();
            } else {
                assert!(action.pass);
                next = world.pass(&outbox, limits).await;
            }
        }
        // What a restart would find.
        let mut again = Outbox::<Text>::open(&path, case.room).unwrap();
        again.clock = now;
        report.equal(&name, "what is stored", again.items(), outbox.items());
        let expected = case.expect;
        report.equal(&name, "sent", world.sent.take(), expected.sent);
        let (lost, waiting): (Vec<_>, Vec<_>) =
            outbox.items().into_iter().partition(|item| item.is_lost);
        let names = |items: &[Item<Text>]| -> Vec<_> {
            items
                .iter()
                .map(|item| (item.id.clone(), item.tries))
                .collect()
        };
        let known = expected.waiting.iter();
        let known: Vec<_> = known.map(|item| (item.id.clone(), item.tries)).collect();
        report.equal(&name, "waiting", names(&waiting), known);
        for (item, expected) in waiting.iter().zip(&expected.waiting) {
            report.took(&name, Duration::from_millis(item.at), Some(expected.due));
        }
        let lost: Vec<_> = lost
            .into_iter()
            .map(|item| Lost {
                kind: item.failure.unwrap().kind,
                id: item.id,
            })
            .collect();
        report.equal(&name, "lost", lost, expected.lost);
        match expected.next {
            None => {}
            Some(None) => report.equal(&name, "next", next, Some(None)),
            Some(expected) => match next.flatten() {
                Some(next) => report.took(&name, next, expected),
                None => report.0.push(format!("{name}\n    nothing is next")),
            },
        }
        report.failure(&name, failure.as_ref(), expected.failure.as_ref());
    }
    report.finish();
}

fn item_of(stored: StoredItem) -> Item<Text> {
    let mut item = Item::new(stored.id.clone(), Text(stored.id), stored.since);
    item.at = stored.at;
    item.tries = stored.tries;
    item.is_lost = stored.failure.is_some();
    item.failure = stored
        .failure
        .map(|failure| Failure::new(failure.kind, failure.reason.unwrap()));
    item
}

/// It hears about a wait of a year, and asks again after a day.
#[tokio::test(start_paused = true)]
async fn nobody_waits_longer_than_a_day() {
    START.set(Some(Instant::now()));
    let folder = tempfile::tempdir().unwrap();
    let mut outbox = Outbox::<Text>::open(folder.path().join("outbox"), 1).unwrap();
    outbox.clock = now;
    outbox.add(Text("a".into())).unwrap();
    let limits = Limits {
        within: Duration::from_secs(1),
        lasts: Duration::from_secs(86_400 * 700),
    };
    let year = Duration::from_secs(86_400 * 365);
    let busy = async |_| Err(Failure::busy("come back next year", year));
    let next = deliver("peer", &outbox, limits, busy).await.unwrap();
    assert_eq!(next, Some(Duration::from_secs(86_400)));
}

/// Its time is over, and the try was cut off here.
#[tokio::test(start_paused = true)]
async fn a_try_that_was_cancelled_loses_nothing() {
    START.set(Some(Instant::now()));
    let folder = tempfile::tempdir().unwrap();
    let mut outbox = Outbox::<Text>::open(folder.path().join("outbox"), 1).unwrap();
    outbox.clock = now;
    outbox.add(Text("a".into())).unwrap();
    let limits = Limits {
        within: Duration::from_secs(1),
        lasts: Duration::ZERO,
    };
    let stops = async |_| Err(Failure::new(Kind::Cancelled, "it was closed"));
    for _ in 0..2 {
        assert!(
            deliver("peer", &outbox, limits, stops)
                .await
                .unwrap()
                .is_some()
        );
        sleep(Duration::from_secs(10)).await;
    }
    assert!(!outbox.items()[0].is_lost);
    let arrives = async |_| Ok(());
    assert_eq!(deliver("peer", &outbox, limits, arrives).await, Ok(None));
}

/// It failed before, and that reason says nothing about the try that ended the program.
#[tokio::test(start_paused = true)]
async fn a_program_that_dies_over_an_item_forgets_the_reason_before() {
    START.set(Some(Instant::now()));
    let folder = tempfile::tempdir().unwrap();
    let mut outbox = Outbox::<Text>::open(folder.path().join("outbox"), 1).unwrap();
    outbox.clock = now;
    outbox.add(Text("a".into())).unwrap();
    let second = Duration::from_secs(1);
    let limits = Limits {
        within: second,
        lasts: second * 60,
    };
    let fails = async |_| Err(Failure::unavailable("no route"));
    deliver("peer", &outbox, limits, fails).await.unwrap();
    sleep(second * 10).await;
    let dies = deliver("peer", &outbox, limits, async |_| pending().await);
    tokio::time::timeout(second / 2, dies).await.unwrap_err();
    sleep(second * 60).await;
    let never = async |_| panic!("it would end the program again");
    assert_eq!(deliver("peer", &outbox, limits, never).await, Ok(None));
    let item = outbox.items().remove(0);
    assert!(item.is_lost);
    assert_eq!(item.failure.unwrap().kind, Kind::Broken);
}

/// A database, where another program can come between a look and a change.
struct Shared(Outbox<Text>);

impl Place<Text> for Shared {
    fn now(&self) -> u64 {
        now()
    }

    async fn due(&self, now: u64, horizon: u64) -> Result<Option<Item<Text>>, Failure> {
        let due = self.0.due(now, horizon).await;
        sleep(Duration::from_millis(10)).await;
        due
    }

    async fn next(&self) -> Result<Option<u64>, Failure> {
        self.0.next().await
    }

    async fn change(&self, item: &Item<Text>, tries: u32) -> Result<bool, Failure> {
        self.0.change(item, tries).await
    }

    async fn remove(&self, id: &str) -> Result<(), Failure> {
        Place::remove(&self.0, id).await
    }
}

#[tokio::test(start_paused = true)]
async fn two_programs_that_look_at_the_same_moment_send_it_once() {
    START.set(Some(Instant::now()));
    let folder = tempfile::tempdir().unwrap();
    let mut outbox = Outbox::<Text>::open(folder.path().join("outbox"), 9).unwrap();
    outbox.clock = now;
    for id in ["a", "b", "c"] {
        outbox.add_as(id, Text(id.into())).unwrap();
    }
    let shared = Shared(outbox.clone());
    let limits = Limits {
        within: Duration::from_secs(1),
        lasts: Duration::from_secs(60),
    };
    let sent = RefCell::new(Vec::new());
    let send = async |item: Item<Text>| {
        sent.borrow_mut().push(item.id);
        sleep(Duration::from_millis(50)).await;
        Ok(())
    };
    let (one, other) = tokio::join!(
        deliver("peer", &shared, limits, &send),
        deliver("peer", &shared, limits, &send),
    );
    one.and(other).unwrap();
    let mut sent = sent.into_inner();
    sent.sort();
    assert_eq!(sent, ["a", "b", "c"]);
    assert!(outbox.items().is_empty());
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PeriodsCase {
    done: Option<u64>,
    now: u64,
    every: u64,
    offset: u64,
    most: usize,
    expect: Vec<u64>,
}

#[test]
fn regular_periods() {
    let mut report = Report::default();
    for (name, case) in cases::<PeriodsCase>("delivery", "periods") {
        let every = Every {
            period: Duration::from_millis(case.every),
            offset: case.offset,
            most: case.most,
        };
        let due = periods(case.done, case.now, every);
        report.equal(&name, "what is due", due, case.expect);
    }
    report.finish();
}

/// A pass that began before the clock was set back would find everything due again at once.
#[tokio::test(start_paused = true)]
async fn a_clock_that_is_set_back_during_a_pass_causes_no_storm() {
    const DAY: u64 = 86_400_000;
    thread_local! {
        static NOW: Cell<u64> = const { Cell::new(10 * DAY) };
    }
    let folder = tempfile::tempdir().unwrap();
    let mut outbox = Outbox::<Text>::open(folder.path().join("outbox"), 1).unwrap();
    outbox.clock = || NOW.get();
    outbox.add(Text("a".into())).unwrap();
    let limits = Limits {
        within: Duration::from_secs(1),
        lasts: Duration::from_secs(3600),
    };
    let tries = Cell::new(0);
    let sent = deliver("peer", &outbox, limits, async |_| {
        tries.set(tries.get() + 1);
        assert!(tries.get() < 5, "it is tried without a pause");
        NOW.set(9 * DAY);
        Err(Failure::unavailable("no route"))
    });
    assert!(sent.await.unwrap().is_some());
    assert_eq!(tries.get(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_item_is_given_up_once() {
    let folder = tempfile::tempdir().unwrap();
    let outbox = Outbox::<Text>::open(folder.path().join("outbox"), 9).unwrap();
    outbox.add_as("a", Text("a".into())).unwrap();
    let mut lost = outbox.items().remove(0);
    lost.is_lost = true;
    assert!(Place::change(&outbox, &lost, 0).await.unwrap());
    assert!(!Place::change(&outbox, &lost, 0).await.unwrap());
}
