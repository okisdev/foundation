use std::{
    cell::Cell,
    future::pending,
    io,
    pin::Pin,
    rc::Rc,
    task::{Context, Poll},
    time::Duration,
};

use foundation::{
    Call, Failure, Kind,
    call::{self, Attempt, Pace},
};
use serde::Deserialize;
use tokio::{
    io::{AsyncRead, AsyncWriteExt, DuplexStream, ReadBuf},
    time::{Instant, sleep, sleep_until, timeout},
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

#[cfg(unix)]
mod programs {
    use std::{ffi::OsStr, path::Path, time::Instant as Clock};

    use foundation::{Output, Program};

    use super::*;

    /// What `program` and `lines` run.
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct ProgramCase {
        /// The deadline of `program`.
        #[serde(default)]
        within: u64,
        /// The longest silence of `lines`.
        #[serde(default)]
        quiet: u64,
        limit: Option<usize>,
        script: Option<String>,
        input: Option<String>,
        input_length: Option<usize>,
        #[serde(default)]
        accept: Vec<i32>,
        #[serde(default)]
        errors: bool,
        stop_after: Option<usize>,
        expect: ProgramExpect,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct ProgramExpect {
        answer: Option<String>,
        answer_length: Option<usize>,
        status: Option<i32>,
        #[serde(default)]
        lines: Vec<String>,
        failure: Option<Expected>,
        took: Option<[u64; 2]>,
        wrote: Option<String>,
        leaves_nothing: Option<bool>,
    }

    impl ProgramCase {
        fn program(&self, mark: &str, file: &Path) -> Program {
            let program = match &self.script {
                Some(script) => Program::new("sh").args([
                    OsStr::new("-c"),
                    script.as_ref(),
                    mark.as_ref(),
                    file.as_os_str(),
                ]),
                None => Program::new("a-program-that-does-not-exist"),
            };
            let long = self.input_length.map(|length| "x".repeat(length));
            let input = self.input.clone().or(long).unwrap_or_default();
            program.input(input).accept(self.accept.clone())
        }
    }

    impl ProgramExpect {
        /// What is true once everything has come to its end.
        async fn check(&self, report: &mut Report, name: &str, mark: &str, file: &Path) {
            let deadline = Clock::now() + Duration::from_secs(60);
            let wrote = || std::fs::read_to_string(file).ok();
            while self.wrote.is_some() && wrote() != self.wrote && Clock::now() < deadline {
                sleep(Duration::from_millis(20)).await;
            }
            report.equal(name, "what it wrote", wrote(), self.wrote.clone());
            if self.leaves_nothing == Some(true) {
                while left_behind(mark).await && Clock::now() < deadline {
                    sleep(Duration::from_millis(20)).await;
                }
                report.equal(name, "left behind", left_behind(mark).await, false);
            }
        }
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
        let folder = tempfile::tempdir().unwrap();
        for (index, (name, case)) in cases::<ProgramCase>("call", "program")
            .into_iter()
            .enumerate()
        {
            let mark = format!("foundation-{}-{index}", std::process::id());
            let file = folder.path().join(&mark);
            let within = Duration::from_millis(case.within);
            let started = Clock::now();
            let result = case
                .program(&mark, &file)
                .run(within, case.limit.unwrap_or(64 * 1024))
                .await;
            let expected = &case.expect;
            report.took(&name, started.elapsed(), expected.took);
            if let Some(status) = expected.status {
                let actual = result.as_ref().ok().map(|output| output.status);
                report.equal(&name, "the status", actual, Some(status));
            }
            let text = result.and_then(Output::text);
            report.failure(&name, text.as_ref().err(), expected.failure.as_ref());
            if let Some(length) = expected.answer_length {
                let actual = text.as_ref().ok().map(String::len);
                report.equal(&name, "the size of the answer", actual, Some(length));
            } else {
                let answer = expected.answer.clone();
                report.equal(&name, "the answer", text.ok(), answer);
            }
            expected.check(&mut report, &name, &mark, &file).await;
        }
        report.finish();
    }

    #[tokio::test]
    async fn lines() {
        let mut report = Report::default();
        let folder = tempfile::tempdir().unwrap();
        for (index, (name, case)) in cases::<ProgramCase>("call", "lines")
            .into_iter()
            .enumerate()
        {
            let mark = format!("foundation-lines-{}-{index}", std::process::id());
            let file = folder.path().join(&mark);
            let mut program = case.program(&mark, &file);
            if case.errors {
                program = program.with_errors();
            }
            let quiet = Duration::from_millis(case.quiet);
            let started = Clock::now();
            let mut read = Vec::new();
            let ended = match program.lines(quiet, case.limit.unwrap_or(64 * 1024)) {
                Err(failure) => Err(failure),
                Ok(mut lines) => loop {
                    if case.stop_after == Some(read.len()) {
                        break Ok(());
                    }
                    match lines.next().await {
                        Ok(Some(line)) => read.push(line),
                        Ok(None) => break Ok(()),
                        Err(failure) => {
                            // It stays over.
                            report.equal(&name, "after the end", lines.next().await, Ok(None));
                            break Err(failure);
                        }
                    }
                },
            };
            let expected = &case.expect;
            report.took(&name, started.elapsed(), expected.took);
            report.equal(&name, "the lines", read, expected.lines.clone());
            let failure = ended.as_ref().err();
            report.failure(&name, failure, expected.failure.as_ref());
            expected.check(&mut report, &name, &mark, &file).await;
        }
        report.finish();
    }

    /// Whoever waits for several things at once drops the ones that lose.
    #[tokio::test]
    async fn a_wait_for_a_line_that_is_given_up_loses_nothing() {
        let script = "for i in 1 2 3 4 5; do printf half; sleep 0.05; echo $i; done";
        let program = Program::new("sh").args(["-c", script]);
        let mut lines = program.lines(Duration::MAX, 1024).unwrap();
        let mut read = Vec::new();
        loop {
            match timeout(Duration::from_millis(3), lines.next()).await {
                Err(_) => {}
                Ok(Ok(Some(line))) => read.push(line),
                Ok(ended) => break assert_eq!(ended, Ok(None)),
            }
        }
        assert_eq!(read, ["half1", "half2", "half3", "half4", "half5"]);
    }

    #[tokio::test]
    async fn code_that_is_not_async_can_run_a_program_inside_a_runtime_too() {
        let long = Duration::from_secs(60);
        let output = Program::new("echo").args(["here"]).run_blocking(long, 64);
        assert_eq!(output.unwrap().text().unwrap(), "here");
        let short = Duration::from_millis(50);
        let hanging = Program::new("sleep").args(["60"]).run_blocking(short, 64);
        assert_eq!(hanging.unwrap_err().kind, Kind::Timeout);
    }

    /// The runtime that ran a program can be gone before the program has tidied up.
    #[test]
    fn a_program_can_tidy_up_after_its_runtime() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("tidy");
        let script =
            "trap 'sleep 0.2; printf tidy > \"$0\"; exit' TERM; while :; do sleep 0.1; done";
        let program =
            Program::new("sh").args([OsStr::new("-c"), script.as_ref(), file.as_os_str()]);
        let failure = program.run_blocking(Duration::from_millis(300), 64);
        assert_eq!(failure.unwrap_err().kind, Kind::Timeout);
        let deadline = Clock::now() + Duration::from_secs(60);
        while std::fs::read_to_string(&file).ok().as_deref() != Some("tidy") {
            assert!(Clock::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Runs only as a child of the test after it, and ends while a program ignores that it should.
    #[test]
    #[ignore = "the next test runs it in a process of its own"]
    fn a_process_that_ends_after_a_deadline() {
        let mark = std::env::var("FOUNDATION_MARK").unwrap();
        let script = "trap '' TERM; while :; do sleep 0.1; done";
        let program = Program::new("sh").args(["-c", script, &mark]);
        let failure = program.run_blocking(Duration::from_millis(300), 64);
        assert_eq!(failure.unwrap_err().kind, Kind::Timeout);
    }

    #[tokio::test]
    async fn a_program_does_not_outlive_the_process_that_gave_up_on_it() {
        let mark = format!("foundation-parent-{}", std::process::id());
        let name = "call::programs::a_process_that_ends_after_a_deadline";
        Program::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--ignored"])
            .variable("FOUNDATION_MARK", &mark)
            .run(Duration::from_secs(60), 64 * 1024)
            .await
            .unwrap();
        // The first look can come before the signal has arrived.
        sleep(Duration::from_millis(200)).await;
        assert!(!left_behind(&mark).await);
    }

    #[tokio::test]
    async fn a_silence_goes_on_when_its_wait_is_given_up() {
        let program = Program::new("sleep").args(["60"]);
        let mut lines = program.lines(Duration::from_millis(500), 64).unwrap();
        let started = Clock::now();
        let failure = loop {
            if let Ok(next) = timeout(Duration::from_millis(100), lines.next()).await {
                break next.unwrap_err();
            }
            assert!(started.elapsed() < Duration::from_secs(30));
        };
        assert_eq!(failure.kind, Kind::Timeout);
    }

    #[tokio::test]
    async fn what_a_program_leaves_behind_ends_while_nobody_reads() {
        let mark = format!("foundation-paused-{}", std::process::id());
        let script = "sh -c 'while :; do sleep 0.1; done' \"$0\" & echo a; echo b";
        let program = Program::new("sh").args(["-c", script, &mark]);
        let mut lines = program.lines(Duration::MAX, 64).unwrap();
        assert_eq!(lines.next().await, Ok(Some("a".into())));
        let deadline = Clock::now() + Duration::from_secs(60);
        while left_behind(&mark).await {
            assert!(Clock::now() < deadline);
        }
        assert_eq!(lines.next().await, Ok(Some("b".into())));
        assert_eq!(lines.next().await, Ok(None));
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PaceCase {
    peer: Vec<Step>,
    calls: Vec<PacedCall>,
    expect: PaceExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PacedCall {
    at: u64,
    within: u64,
    attempts: Option<u32>,
    #[serde(default)]
    alone: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PaceExpect {
    calls: Vec<PacedExpect>,
    asked: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PacedExpect {
    answer: Option<String>,
    failure: Option<Expected>,
    took: Option<[u64; 2]>,
}

#[tokio::test(start_paused = true)]
async fn paces() {
    let mut report = Report::default();
    for (name, case) in cases::<PaceCase>("call", "pace") {
        let (pace, asked) = (Pace::default(), Rc::new(Cell::new(0)));
        let started = Instant::now();
        let calls = tokio::task::LocalSet::new();
        let steps: Rc<[Step]> = case.peer.into();
        let running: Vec<_> = case
            .calls
            .into_iter()
            .map(|one| {
                let (pace, asked, steps) = (pace.clone(), asked.clone(), steps.clone());
                calls.spawn_local(async move {
                    let at = started + Duration::from_millis(one.at);
                    sleep_until(at).await;
                    let mut call = Call::to("peer", Duration::from_millis(one.within));
                    if !one.alone {
                        call = call.pace(&pace);
                    }
                    let operation = |_: Attempt| {
                        let step = steps.get(asked.get()).or(steps.last()).unwrap().clone();
                        asked.set(asked.get() + 1);
                        perform(step, None, Rc::default())
                    };
                    let result = match one.attempts {
                        Some(attempts) => call.repeatable(attempts).run(operation).await,
                        None => call.run(operation).await,
                    };
                    (result, at.elapsed())
                })
            })
            .collect();
        calls.await;
        assert_eq!(running.len(), case.expect.calls.len());
        for (call, expected) in running.into_iter().zip(case.expect.calls) {
            let (result, took) = call.await.unwrap();
            report.took(&name, took, expected.took);
            let failure = result.as_ref().err();
            report.failure(&name, failure, expected.failure.as_ref());
            if let Some(failure) = failure {
                report.equal(&name, "the peer", failure.peer.as_str(), "peer");
            }
            report.equal(&name, "the answer", result.ok(), expected.answer);
        }
        report.equal(&name, "asked", asked.get(), case.expect.asked);
    }
    report.finish();
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Piece {
    #[serde(default)]
    after: u64,
    text: Option<String>,
    hex: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Ends {
    Closed,
    Cut,
    Open,
}

/// What arrives in pieces, and how that ends.
struct Arriving(DuplexStream, Ends);

impl AsyncRead for Arriving {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buffer.filled().len();
        let read = Pin::new(&mut self.0).poll_read(context, buffer);
        let is_over = read.is_ready() && buffer.filled().len() == before;
        if is_over && self.1 == Ends::Cut {
            return Poll::Ready(Err(io::ErrorKind::ConnectionReset.into()));
        }
        read
    }
}

/// Sends the pieces, and returns whether it was told that nobody reads any more.
async fn send(mut sender: DuplexStream, pieces: Vec<Piece>, ends: Ends) -> bool {
    for piece in pieces {
        sleep(Duration::from_millis(piece.after)).await;
        let bytes = match (piece.text, piece.hex) {
            (Some(text), _) => text.into_bytes(),
            (_, Some(hex)) => (0..hex.len() / 2)
                .map(|at| u8::from_str_radix(&hex[2 * at..2 * at + 2], 16).unwrap())
                .collect(),
            _ => panic!("a piece without content"),
        };
        if sender.write_all(&bytes).await.is_err() {
            return true;
        }
    }
    let gone = async {
        while sender.write_all(b"").await.is_ok() && !is_closed(&mut sender).await {
            sleep(Duration::from_millis(1)).await;
        }
    };
    ends == Ends::Open && timeout(Duration::from_secs(3600), gone).await.is_ok()
}

/// The other half of such a stream reads nothing once this one is dropped.
async fn is_closed(sender: &mut DuplexStream) -> bool {
    let mut nothing = [0];
    let read = tokio::io::AsyncReadExt::read(sender, &mut nothing);
    timeout(Duration::ZERO, read).await.is_ok()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StreamCase {
    pieces: Vec<Piece>,
    ends: Ends,
    quiet: u64,
    limit: usize,
    stop_after: Option<usize>,
    expect: StreamExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StreamExpect {
    lines: Vec<String>,
    failure: Option<Expected>,
    took: Option<[u64; 2]>,
    stopped: Option<bool>,
}

#[tokio::test(start_paused = true)]
async fn streams() {
    let mut report = Report::default();
    for (name, case) in cases::<StreamCase>("call", "stream") {
        let (reader, writer) = tokio::io::duplex(1024);
        let started = Instant::now();
        let read = async {
            let quiet = Duration::from_millis(case.quiet);
            let mut lines = call::lines("peer", Arriving(reader, case.ends), quiet, case.limit);
            let mut read = Vec::new();
            let ended = loop {
                if case.stop_after == Some(read.len()) {
                    break Ok(());
                }
                match lines.next().await {
                    Ok(Some(line)) => read.push(line),
                    Ok(None) => break Ok(()),
                    Err(failure) => {
                        assert_eq!(lines.next().await, Ok(None), "it stays over");
                        break Err(failure);
                    }
                }
            };
            (read, ended, started.elapsed())
        };
        let (stopped, (read, ended, took)) =
            tokio::join!(send(writer, case.pieces, case.ends), read);
        let expected = case.expect;
        report.equal(&name, "the lines", read, expected.lines);
        report.failure(&name, ended.as_ref().err(), expected.failure.as_ref());
        report.took(&name, took, expected.took);
        if let Some(expected) = expected.stopped {
            report.equal(&name, "stopped", stopped, expected);
        }
    }
    report.finish();
}

#[cfg(feature = "download")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DownloadCase {
    stored: Option<String>,
    pieces: Vec<Piece>,
    ends: Ends,
    quiet: u64,
    limit: u64,
    digest: Option<String>,
    leave_at: Option<u64>,
    expect: DownloadExpect,
}

#[cfg(feature = "download")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DownloadExpect {
    stored: Option<String>,
    failure: Option<Expected>,
}

#[cfg(feature = "download")]
#[tokio::test(start_paused = true)]
async fn downloads() {
    // Of `new content`, as the system computes it.
    const RIGHT: &str = "fe32608c9ef5b6cf7e3f946480253ff76f24f4ec0678f3d0f07f9844cbff9601";
    let mut report = Report::default();
    for (name, case) in cases::<DownloadCase>("call", "download") {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("file");
        if let Some(stored) = &case.stored {
            foundation::state::replace(&path, stored.as_bytes()).unwrap();
        }
        let digest = case.digest.map(|digest| match digest.as_str() {
            "right" => RIGHT.to_owned(),
            _ => "0".repeat(64),
        });
        let (reader, writer) = tokio::io::duplex(1024);
        let quiet = Duration::from_millis(case.quiet);
        let load = call::download(
            "peer",
            Arriving(reader, case.ends),
            &path,
            quiet,
            case.limit,
            digest.as_deref(),
        );
        let leaves = Duration::from_millis(case.leave_at.unwrap_or(u64::from(u32::MAX)));
        let load = timeout(leaves, load);
        let (_, loaded) = tokio::join!(send(writer, case.pieces, case.ends), load);
        let failure = loaded.ok().and_then(Result::err);
        report.failure(&name, failure.as_ref(), case.expect.failure.as_ref());
        let stored = std::fs::read_to_string(&path).ok();
        let files = usize::from(stored.is_some());
        report.equal(&name, "the file", stored, case.expect.stored);
        let found = std::fs::read_dir(folder.path()).unwrap().count();
        report.equal(&name, "files in the folder", found, files);
    }
    report.finish();
}

/// A peer that names a year is broken, and is asked again after a day.
#[tokio::test(start_paused = true)]
async fn nobody_is_held_up_for_longer_than_a_day() {
    const DAY: Duration = Duration::from_secs(86_400);
    let pace = Pace::default();
    let ask = |answer: Result<(), Failure>| {
        let call = Call::to("peer", Duration::from_secs(1)).pace(&pace);
        call.run(|_| async { answer })
    };
    let busy = Failure::unavailable("next year").retry_after(DAY * 365);
    ask(Err(busy)).await.unwrap_err();
    sleep(DAY - Duration::from_secs(10)).await;
    assert_eq!(ask(Ok(())).await.unwrap_err().reason, "next year");
    sleep(Duration::from_secs(10)).await;
    assert_eq!(ask(Ok(())).await, Ok(()));
}

/// The one who sends has nothing to do with a folder that cannot be written to.
#[cfg(feature = "download")]
#[tokio::test]
async fn a_download_names_the_file_that_failed() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("file").join("inside");
    foundation::state::replace(&folder.path().join("file"), b"no folder").unwrap();
    let load = call::download("peer", &b"new"[..], &path, Duration::from_secs(1), 10, None);
    let failure = load.await.unwrap_err();
    assert_eq!(failure.peer, path.display().to_string());
}
