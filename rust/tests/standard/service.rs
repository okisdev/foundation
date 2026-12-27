use std::{
    cell::Cell,
    future::pending,
    io::{Error, ErrorKind},
    pin::Pin,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};

use foundation::{
    About, Failure, Kind,
    service::{Away, Count, Counts, Deeds, DeedsHere, Known, Tries, once, receive, told},
};
use serde::Deserialize;
use serde_json::{Map, Value};
use tokio::{
    io::{AsyncRead, ReadBuf},
    time::{Instant, Sleep, sleep, sleep_until, timeout},
};

use crate::{Expected, Report, cases, support::Happened};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BodyCase {
    limit: usize,
    within: u64,
    announced: Option<u64>,
    chunks: u64,
    size: usize,
    every: u64,
    expect: BodyExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BodyExpect {
    size: Option<usize>,
    failure: Option<Expected>,
    took: Option<[u64; 2]>,
    read: Option<u64>,
}

/// A sender whose pieces are made when somebody reads them.
struct Pieces {
    left: u64,
    size: usize,
    every: Duration,
    next: Pin<Box<Sleep>>,
    kept: usize,
    read: Arc<AtomicU64>,
}

impl AsyncRead for Pieces {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.kept == 0 {
            if self.left == 0 {
                return Poll::Ready(Ok(()));
            }
            std::task::ready!(self.next.as_mut().poll(context));
            self.left -= 1;
            self.kept = self.size;
            self.read.fetch_add(1, Ordering::Relaxed);
            let next = Instant::now() + self.every;
            self.next.as_mut().reset(next);
        }
        let count = self.kept.min(buffer.remaining());
        buffer.put_slice(&vec![b'x'; count]);
        self.kept -= count;
        Poll::Ready(Ok(()))
    }
}

#[tokio::test(start_paused = true)]
async fn bodies() {
    let mut report = Report::default();
    for (name, case) in cases::<BodyCase>("service", "body") {
        let read = Arc::new(AtomicU64::new(0));
        let every = Duration::from_millis(case.every);
        let pieces = Pieces {
            left: case.chunks,
            size: case.size,
            every,
            next: Box::pin(sleep(every)),
            kept: 0,
            read: read.clone(),
        };
        let started = Instant::now();
        let within = Duration::from_millis(case.within);
        let body = receive(pieces, case.announced, case.limit, within).await;
        report.took(&name, started.elapsed(), case.expect.took);
        report.failure(&name, body.as_ref().err(), case.expect.failure.as_ref());
        if let Err(failure) = &body {
            report.equal(&name, "the peer", failure.peer.as_str(), "");
        }
        let size = body.ok().map(|body| body.len());
        report.equal(&name, "the size", size, case.expect.size);
        if let Some(most) = case.expect.read {
            let read = read.load(Ordering::Relaxed);
            report.equal(&name, "read too much", read > most, false);
        }
    }
    report.finish();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TriesCase {
    most: u32,
    per: u64,
    away: Option<String>,
    tries: Vec<Try>,
    expect: Vec<TriesExpect>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Try {
    at: u64,
    count: usize,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TriesExpect {
    admitted: usize,
    retry_after: Option<[u64; 2]>,
}

struct Unreachable;

impl Counts for Unreachable {
    async fn count(&self, _: &str, _: Duration) -> Result<Count, Failure> {
        Err(Failure::unavailable("connection refused"))
    }
}

struct Hanging;

impl Counts for Hanging {
    async fn count(&self, _: &str, _: Duration) -> Result<Count, Failure> {
        pending().await
    }
}

const SECOND: Duration = Duration::from_secs(1);

#[tokio::test(start_paused = true)]
async fn counted_tries() {
    let mut report = Report::default();
    for (name, case) in cases::<TriesCase>("service", "tries") {
        let per = Duration::from_millis(case.per);
        let started = Instant::now();
        let here = Tries::new(case.most, per);
        let away = case.away.map(|away| match away.as_str() {
            "admit" => Away::Admit,
            "refuse" => Away::Refuse,
            other => panic!("{name}: {other}"),
        });
        let away = away.map(|away| Tries::shared(Unreachable, case.most, per, SECOND, away));
        assert_eq!(case.tries.len(), case.expect.len());
        for (one, expected) in case.tries.into_iter().zip(case.expect) {
            sleep_until(started + Duration::from_millis(one.at)).await;
            let mut admitted = 0;
            for _ in 0..one.count {
                let counted = match &away {
                    Some(away) => away.count(&one.name).await,
                    None => here.count(&one.name).await,
                };
                let Err(failure) = counted else {
                    admitted += 1;
                    continue;
                };
                let is_busy = away.is_none();
                report.equal(&name, "busy", failure.is_busy(), is_busy);
                if let Some(wait) = expected.retry_after {
                    report.took(&name, failure.named_wait().unwrap(), Some(wait));
                }
            }
            report.equal(&name, "admitted", admitted, expected.admitted);
        }
    }
    report.finish();
}

#[tokio::test(start_paused = true)]
async fn a_count_that_hangs_is_away() {
    let tries = |away| Tries::shared(Hanging, 5, SECOND, SECOND, away);
    assert_eq!(tries(Away::Admit).count("a").await, Ok(()));
    let failure = tries(Away::Refuse).count("a").await.unwrap_err();
    assert_eq!(failure.kind, Kind::Unavailable);
}

/// Whoever makes up names neither fills the memory nor resets the count of another one.
#[tokio::test(start_paused = true)]
async fn made_up_names_open_nothing() {
    let tries = Tries::new(1, SECOND);
    tries.count("somebody").await.unwrap();
    for number in 1..100_000 {
        tries.count(&number.to_string()).await.unwrap();
    }
    assert!(!tries.count("one more").await.unwrap_err().is_busy());
    assert!(tries.count("somebody").await.unwrap_err().is_busy());
    sleep(SECOND).await;
    tries.count("one more").await.unwrap();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OnceCase {
    within: u64,
    asks: Vec<Ask>,
    expect: OnceExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ask {
    at: u64,
    name: String,
    content: String,
    after: u64,
    answer: Option<String>,
    failure: Option<Expected>,
    #[serde(default)]
    dies: bool,
    leaves: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OnceExpect {
    asks: Vec<AskExpect>,
    done: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AskExpect {
    answer: Option<String>,
    failure: Option<Expected>,
}

#[tokio::test(start_paused = true)]
async fn asked_twice() {
    let mut report = Report::default();
    for (name, case) in cases::<OnceCase>("service", "once") {
        let deeds = DeedsHere::new(Duration::from_secs(3600));
        let done = Rc::new(Cell::new(0));
        let started = Instant::now();
        let within = Duration::from_millis(case.within);
        let asks = tokio::task::LocalSet::new();
        assert_eq!(case.asks.len(), case.expect.asks.len());
        let running: Vec<_> = case
            .asks
            .into_iter()
            .map(|ask| {
                let (deeds, done) = (deeds.clone(), done.clone());
                asks.spawn_local(async move {
                    sleep_until(started + Duration::from_millis(ask.at)).await;
                    let after = Duration::from_millis(ask.after);
                    let work = || async {
                        done.set(done.get() + 1);
                        if ask.dies {
                            pending::<()>().await;
                        }
                        sleep(after).await;
                        match (ask.failure, ask.answer) {
                            (Some(failure), _) => {
                                Err(Failure::new(failure.kind, failure.reason.unwrap()))
                            }
                            (None, answer) => Ok(answer.unwrap()),
                        }
                    };
                    let answer = once(&deeds, &ask.name, &ask.content, within, work);
                    let leaves = ask.leaves.map(Duration::from_millis);
                    let leaves = leaves.or(ask.dies.then_some(after));
                    timeout(leaves.unwrap_or(Duration::MAX), answer).await.ok()
                })
            })
            .collect();
        asks.await;
        for (ask, expected) in running.into_iter().zip(case.expect.asks) {
            let answer: Option<Result<String, Failure>> = ask.await.unwrap();
            let failure = answer.as_ref().and_then(|answer| answer.as_ref().err());
            report.failure(&name, failure, expected.failure.as_ref());
            let answer = answer.and_then(Result::ok);
            report.equal(&name, "the answer", answer, expected.answer);
        }
        report.equal(&name, "done", done.get(), case.expect.done);
    }
    report.finish();
}

/// Nobody knows what was done, so the next one does not do it beside that.
#[tokio::test(start_paused = true)]
async fn work_that_was_cut_off_keeps_its_name() {
    let deeds = DeedsHere::new(SECOND * 60);
    let slow = || async {
        sleep(SECOND * 9).await;
        Ok("late".to_owned())
    };
    let failure = once(&deeds, "a", "x", SECOND, slow).await.unwrap_err();
    assert_eq!((failure.kind, told(&failure).status), (Kind::Timeout, 504));
    // An answer that JSON cannot hold was given all the same.
    let odd = || async { Ok(std::collections::BTreeMap::from([(vec![1], 2)])) };
    assert!(once(&deeds, "b", "x", SECOND, odd).await.is_ok());
    let again = once::<String, _>(&deeds, "b", "x", SECOND, || async { Ok("again".into()) });
    assert_eq!(again.await.unwrap_err().kind, Kind::Unavailable);
}

/// A place that hangs holds nobody up for longer than the work may take.
#[tokio::test(start_paused = true)]
async fn a_place_that_hangs_ends_the_wait() {
    use foundation::service::{Deeds, Known};
    use serde_json::Value;
    /// Whether it still begins something.
    struct Stuck(bool);
    impl Deeds for Stuck {
        async fn begin(&self, _: &str, _: &str, _: Duration) -> Result<Known, Failure> {
            if self.0 {
                return Ok(Known::Yours(1));
            }
            pending().await
        }
        async fn finish(&self, _: &str, _: u64, _: Value) -> Result<(), Failure> {
            pending().await
        }
        async fn forget(&self, _: &str, _: u64) -> Result<(), Failure> {
            pending().await
        }
    }
    let work = || async { Ok(1) };
    let late = once(&Stuck(false), "a", "x", SECOND, work).await;
    assert_eq!(late.unwrap_err().kind, Kind::Timeout);
    assert_eq!(once(&Stuck(true), "a", "x", SECOND, work).await, Ok(1));
}

/// It came back after its time was over and somebody else had begun.
#[tokio::test(start_paused = true)]
async fn whoever_is_late_does_not_answer_for_the_next_one() {
    use foundation::service::{Deeds, Known};
    let deeds = DeedsHere::new(SECOND * 60);
    let Known::Yours(first) = deeds.begin("a", "x", SECOND).await.unwrap() else {
        panic!("it was new");
    };
    sleep(SECOND).await;
    let Known::Yours(second) = deeds.begin("a", "x", SECOND).await.unwrap() else {
        panic!("the first one was over");
    };
    deeds.finish("a", first, "late".into()).await.unwrap();
    deeds.forget("a", first).await.unwrap();
    let known = deeds.begin("a", "x", SECOND).await.unwrap();
    assert_eq!(known, Known::UnderWay);
    deeds.finish("a", second, "right".into()).await.unwrap();
    let known = deeds.begin("a", "x", SECOND).await.unwrap();
    assert_eq!(known, Known::Done("right".into()));
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatusCase {
    failure: Inside,
    expect: StatusExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Inside {
    kind: Kind,
    reason: String,
    about: Option<About>,
    code: Option<String>,
    #[serde(default)]
    with: Map<String, Value>,
    #[serde(default)]
    raw: bool,
    peer: Option<String>,
    retry_after: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StatusExpect {
    status: u16,
    failure: Expected,
    retry_after: Option<u64>,
}

#[test]
fn statuses() {
    let mut report = Report::default();
    for (name, case) in cases::<StatusCase>("service", "status") {
        let happened = case.failure;
        let wait = happened.retry_after.map(Duration::from_millis);
        let mut failure = if happened.raw {
            let kind = match happened.kind {
                Kind::Refused => ErrorKind::PermissionDenied,
                _ => ErrorKind::ConnectionReset,
            };
            let mut raw = Failure::from(Error::new(kind, happened.reason));
            raw.about = happened.about;
            raw
        } else {
            Failure::from(Happened {
                kind: happened.kind,
                reason: happened.reason,
                about: happened.about,
                code: happened.code,
                with: happened.with,
                peer: None,
                id: None,
            })
        };
        if let Some(wait) = wait {
            failure = failure.retry_after(wait);
        }
        assert_eq!(failure.kind, happened.kind);
        failure.peer = happened.peer.unwrap_or_default();
        let told = told(&failure);
        report.equal(&name, "the status", told.status, case.expect.status);
        let nothing = case.expect.failure.reason.as_deref() == Some("");
        report.equal(
            &name,
            "says nothing",
            told.failure.reason.is_empty(),
            nothing,
        );
        let has_id = nothing && happened.kind != Kind::Cancelled;
        report.equal(&name, "has an id", told.failure.id.is_some(), has_id);
        report.failure(&name, Some(&told.failure), Some(&case.expect.failure));
        let wait = case.expect.retry_after;
        report.equal(&name, "the wait", told.retry_after, wait);
    }
    report.finish();
}

/// The time of the work begins with the note, so a slow place does not let two of them run side by side.
#[tokio::test(start_paused = true)]
async fn a_slow_place_does_not_let_two_do_it_at_once() {
    struct Slow(DeedsHere);

    impl Deeds for Slow {
        async fn begin(
            &self,
            name: &str,
            content: &str,
            within: Duration,
        ) -> Result<Known, Failure> {
            let known = self.0.begin(name, content, within).await;
            sleep(Duration::from_millis(100)).await;
            known
        }

        async fn finish(&self, name: &str, number: u64, answer: Value) -> Result<(), Failure> {
            self.0.finish(name, number, answer).await
        }

        async fn forget(&self, name: &str, number: u64) -> Result<(), Failure> {
            self.0.forget(name, number).await
        }
    }

    let deeds = Slow(DeedsHere::new(Duration::from_secs(60)));
    let within = Duration::from_millis(300);
    let work = || async {
        sleep(Duration::from_millis(290)).await;
        Ok(1)
    };
    let first = once(&deeds, "a", "x", within, work).await.unwrap_err();
    assert_eq!(
        (first.kind, first.peer.as_str()),
        (Kind::Timeout, "the work")
    );
}

#[test]
fn a_wait_without_end_has_a_number() {
    let told = told(&Failure::busy("too many tries", Duration::MAX));
    assert_eq!(told.retry_after, Some(u64::MAX));
}

#[tokio::test]
async fn a_long_name_does_not_fill_the_memory() {
    let tries = Tries::new(1, Duration::from_secs(1));
    let failure = tries.count(&"x".repeat(2000)).await.unwrap_err();
    assert!(!failure.is_busy());
}
