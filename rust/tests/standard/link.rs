use std::{
    future::pending,
    io,
    pin::Pin,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};

use foundation::{
    Failure, Kind, Link, Work,
    link::{self, Peer, Side, Terms},
    work::Status,
};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader, ReadBuf},
    time::{Instant, sleep, sleep_until, timeout},
};

use crate::{Expected, Report, cases};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LinkCase {
    versions: Vec<u32>,
    quiet: u64,
    limit: usize,
    within: u64,
    peer: Vec<Doing>,
    catch_up: Option<Value>,
    answers: Option<Answers>,
    #[serde(default)]
    r#do: Vec<Action>,
    at: u64,
    expect: LinkExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Doing {
    at: u64,
    message: Option<Value>,
    text: Option<String>,
    #[serde(default)]
    closed: bool,
    #[serde(default)]
    cut: bool,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Answers {
    #[serde(default)]
    after: u64,
    with: Option<Value>,
    failure: Option<Refusal>,
    crash: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Refusal {
    kind: Kind,
    reason: String,
    #[serde(default)]
    denied: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    at: u64,
    ask: Option<Value>,
    within: Option<u64>,
    tell: Option<Value>,
    #[serde(default)]
    close: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkExpect {
    version: Option<u32>,
    answers: Vec<AnswerExpect>,
    news: Vec<Value>,
    sent: Vec<Value>,
    signs: Option<[usize; 2]>,
    stopped: Option<bool>,
    ended: Option<EndExpect>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnswerExpect {
    #[serde(default, deserialize_with = "present")]
    answer: Option<Value>,
    failure: Option<Expected>,
    took: [u64; 2],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EndExpect {
    at: [u64; 2],
    failure: Option<Expected>,
}

/// Tells an answer that is `null` from none.
fn present<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(value).map(Some)
}

/// Fails at its end when the connection was cut.
struct Cuttable<R>(R, Arc<AtomicBool>);

impl<R: AsyncRead + Unpin> AsyncRead for Cuttable<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buffer.filled().len();
        let read = Pin::new(&mut self.0).poll_read(context, buffer);
        let is_over = read.is_ready() && buffer.filled().len() == before;
        if is_over && self.1.load(Ordering::Relaxed) {
            return Poll::Ready(Err(io::ErrorKind::ConnectionReset.into()));
        }
        read
    }
}

struct Scripted {
    catch_up: Option<Value>,
    answers: Option<Answers>,
    news: Arc<Mutex<Vec<Value>>>,
    stopped: Arc<AtomicBool>,
}

struct Working(Arc<AtomicBool>, bool);

impl Drop for Working {
    fn drop(&mut self) {
        if !self.1 {
            self.0.store(true, Ordering::Relaxed);
        }
    }
}

impl Side for Scripted {
    async fn catch_up(&self, peer: &Peer) -> Result<(), Failure> {
        if let Some(question) = &self.catch_up {
            let now: Value = peer.ask(question, Duration::from_secs(60)).await?;
            self.news.lock().unwrap().push(now);
        }
        Ok(())
    }

    async fn hear(&self, news: Value) -> Result<(), Failure> {
        self.news.lock().unwrap().push(news);
        Ok(())
    }

    async fn answer(&self, _: Value) -> Result<Value, Failure> {
        let Some(answers) = self.answers.clone() else {
            return Err(Failure::refused("it answers no questions"));
        };
        let mut working = Working(self.stopped.clone(), false);
        sleep(Duration::from_millis(answers.after)).await;
        working.1 = true;
        if let Some(reason) = answers.crash {
            panic!("{reason}");
        }
        match answers.failure {
            Some(failure) if failure.denied => Err(Failure::denied(failure.reason)),
            Some(failure) => Err(Failure::new(failure.kind, failure.reason)),
            None => Ok(answers.with.unwrap()),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn links() {
    let mut report = Report::default();
    for (name, case) in cases::<LinkCase>("link", "link") {
        let start = Instant::now();
        let moment = move |at| start + Duration::from_millis(at);
        let (ours, theirs) = tokio::io::duplex(1 << 20);
        let (reader, writer) = tokio::io::split(ours);
        let (their_reader, mut their_writer) = tokio::io::split(theirs);
        let is_cut = Arc::new(AtomicBool::new(false));
        let news = Arc::new(Mutex::new(Vec::new()));
        let stopped = Arc::new(AtomicBool::new(false));
        let side = Scripted {
            catch_up: case.catch_up,
            answers: case.answers,
            news: news.clone(),
            stopped: stopped.clone(),
        };
        let terms = Terms {
            versions: case.versions,
            within: Duration::from_millis(case.within),
            quiet: Duration::from_millis(case.quiet),
        };
        let wire = link::over(Cuttable(reader, is_cut.clone()), writer, case.limit);
        let link = Rc::new(Link::open("peer", wire, terms, side));

        let sent = Arc::new(Mutex::new(Vec::<Value>::new()));
        let tasks = tokio::task::LocalSet::new();
        let heard = sent.clone();
        tasks.spawn_local(async move {
            let mut lines = BufReader::new(their_reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                heard
                    .lock()
                    .unwrap()
                    .push(serde_json::from_str(&line).unwrap());
            }
        });
        tasks.spawn_local(async move {
            for doing in case.peer {
                sleep_until(moment(doing.at)).await;
                is_cut.store(doing.cut, Ordering::Relaxed);
                if doing.cut || doing.closed {
                    their_writer.shutdown().await.unwrap();
                    continue;
                }
                let text = doing.message.map(|message| message.to_string());
                let line = text.or(doing.text).unwrap() + "\n";
                // The link can have ended before.
                let _ = their_writer.write_all(line.as_bytes()).await;
            }
            pending::<()>().await;
        });
        let ended = Rc::new(Mutex::new(None));
        let (ending, note) = (link.clone(), ended.clone());
        tasks.spawn_local(async move {
            let how = ending.ended().await;
            *note.lock().unwrap() = Some((how, start.elapsed()));
        });
        let mut asking = Vec::new();
        for action in case.r#do {
            let link = link.clone();
            let task = tasks.spawn_local(async move {
                sleep_until(moment(action.at)).await;
                if action.close {
                    link.close().await;
                } else if let Some(news) = action.tell {
                    link.tell(news, Duration::from_secs(5)).await.unwrap();
                }
                let within = Duration::from_millis(action.within.unwrap_or_default());
                match action.ask {
                    Some(question) => {
                        let answer = link.ask::<Value>(question, within).await;
                        Some((answer, moment(action.at).elapsed()))
                    }
                    None => None,
                }
            });
            asking.push(task);
        }
        tasks.run_until(sleep_until(moment(case.at))).await;

        let expected = case.expect;
        report.equal(&name, "the version", link.version(), expected.version);
        let mut answers = Vec::new();
        for task in asking {
            if let Some(answer) = tasks.run_until(task).await.unwrap() {
                answers.push(answer);
            }
        }
        report.equal(&name, "answers", answers.len(), expected.answers.len());
        for ((answer, took), expected) in answers.into_iter().zip(expected.answers) {
            report.took(&name, took, Some(expected.took));
            report.failure(&name, answer.as_ref().err(), expected.failure.as_ref());
            report.equal(&name, "the answer", answer.ok(), expected.answer);
        }
        report.equal(
            &name,
            "the news",
            news.lock().unwrap().clone(),
            expected.news,
        );
        let sent = sent.lock().unwrap().clone();
        let is_sign = |message: &Value| *message == json!({ "alive": true });
        let (signs, sent): (Vec<_>, Vec<_>) = sent.into_iter().partition(is_sign);
        report.equal(&name, "what it sent", sent, expected.sent);
        if let Some([least, most]) = expected.signs {
            let fits = (least..=most).contains(&signs.len());
            report.equal(&name, &format!("{} signs fit", signs.len()), fits, true);
        }
        if let Some(expected) = expected.stopped {
            let stopped = stopped.load(Ordering::Relaxed);
            report.equal(&name, "stopped", stopped, expected);
        }
        let ended = ended.lock().unwrap().take();
        report.equal(&name, "ended", ended.is_some(), expected.ended.is_some());
        if let (Some((how, at)), Some(expected)) = (ended, expected.ended) {
            report.took(&name, at, Some(expected.at));
            report.failure(&name, how.as_ref().err(), expected.failure.as_ref());
        }
    }
    report.finish();
}

/// A side that hears, and answers with what it was asked.
struct Echo(Duration);

impl Side for Echo {
    async fn catch_up(&self, _: &Peer) -> Result<(), Failure> {
        Ok(())
    }

    async fn hear(&self, _: Value) -> Result<(), Failure> {
        Ok(())
    }

    async fn answer(&self, question: Value) -> Result<Value, Failure> {
        sleep(self.0).await;
        Ok(question)
    }
}

fn terms(quiet: Duration) -> Terms {
    Terms {
        versions: vec![1],
        within: Duration::from_secs(20),
        quiet,
    }
}

const SECOND: Duration = Duration::from_secs(1);

#[tokio::test(start_paused = true)]
async fn two_of_them_understand_each_other() {
    let (one, other) = tokio::io::duplex(64);
    let wire = |stream| {
        let (reader, writer) = tokio::io::split(stream);
        link::over(reader, writer, 1024)
    };
    let one = Link::open("one", wire(one), terms(SECOND), Echo(SECOND * 5));
    let other = Link::open("other", wire(other), terms(SECOND), Echo(SECOND * 5));
    let long = SECOND * 60;
    let (hi, seven) = tokio::join!(one.ask::<String>("hi", long), other.ask::<u8>(7, long));
    assert_eq!((hi, seven), (Ok("hi".to_owned()), Ok(7)));
    let wrong = one.ask::<u8>("hi", long).await.unwrap_err();
    assert_eq!((wrong.kind, wrong.peer.as_str()), (Kind::Broken, "one"));
    drop(other);
    assert_eq!(one.ended().await.unwrap_err().kind, Kind::Unavailable);
}

/// The other side never reads, so nothing can be sent any more.
#[tokio::test(start_paused = true)]
async fn a_side_that_takes_nothing_ends_the_link() {
    let (ours, theirs) = tokio::io::duplex(128);
    let (reader, writer) = tokio::io::split(ours);
    let link = Link::open(
        "peer",
        link::over(reader, writer, 1024),
        terms(SECOND),
        Echo(SECOND),
    );
    let (_reader, mut writer) = tokio::io::split(theirs);
    let talk = async {
        let hello = json!({ "hello": { "versions": [1], "quiet": 1000 } });
        writer
            .write_all(format!("{hello}\n").as_bytes())
            .await
            .unwrap();
        for _ in 0..100 {
            sleep(SECOND / 10).await;
            let _ = writer.write_all(b"{\"alive\":true}\n").await;
        }
    };
    let ((), ended, told) =
        tokio::join!(talk, link.ended(), link.tell("x".repeat(500), SECOND * 60));
    assert_eq!(ended.unwrap_err().kind, Kind::Timeout);
    assert!(told.is_err());
    timeout(SECOND * 2, link.close()).await.unwrap();
}

/// They ask without end and never read an answer.
#[tokio::test(start_paused = true)]
async fn a_flood_of_questions_does_not_pile_up() {
    let (ours, theirs) = tokio::io::duplex(1024);
    let (reader, writer) = tokio::io::split(ours);
    let quiet = SECOND * 10;
    let link = Link::open(
        "peer",
        link::over(reader, writer, 1024),
        terms(quiet),
        Echo(SECOND * 3600),
    );
    let (_reader, mut writer) = tokio::io::split(theirs);
    let hello = json!({ "hello": { "versions": [1], "quiet": 10_000 } });
    writer
        .write_all(format!("{hello}\n").as_bytes())
        .await
        .unwrap();
    let mut taken = 0;
    let flood = async {
        loop {
            taken += 1;
            let question = json!({ "id": taken, "ask": 1 });
            if writer
                .write_all(format!("{question}\n").as_bytes())
                .await
                .is_err()
            {
                pending::<()>().await;
            }
        }
    };
    let ended = tokio::select! {
        ended = link.ended() => ended,
        () = flood => Ok(()),
    };
    assert!(ended.is_err());
    // Those it works on, those that wait to be sent, and what fits into the pipes.
    assert!(taken < 1000, "it took {taken} questions");
}

/// The pipe is full, and whoever told something has given up on it.
#[tokio::test(start_paused = true)]
async fn what_nobody_waits_for_is_not_sent() {
    let (ours, theirs) = tokio::io::duplex(200);
    let (reader, writer) = tokio::io::split(ours);
    let wire = link::over(reader, writer, 1024);
    let link = Link::open("peer", wire, terms(SECOND * 60), Echo(SECOND));
    let (reader, mut writer) = tokio::io::split(theirs);
    let hello = json!({ "hello": { "versions": [1], "quiet": 60_000 } });
    writer
        .write_all(format!("{hello}\n").as_bytes())
        .await
        .unwrap();
    let long = "x".repeat(300);
    let too_late = async {
        sleep(SECOND).await;
        tokio::join!(
            link.tell("told too late", SECOND),
            link.ask::<Value>("asked too late", SECOND),
        )
    };
    let (first, (second, third)) = tokio::join!(link.tell(&long, SECOND * 10), too_late);
    assert!(first.is_err() && second.is_err() && third.is_err());
    let mut lines = BufReader::new(reader).lines();
    let heard = async {
        let mut heard = Vec::new();
        while let Ok(Some(line)) = lines.next_line().await {
            heard.push(line);
        }
        heard
    };
    let (heard, ()) = tokio::join!(heard, link.close());
    // The one that had begun is whole, and then nothing but the end.
    assert_eq!(heard.len(), 3, "{heard:?}");
    assert!(heard[1].contains(&long) && heard[2].contains("bye"));
}

/// An answer that waits for room belongs to its question, and goes with it.
#[tokio::test(start_paused = true)]
async fn an_answer_that_nobody_waits_for_is_not_sent() {
    let (ours, theirs) = tokio::io::duplex(200);
    let (reader, writer) = tokio::io::split(ours);
    let wire = link::over(reader, writer, 1024);
    let link = Link::open("peer", wire, terms(SECOND * 60), Echo(Duration::ZERO));
    let (reader, mut writer) = tokio::io::split(theirs);
    let mut said = vec![json!({ "hello": { "versions": [1], "quiet": 60_000.5 } })];
    said.extend((1..=20).map(|id| json!({ "id": id, "ask": "x".repeat(150) })));
    for message in said {
        let line = format!("{message}\n");
        writer.write_all(line.as_bytes()).await.unwrap();
    }
    sleep(SECOND).await;
    for id in 1..=20 {
        let line = format!("{}\n", json!({ "id": id, "cancel": true }));
        writer.write_all(line.as_bytes()).await.unwrap();
    }
    sleep(SECOND).await;
    let mut lines = BufReader::new(reader).lines();
    let mut answers = 0;
    while let Ok(Ok(Some(line))) = timeout(SECOND, lines.next_line()).await {
        answers += u32::from(line.contains("answer"));
    }
    assert!(answers <= 2, "{answers} answers were sent");
    link.close().await;
}

#[cfg(unix)]
mod programs {
    use std::ffi::OsStr;

    use foundation::{Program, state::replace};

    use super::*;

    #[tokio::test]
    async fn a_program_that_ends_says_why() {
        let hello = r#"{"hello":{"versions":[1],"quiet":30000}}"#;
        let script = "read line; echo \"$0\"; read line; echo 'no such model' >&2; exit 3";
        let program = Program::new("sh").args([OsStr::new("-c"), script.as_ref(), hello.as_ref()]);
        let link = Link::open(
            "helper",
            program.talk(1024).unwrap(),
            terms(SECOND * 30),
            Echo(SECOND),
        );
        let failure = link.ask::<Value>("a", SECOND * 20).await.unwrap_err();
        assert_eq!(failure, link.ended().await.unwrap_err());
        let said = (failure.kind, failure.to_string());
        assert_eq!(
            said,
            (Kind::Unavailable, "helper: no such model".to_owned())
        );
    }

    /// Runs only as a child of the test after it.
    #[tokio::test]
    #[ignore = "the next test runs it in a process of its own"]
    async fn a_helper() {
        let link = Link::open(
            "app",
            link::own(1024).unwrap(),
            terms(SECOND * 30),
            Echo(Duration::ZERO),
        );
        let _ = link.ended().await;
        let file = std::env::var("FOUNDATION_FILE").unwrap();
        replace(file.as_ref(), b"tidy").unwrap();
    }

    /// The harness of the tests prints too, so its lines are kept away from the link.
    #[tokio::test]
    async fn a_program_can_be_the_other_side() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("tidy");
        let exe = std::env::current_exe().unwrap();
        let script = "\"$0\" --exact link::programs::a_helper --ignored --nocapture | grep --line-buffered '^{'";
        let program = Program::new("sh")
            .args([OsStr::new("-c"), script.as_ref(), exe.as_os_str()])
            .variable("FOUNDATION_FILE", &file);
        let link = Link::open(
            "helper",
            program.talk(1024).unwrap(),
            terms(SECOND * 30),
            Echo(SECOND),
        );
        for number in 0..100 {
            assert_eq!(link.ask(number, SECOND * 20).await, Ok(number));
        }
        link.close().await;
        assert_eq!(link.ended().await, Ok(()));
        let tidied = async {
            while !file.exists() {
                sleep(SECOND / 50).await;
            }
        };
        timeout(SECOND * 30, tidied).await.unwrap();
    }
}

/// A link gives signs of life to its work, and work opens the next one.
#[tokio::test(start_paused = true)]
async fn work_opens_it_again() {
    struct App(foundation::work::Run);
    impl Side for App {
        async fn catch_up(&self, _: &Peer) -> Result<(), Failure> {
            Ok(())
        }
        async fn hear(&self, _: Value) -> Result<(), Failure> {
            Ok(())
        }
        fn alive(&self) {
            self.0.alive();
        }
    }
    let opened = Arc::new(AtomicBool::new(false));
    let worker = Work::new(SECOND * 5).start(move |run| {
        let is_second = opened.swap(true, Ordering::Relaxed);
        async move {
            let (ours, theirs) = tokio::io::duplex(1024);
            let wire = |stream| {
                let (reader, writer) = tokio::io::split(stream);
                link::over(reader, writer, 1024)
            };
            let link = Link::open("server", wire(ours), terms(SECOND * 3), App(run));
            let server = Link::open("app", wire(theirs), terms(SECOND * 3), Echo(SECOND));
            sleep(SECOND * 20).await;
            if !is_second {
                drop(server);
            }
            link.ended().await
        }
    });
    sleep(SECOND * 35).await;
    assert_eq!(worker.status(), Status::Running { restarts: 1 });
}
