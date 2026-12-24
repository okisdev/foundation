use std::{
    cell::Cell,
    future::pending,
    rc::Rc,
    time::{Duration, Instant as Clock},
};

use foundation::{
    Call, Failure, Kind, Output, Program,
    call::{self, Attempt},
};
use serde::Deserialize;
use tokio::{
    io::AsyncWriteExt,
    time::{Instant, sleep, timeout},
};

use crate::{Expected, Report, cases};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CallCase {
    within: u64,
    attempts: Option<u32>,
    limit: Option<usize>,
    cancel_at: Option<u64>,
    peer: Vec<Step>,
    expect: Expect,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Step {
    #[serde(default)]
    after: u64,
    answer: Option<String>,
    unavailable: Option<String>,
    refuse: Option<String>,
    refuse_length: Option<usize>,
    unavailable_length: Option<usize>,
    retry_after: Option<u64>,
    #[serde(default)]
    hang: bool,
    stream: Option<Stream>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stream {
    chunks: usize,
    size: usize,
    every: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Expect {
    answer: Option<String>,
    failure: Option<Expected>,
    reason_length: Option<usize>,
    attempts: Option<u32>,
    took: Option<[u64; 2]>,
    stopped: Option<bool>,
    leaves_nothing: Option<bool>,
}

/// Notes when the peer's work is cut off before its end.
struct Working {
    stopped: Rc<Cell<bool>>,
    finished: bool,
}

impl Drop for Working {
    fn drop(&mut self) {
        self.stopped.set(!self.finished);
    }
}

async fn perform(
    step: Step,
    limit: Option<usize>,
    stopped: Rc<Cell<bool>>,
) -> Result<String, Failure> {
    let mut working = Working {
        stopped,
        finished: false,
    };
    sleep(Duration::from_millis(step.after)).await;
    if step.hang {
        pending::<()>().await;
    }
    if let Some(stream) = step.stream {
        let (reader, mut writer) = tokio::io::duplex(64);
        let write = async {
            for _ in 0..stream.chunks {
                sleep(Duration::from_millis(stream.every)).await;
                writer.write_all(&vec![b'x'; stream.size]).await?;
            }
            drop(writer);
            Ok(())
        };
        let ((), answer) = tokio::try_join!(write, call::read(reader, limit.unwrap()))?;
        working.finished = true;
        return Ok(String::from_utf8(answer).unwrap());
    }
    working.finished = true;
    if let Some(reason) = step.unavailable {
        let failure = Failure::unavailable(reason);
        return Err(match step.retry_after {
            Some(wait) => failure.retry_after(Duration::from_millis(wait)),
            None => failure,
        });
    }
    if let Some(length) = step.unavailable_length {
        return Err(Failure::unavailable("x".repeat(length)));
    }
    if let Some(length) = step.refuse_length {
        return Err(Failure::refused("x".repeat(length)));
    }
    if let Some(reason) = step.refuse {
        return Err(Failure::refused(reason));
    }
    Ok(step.answer.unwrap())
}

#[tokio::test(start_paused = true)]
async fn calls() {
    let mut report = Report::default();
    for (name, case) in cases::<CallCase>("call", "call") {
        let stopped = Rc::new(Cell::new(false));
        let tried = Rc::new(Cell::new(0));
        let call = Call::to("peer", Duration::from_millis(case.within));
        let started = Instant::now();
        let operation = |attempt: Attempt| {
            tried.set(attempt.number());
            let index = usize::try_from(attempt.number() - 1).unwrap();
            let step = case.peer.get(index).or(case.peer.last()).unwrap().clone();
            perform(step, case.limit, stopped.clone())
        };
        let run = async {
            match case.attempts {
                Some(attempts) => call.repeatable(attempts).run(operation).await,
                None => call.run(operation).await,
            }
        };
        let within = Duration::from_millis(case.cancel_at.unwrap_or(u64::from(u32::MAX)));
        let result = timeout(within, run).await;
        report.took(&name, started.elapsed(), case.expect.took);
        report.equal(&name, "attempts", Some(tried.get()), case.expect.attempts);
        if let Ok(result) = result {
            let (answer, failure) = (result.as_ref().ok(), result.as_ref().err());
            report.equal(&name, "the answer", answer, case.expect.answer.as_ref());
            report.failure(&name, failure, case.expect.failure.as_ref());
            if let Some(failure) = failure {
                report.equal(&name, "attempts", failure.attempts, tried.get());
                report.equal(&name, "the peer", failure.peer.as_str(), "peer");
            }
            if let Some(length) = case.expect.reason_length {
                let actual = failure.map(|failure| failure.reason.chars().count());
                report.equal(&name, "the length of the reason", actual, Some(length));
            }
        } else {
            // Dropping the future is how Rust cancels, so nobody is left to receive a failure.
            let expected = case.expect.failure.map(|failure| failure.kind);
            report.equal(&name, "the failure", Some(Kind::Cancelled), expected);
        }
        if let Some(expected) = case.expect.stopped {
            report.equal(&name, "stopped", stopped.get(), expected);
        }
    }
    report.finish();
}

/// The runtime looks at an answer before it looks at the time.
#[tokio::test]
async fn an_answer_that_blocked_the_thread_past_the_deadline_is_late() {
    let result = Call::to("disk", Duration::from_millis(5))
        .run(|_| async {
            std::thread::sleep(Duration::from_millis(20));
            Ok(())
        })
        .await;
    assert_eq!(result.unwrap_err().kind, Kind::Timeout);
}

/// Only the end of the call repeats the reason from before. A deadline further in has its own.
#[tokio::test(start_paused = true)]
async fn a_shorter_deadline_inside_keeps_its_words() {
    let failure = Call::to("peer", Duration::from_secs(60))
        .repeatable(2)
        .run(|attempt| async move {
            if attempt.number() == 1 {
                return Err(Failure::unavailable("starting"));
            }
            let within = Duration::from_millis(50);
            Call::to("disk", within)
                .run(|_| pending::<Result<(), _>>())
                .await
        })
        .await
        .unwrap_err();
    assert_eq!(failure.to_string(), "disk: no answer within 50 ms");
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgramCase {
    within: u64,
    limit: Option<usize>,
    script: Option<String>,
    expect: Expect,
}

/// Whether a process with this mark in its arguments is still alive.
async fn left_behind(mark: &str) -> bool {
    let search = Program::new("pgrep").args(["-f", mark]);
    match search.run(Duration::from_secs(5), 64 * 1024).await {
        Ok(_) => true,
        Err(failure) => {
            // Its way to say that nothing was found. Anything else means that nobody looked.
            assert_eq!(failure.reason, "it ended with exit status: 1");
            false
        }
    }
}

#[tokio::test]
async fn programs() {
    let mut report = Report::default();
    for (index, (name, case)) in cases::<ProgramCase>("call", "program")
        .into_iter()
        .enumerate()
    {
        let mark = format!("foundation-{}-{index}", std::process::id());
        let program = match &case.script {
            Some(script) => Program::new("sh").args(["-c", script, &mark]),
            None => Program::new("a-program-that-does-not-exist"),
        };
        let started = Clock::now();
        let result = program
            .run(
                Duration::from_millis(case.within),
                case.limit.unwrap_or(64 * 1024),
            )
            .await;
        report.took(&name, started.elapsed(), case.expect.took);
        let text = result.and_then(Output::text);
        report.failure(&name, text.as_ref().err(), case.expect.failure.as_ref());
        report.equal(&name, "the answer", text.ok(), case.expect.answer);
        if case.expect.leaves_nothing == Some(true) {
            let deadline = Clock::now() + Duration::from_secs(5);
            while left_behind(&mark).await && Clock::now() < deadline {
                sleep(Duration::from_millis(20)).await;
            }
            report.equal(&name, "left behind", left_behind(&mark).await, false);
        }
    }
    report.finish();
}
