use std::{
    future::{Ready, pending},
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use foundation::{
    Failure, Work,
    work::{Ended, Need, Run, Status, need, queue},
};
use serde::Deserialize;
use tokio::time::{Instant, advance, sleep, sleep_until};

use crate::{Expected, Report, cases};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WorkerCase {
    quiet: u64,
    restarts: Option<u32>,
    runs: Vec<Step>,
    #[serde(default)]
    missing: Vec<Missing>,
    frozen: Option<[u64; 2]>,
    stop_at: Option<u64>,
    stop_within: Option<u64>,
    release_at: Option<u64>,
    at: u64,
    expect: WorkerExpect,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Step {
    after: Option<u64>,
    every: Option<u64>,
    fail: Option<String>,
    crash: Option<String>,
    #[serde(default)]
    silent: bool,
    #[serde(default)]
    finish: bool,
    #[serde(default)]
    ignores_stop: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkerExpect {
    status: Option<Status>,
    runs: u32,
    ended: Option<String>,
    alive: Option<bool>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Missing {
    from: u64,
    to: Option<u64>,
    reason: String,
}

/// Goes missing and comes back when the case says so.
#[expect(clippy::disallowed_methods, reason = "it ends with the case")]
fn need_of(missing: Missing) -> Need {
    let since = Instant::now();
    let (presence, need) = need();
    if missing.from == 0 {
        presence.missing(&missing.reason);
    }
    tokio::spawn(async move {
        sleep_until(since + Duration::from_millis(missing.from)).await;
        presence.missing(missing.reason);
        if let Some(to) = missing.to {
            sleep_until(since + Duration::from_millis(to)).await;
            presence.there();
        }
    });
    need
}

struct Alive(Arc<AtomicU32>);

impl Drop for Alive {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn perform(run: Run, step: Step, alive: Alive) -> Result<(), Failure> {
    let _alive = alive;
    let ends = step.fail.is_some() || step.crash.is_some() || step.silent || step.finish;
    let until = step.after.unwrap_or_default();
    let every = step.every.unwrap_or(100);
    let mut ran = 0;
    // Counted in steps, because a program that stands still does not come closer to its next sign of life.
    while !ends || ran < until {
        if ran % every == 0 {
            run.alive();
        }
        let left = if ends { until - ran } else { 100 };
        let beat = sleep(Duration::from_millis(left.min(100)));
        if step.ignores_stop {
            beat.await;
        } else {
            tokio::select! {
                () = run.stopping() => return Ok(()),
                () = beat => {}
            }
        }
        ran += 100;
    }
    if step.silent {
        pending::<()>().await;
    }
    if let Some(reason) = step.crash {
        panic!("{reason}");
    }
    match step.fail {
        Some(reason) => Err(Failure::unavailable(reason)),
        None => Ok(()),
    }
}

fn includes(actual: &Status, expected: &Status) -> bool {
    match (actual, expected) {
        (
            Status::Waiting {
                restarts: a,
                reason: actual,
            },
            Status::Waiting {
                restarts: b,
                reason: expected,
            },
        )
        | (
            Status::Failed {
                restarts: a,
                reason: actual,
            },
            Status::Failed {
                restarts: b,
                reason: expected,
            },
        ) => a == b && actual.contains(expected),
        _ => actual == expected,
    }
}

#[tokio::test(start_paused = true)]
async fn workers() {
    let mut report = Report::default();
    for (name, case) in cases::<WorkerCase>("work", "worker") {
        let runs = Arc::new(AtomicU32::new(0));
        let alive = Arc::new(AtomicU32::new(0));
        let mut work = Work::new(Duration::from_millis(case.quiet));
        if let Some(restarts) = case.restarts {
            work = work.restarts(restarts);
        }
        for missing in case.missing {
            work = work.needs(need_of(missing));
        }
        let started = Instant::now();
        let worker = work.start({
            let (runs, alive) = (runs.clone(), alive.clone());
            move |run| {
                let index = usize::try_from(runs.fetch_add(1, Ordering::Relaxed)).unwrap();
                let step = case.runs.get(index).or(case.runs.last()).unwrap().clone();
                alive.fetch_add(1, Ordering::Relaxed);
                perform(run, step, Alive(alive.clone()))
            }
        });
        let watch = worker.watch();
        let mut ended = None;
        let mut kept = None;
        if let Some(at) = case.stop_at {
            sleep_until(started + Duration::from_millis(at)).await;
            let within = Duration::from_millis(case.stop_within.unwrap());
            ended = Some(match worker.stop(within).await {
                Ended::Itself => "itself".to_owned(),
                Ended::Forced => "forced".to_owned(),
            });
            let left = alive.load(Ordering::Relaxed);
            report.equal(&name, "alive when stopping returns", left, 0);
        } else if let Some(at) = case.release_at {
            sleep_until(started + Duration::from_millis(at)).await;
            drop(worker);
        } else {
            kept = Some(worker);
        }
        if let Some([from, to]) = case.frozen {
            sleep_until(started + Duration::from_millis(from)).await;
            advance(Duration::from_millis(to - from)).await;
        }
        sleep_until(started + Duration::from_millis(case.at)).await;
        let actual = watch.status();
        if let Some(expected) = case.expect.status
            && !includes(&actual, &expected)
        {
            report.equal(&name, "the status", actual, expected);
        }
        report.equal(
            &name,
            "runs",
            runs.load(Ordering::Relaxed),
            case.expect.runs,
        );
        report.equal(&name, "ended", ended, case.expect.ended);
        if let Some(expected) = case.expect.alive {
            report.equal(&name, "alive", alive.load(Ordering::Relaxed) > 0, expected);
        }
        drop(kept);
    }
    report.finish();
}

#[tokio::test(start_paused = true)]
async fn a_closure_that_panics_before_it_has_a_future_is_seen() {
    let broken = |_: Run| -> Ready<Result<(), Failure>> { panic!("no such file") };
    let worker = Work::new(Duration::from_secs(1)).restarts(1).start(broken);
    sleep(Duration::from_secs(1)).await;
    let expected = Status::Failed {
        restarts: 1,
        reason: "no such file".to_owned(),
    };
    assert_eq!(worker.status(), expected);
}

#[tokio::test(start_paused = true)]
async fn a_need_that_nobody_reports_on_any_more_stays_as_it_was() {
    let (presence, need) = need();
    let worker = Work::new(Duration::from_secs(1))
        .needs(need)
        .start(|run| async move {
            loop {
                run.alive();
                sleep(Duration::from_millis(100)).await;
            }
        });
    drop(presence);
    sleep(Duration::from_secs(10)).await;
    assert_eq!(worker.status(), Status::Running { restarts: 0 });
}

#[tokio::test(start_paused = true)]
async fn a_gap_that_nobody_saw_brings_back_work_that_was_given_up() {
    let (presence, need) = need();
    let runs = Arc::new(AtomicU32::new(0));
    let counted = runs.clone();
    let worker = Work::new(Duration::from_secs(1))
        .restarts(0)
        .needs(need)
        .start(move |run| {
            let first = counted.fetch_add(1, Ordering::Relaxed) == 0;
            async move {
                if first {
                    return Err(Failure::unavailable("no route to host"));
                }
                run.stopping().await;
                Ok(())
            }
        });
    sleep(Duration::from_millis(500)).await;
    assert!(matches!(worker.status(), Status::Failed { .. }));
    presence.missing("no network");
    presence.there();
    sleep(Duration::from_millis(500)).await;
    assert_eq!(worker.status(), Status::Running { restarts: 0 });
    assert_eq!(runs.load(Ordering::Relaxed), 2);
}

#[tokio::test(start_paused = true)]
async fn a_silent_run_has_ended_before_the_next_one_starts() {
    let alive = Arc::new(AtomicU32::new(0));
    let most = Arc::new(AtomicU32::new(0));
    let worker = Work::new(Duration::from_secs(1)).start({
        let (alive, most) = (alive.clone(), most.clone());
        move |_| {
            let now = alive.fetch_add(1, Ordering::Relaxed) + 1;
            most.fetch_max(now, Ordering::Relaxed);
            let alive = Alive(alive.clone());
            async move {
                pending::<()>().await;
                drop(alive);
                Ok(())
            }
        }
    });
    let mut watch = worker.watch();
    while !matches!(watch.next().await, Some(Status::Running { restarts: 2 })) {}
    tokio::task::yield_now().await;
    assert_eq!(most.load(Ordering::Relaxed), 1);
    drop(worker);
    while watch.next().await.is_some() {}
    assert!(matches!(watch.status(), Status::Running { restarts: 2 }));
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct QueueCase {
    capacity: usize,
    sends: usize,
    within: u64,
    take_at: Option<u64>,
    #[serde(default)]
    reader_gone: bool,
    expect: QueueExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct QueueExpect {
    sent: usize,
    failure: Option<Expected>,
    took: Option<[u64; 2]>,
}

#[tokio::test(start_paused = true)]
async fn queues() {
    let mut report = Report::default();
    for (name, case) in cases::<QueueCase>("work", "queue") {
        let (sender, receiver) = queue("outgoing", case.capacity);
        let mut receiver = (!case.reader_gone).then_some(receiver);
        let started = Instant::now();
        let send = async {
            for number in 0..case.sends {
                if let Err(failure) = sender
                    .send(number, Duration::from_millis(case.within))
                    .await
                {
                    return (number, Some(failure));
                }
            }
            (case.sends, None)
        };
        let take = async {
            if let (Some(at), Some(receiver)) = (case.take_at, &mut receiver) {
                sleep(Duration::from_millis(at)).await;
                receiver.recv().await;
            }
        };
        let ((sent, failure), ()) = tokio::join!(send, take);
        report.took(&name, started.elapsed(), case.expect.took);
        report.equal(&name, "sent", sent, case.expect.sent);
        report.failure(&name, failure.as_ref(), case.expect.failure.as_ref());
    }
    report.finish();
}
