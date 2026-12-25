use std::{
    future::pending,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
        mpsc,
    },
    time::Duration,
};

use foundation::{
    Failure, Kind, Login, Store,
    login::{Limits, Place, Provider, Refreshed},
    state::Stored,
};
use serde::{Deserialize, Serialize};
use tokio::time::{Instant, sleep, sleep_until, timeout};

use crate::{Expected, Report, cases};

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Named {
    name: String,
    lasts: u64,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Step {
    after: u64,
    grants: Option<Named>,
    over: bool,
    refuses: bool,
    away: bool,
    page: bool,
    hang: bool,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Action {
    at: u64,
    leaves: Option<u64>,
    #[serde(default)]
    ask: bool,
    instead_of: Option<String>,
    sign_in: Option<Named>,
    #[serde(default)]
    sign_out: bool,
    #[serde(default)]
    look: bool,
    elsewhere: Option<Named>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct KeepCase {
    stored: Option<Named>,
    early: u64,
    within: u64,
    provider: Vec<Step>,
    #[serde(default)]
    end_fails: bool,
    #[serde(default)]
    save_fails: u32,
    r#do: Vec<Action>,
    expect: KeepExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeepExpect {
    answers: Vec<Answer>,
    stored: Option<String>,
    spent: Vec<String>,
    ended: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    /// Left out and `null` are the same here, because only what asks has a login to answer.
    login: Option<String>,
    failure: Option<Expected>,
    #[serde(default)]
    left: bool,
    took: Option<[u64; 2]>,
}

#[derive(Clone, Debug, PartialEq)]
struct Held {
    name: String,
    until: Instant,
}

impl From<Named> for Held {
    fn from(Named { name, lasts }: Named) -> Self {
        Self {
            name,
            until: Instant::now() + Duration::from_millis(lasts),
        }
    }
}

type Names = Arc<Mutex<Vec<String>>>;

struct Scripted {
    steps: Vec<Step>,
    end_fails: bool,
    spent: Names,
    ended: Names,
}

impl Provider for Scripted {
    type Login = Held;

    fn left(&self, login: &Held) -> Duration {
        login.until.saturating_duration_since(Instant::now())
    }

    async fn refresh(&self, login: &Held) -> Result<Refreshed<Held>, Failure> {
        let step = {
            let mut spent = self.spent.lock().unwrap();
            spent.push(login.name.clone());
            let step = self.steps.get(spent.len() - 1).or(self.steps.last());
            step.unwrap().clone()
        };
        sleep(Duration::from_millis(step.after)).await;
        match step {
            Step { hang: true, .. } => pending().await,
            Step { away: true, .. } => Err(Failure::unavailable("no network")),
            Step { refuses: true, .. } => Err(Failure::refused("invalid_target")),
            Step { page: true, .. } => Err(Failure::refused("403")),
            Step { over: true, .. } => Ok(Refreshed::Over),
            Step { grants, .. } => Ok(Refreshed::Login(grants.unwrap().into())),
        }
    }

    async fn end(&self, login: &Held) -> Result<(), Failure> {
        if self.end_fails {
            return Err(Failure::unavailable("no network"));
        }
        self.ended.lock().unwrap().push(login.name.clone());
        Ok(())
    }
}

struct Memory {
    login: Arc<Mutex<Option<Held>>>,
    fails: u32,
}

impl Place<Held> for Memory {
    fn read(&mut self) -> Result<Option<Held>, Failure> {
        Ok(self.login.lock().unwrap().clone())
    }

    fn write(&mut self, login: Option<&Held>) -> Result<(), Failure> {
        if self.fails > 0 {
            self.fails -= 1;
            return Err(Failure::unavailable("the disk is full"));
        }
        *self.login.lock().unwrap() = login.cloned();
        Ok(())
    }
}

fn name_in(stored: &Mutex<Option<Held>>) -> Option<String> {
    stored
        .lock()
        .unwrap()
        .as_ref()
        .map(|held| held.name.clone())
}

#[tokio::test(start_paused = true)]
#[expect(clippy::disallowed_methods, reason = "it ends with the case")]
async fn logins() {
    let mut report = Report::default();
    for (name, case) in cases::<KeepCase>("login", "keep") {
        let stored = Arc::new(Mutex::new(case.stored.map(Held::from)));
        let (spent, ended) = (Names::default(), Names::default());
        let provider = Scripted {
            steps: case.provider,
            end_fails: case.end_fails,
            spent: Arc::clone(&spent),
            ended: Arc::clone(&ended),
        };
        let place = Memory {
            login: Arc::clone(&stored),
            fails: case.save_fails,
        };
        let limits = Limits {
            within: Duration::from_millis(case.within),
            early: Duration::from_millis(case.early),
        };
        let login = Login::open("provider", provider, place, limits)
            .await
            .unwrap();
        let started = Instant::now();
        // Every login that somebody can have used so far.
        let known = Arc::new(Mutex::new(Vec::from_iter(stored.lock().unwrap().clone())));
        let doing: Vec<_> = case
            .r#do
            .into_iter()
            .map(|action| {
                let (login, stored) = (login.clone(), Arc::clone(&stored));
                let known = Arc::clone(&known);
                tokio::spawn(async move {
                    sleep_until(started + Duration::from_millis(action.at)).await;
                    let begun = Instant::now();
                    let run = async {
                        if action.look {
                            return Ok(name_in(&stored));
                        }
                        if let Some(other) = action.elsewhere {
                            *stored.lock().unwrap() = Some(other.into());
                            return Ok(None);
                        }
                        let find = |name| {
                            let known = known.lock().unwrap();
                            known.iter().find(|held: &&Held| held.name == name).cloned()
                        };
                        let used = action.instead_of.map(|name| find(name).unwrap());
                        if action.ask || used.is_some() {
                            let answer = match used {
                                Some(used) => login.instead_of(&used).await?,
                                None => login.current().await?,
                            };
                            known.lock().unwrap().extend(answer.clone());
                            return Ok(answer.map(|held| held.name));
                        }
                        if let Some(new) = action.sign_in {
                            return login.sign_in(new.into()).await.map(|()| None);
                        }
                        assert!(action.sign_out);
                        login.sign_out().await.map(|()| None)
                    };
                    let leaves = action.leaves.map_or(Duration::MAX, Duration::from_millis);
                    (timeout(leaves, run).await.ok(), begun.elapsed())
                })
            })
            .collect();
        report.equal(&name, "the answers", doing.len(), case.expect.answers.len());
        for (doing, expected) in doing.into_iter().zip(case.expect.answers) {
            let (answer, took) = doing.await.unwrap();
            report.equal(&name, "left", answer.is_none(), expected.left);
            let answer = answer.unwrap_or(Ok(None));
            report.failure(&name, answer.as_ref().err(), expected.failure.as_ref());
            report.equal(&name, "the login", answer.unwrap_or(None), expected.login);
            report.took(&name, took, expected.took);
        }
        // What nobody waits for any more ends too.
        sleep(Duration::from_secs(60)).await;
        report.equal(&name, "stored", name_in(&stored), case.expect.stored);
        let names = |names: &Names| names.lock().unwrap().clone();
        report.equal(&name, "spent", names(&spent), case.expect.spent);
        report.equal(&name, "ended", names(&ended), case.expect.ended);
    }
    report.finish();
}

/// Grants one login after another, `1`, `2`, and so on, and the second one lasts.
#[derive(Default)]
struct Counting(AtomicU32);

impl Provider for Counting {
    type Login = u32;

    fn left(&self, login: &u32) -> Duration {
        Duration::from_secs(if *login == 2 { 3600 } else { 0 })
    }

    async fn refresh(&self, login: &u32) -> Result<Refreshed<u32>, Failure> {
        assert_eq!(self.0.fetch_add(1, Ordering::SeqCst), *login, "spent twice");
        sleep(Duration::from_millis(20)).await;
        Ok(Refreshed::Login(login + 1))
    }

    async fn end(&self, _: &u32) -> Result<(), Failure> {
        Ok(())
    }
}

/// A place that waits for the test before each write, and learns from it how that ends.
struct Slow(mpsc::Receiver<Result<(), Failure>>, Arc<Mutex<Option<u32>>>);

impl Place<u32> for Slow {
    fn read(&mut self) -> Result<Option<u32>, Failure> {
        Ok(*self.1.lock().unwrap())
    }

    fn write(&mut self, login: Option<&u32>) -> Result<(), Failure> {
        self.0.recv().unwrap()?;
        *self.1.lock().unwrap() = login.copied();
        Ok(())
    }
}

#[tokio::test]
async fn a_place_that_hangs_holds_nobody_up_and_loses_nothing() {
    let (go, wait) = mpsc::channel();
    let stored = Arc::new(Mutex::new(Some(0)));
    let limits = Limits {
        within: Duration::from_millis(50),
        early: Duration::ZERO,
    };
    let place = Slow(wait, Arc::clone(&stored));
    let login = Login::open("provider", Counting::default(), place, limits)
        .await
        .unwrap();
    for _ in 0..2 {
        let failure = login.current().await.unwrap_err();
        assert_eq!(failure.kind, Kind::Timeout);
        assert_eq!(failure.peer, "provider");
    }
    assert_eq!(*stored.lock().unwrap(), Some(0));
    go.send(Ok(())).unwrap();
    go.send(Ok(())).unwrap();
    // The first refresh was saved, and this one spends what it brought back.
    let deadline = Instant::now() + Duration::from_secs(30);
    while login.current().await != Ok(Some(2)) {
        assert!(Instant::now() < deadline);
    }
}

#[tokio::test]
async fn closing_waits_for_a_sign_in_that_has_begun() {
    let (go, wait) = mpsc::channel();
    let stored = Arc::new(Mutex::new(None));
    let limits = Limits {
        within: Duration::from_millis(50),
        early: Duration::ZERO,
    };
    let place = Slow(wait, Arc::clone(&stored));
    let login = Login::open("provider", Counting::default(), place, limits)
        .await
        .unwrap();
    assert_eq!(login.sign_in(7).await.unwrap_err().kind, Kind::Timeout);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        go.send(Ok(())).unwrap();
    });
    login.close().await;
    assert_eq!(*stored.lock().unwrap(), Some(7));
}

#[tokio::test]
async fn a_refresh_that_ends_while_the_place_is_busy_is_not_lost() {
    let (go, wait) = mpsc::channel();
    let place = Slow(wait, Arc::new(Mutex::new(Some(0))));
    let limits = Limits {
        within: Duration::from_millis(50),
        early: Duration::ZERO,
    };
    let login = Login::open("provider", Counting::default(), place, limits)
        .await
        .unwrap();
    let asking = login.clone();
    let (asked, signed_in) = tokio::join!(asking.current(), login.sign_in(9));
    assert_eq!(asked.unwrap_err().kind, Kind::Timeout);
    assert_eq!(signed_in.unwrap_err().kind, Kind::Timeout);
    sleep(Duration::from_millis(100)).await;
    // Nobody signed in after all, so the login that was refreshed is still the one.
    go.send(Err(Failure::unavailable("the disk is full")))
        .unwrap();
    go.send(Ok(())).unwrap();
    go.send(Ok(())).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while login.current().await != Ok(Some(2)) {
        assert!(Instant::now() < deadline);
    }
}

#[tokio::test]
async fn a_slow_place_does_not_keep_a_sign_out_from_ending_the_login() {
    let (go, wait) = mpsc::channel();
    let stored = Arc::new(Mutex::new(Some(Held::from(Named {
        name: "a".into(),
        lasts: 3_600_000,
    }))));
    let place = Waiting(
        Memory {
            login: Arc::clone(&stored),
            fails: 0,
        },
        wait,
    );
    let ended = Names::default();
    let provider = Scripted {
        steps: Vec::new(),
        end_fails: false,
        spent: Names::default(),
        ended: Arc::clone(&ended),
    };
    let limits = Limits {
        within: Duration::from_millis(20),
        early: Duration::ZERO,
    };
    let login = Login::open("provider", provider, place, limits)
        .await
        .unwrap();
    assert_eq!(login.sign_out().await.unwrap_err().kind, Kind::Timeout);
    go.send(()).unwrap();
    login.close().await;
    assert_eq!(name_in(&stored), None);
    assert_eq!(*ended.lock().unwrap(), ["a"]);
}

/// A place that waits for the test before each write, and panics when the test has gone.
struct Waiting(Memory, mpsc::Receiver<()>);

impl Place<Held> for Waiting {
    fn read(&mut self) -> Result<Option<Held>, Failure> {
        self.0.read()
    }

    fn write(&mut self, login: Option<&Held>) -> Result<(), Failure> {
        self.1.recv().unwrap();
        self.0.write(login)
    }
}

/// A place whose first write panics.
struct Panicking(Option<u32>, bool);

impl Place<u32> for Panicking {
    fn read(&mut self) -> Result<Option<u32>, Failure> {
        Ok(self.0)
    }

    fn write(&mut self, login: Option<&u32>) -> Result<(), Failure> {
        assert!(
            std::mem::replace(&mut self.1, true),
            "the first one crashes"
        );
        self.0 = login.copied();
        Ok(())
    }
}

#[tokio::test]
async fn a_place_that_crashes_does_not_lose_what_a_refresh_brought_back() {
    let limits = Limits {
        within: Duration::MAX,
        early: Duration::ZERO,
    };
    let place = Panicking(Some(0), false);
    let login = Login::open("provider", Counting::default(), place, limits)
        .await
        .unwrap();
    assert_eq!(login.current().await.unwrap_err().kind, Kind::Broken);
    // `Counting` fails the test when a token is spent twice.
    assert_eq!(login.current().await, Ok(Some(2)));
}

#[test]
fn a_refresh_is_finished_before_the_program_ends() {
    let stored = Arc::new(Mutex::new(Some(0)));
    let (go, wait) = mpsc::channel();
    go.send(Ok(())).unwrap();
    let limits = Limits {
        within: Duration::from_secs(10),
        early: Duration::ZERO,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let place = Slow(wait, Arc::clone(&stored));
        let login = Login::open("provider", Counting::default(), place, limits)
            .await
            .unwrap();
        // It leaves as soon as the refresh has begun, which takes 20 ms.
        let gone = timeout(Duration::from_millis(5), login.current()).await;
        assert!(gone.is_err());
        login.close().await;
    });
    drop(runtime);
    assert_eq!(*stored.lock().unwrap(), Some(1));
}

/// Panics when it is asked for the first time, and counts the logins it was told to end.
struct Crashing(AtomicU32, Arc<AtomicU32>);

impl Provider for Crashing {
    type Login = u32;

    fn left(&self, login: &u32) -> Duration {
        Duration::from_secs(u64::from(*login) * 3600)
    }

    async fn refresh(&self, _: &u32) -> Result<Refreshed<u32>, Failure> {
        sleep(Duration::from_millis(20)).await;
        assert!(
            self.0.fetch_add(1, Ordering::SeqCst) > 0,
            "the first one crashes"
        );
        Ok(Refreshed::Login(1))
    }

    async fn end(&self, _: &u32) -> Result<(), Failure> {
        self.1.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct Kept(String);

impl Stored for Kept {
    const VERSION: u32 = 2;

    fn step(from: u32, data: serde_json::Value) -> Result<serde_json::Value, String> {
        assert_eq!(from, 1);
        Ok(data["token"].clone())
    }
}

#[tokio::test]
async fn a_refresh_that_crashes_is_a_failure_and_the_next_one_runs() {
    let (go, wait) = mpsc::channel();
    go.send(Ok(())).unwrap();
    let place = Slow(wait, Arc::new(Mutex::new(Some(0))));
    let limits = Limits {
        within: Duration::from_secs(10),
        early: Duration::ZERO,
    };
    let login = Login::open(
        "provider",
        Crashing(AtomicU32::new(0), Arc::default()),
        place,
        limits,
    )
    .await
    .unwrap();
    assert_eq!(login.current().await.unwrap_err().kind, Kind::Broken);
    assert_eq!(login.current().await, Ok(Some(1)));
}

#[tokio::test]
async fn a_sign_out_during_a_refresh_that_crashes_ends_the_login() {
    let (go, wait) = mpsc::channel();
    go.send(Ok(())).unwrap();
    let ended = Arc::new(AtomicU32::new(0));
    let provider = Crashing(AtomicU32::new(0), Arc::clone(&ended));
    let place = Slow(wait, Arc::new(Mutex::new(Some(0))));
    let limits = Limits {
        within: Duration::from_secs(10),
        early: Duration::ZERO,
    };
    let login = Login::open("provider", provider, place, limits)
        .await
        .unwrap();
    let (_, signed_out) = tokio::join!(login.current(), login.sign_out());
    assert_eq!(signed_out, Ok(()));
    assert_eq!(ended.load(Ordering::SeqCst), 1);
}

#[test]
fn a_store_holds_a_login_or_none() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("login.json");
    let mut place = Store::<Option<Kept>>::open(&path).unwrap();
    assert!(place.read().unwrap().is_none());
    place.write(Some(&Kept("a".into()))).unwrap();
    let mut again = Store::<Option<Kept>>::open(&path).unwrap();
    assert!(again.read().unwrap() == Some(Kept("a".into())));
    again.write(None).unwrap();
    // The first one did not write that, and finds it.
    assert!(place.read().unwrap().is_none());
    place.write(Some(&Kept("b".into()))).unwrap();
    place.write(None).unwrap();
    assert!(Store::<Option<Kept>>::open(&path).unwrap().get().is_none());

    for (stored, expected) in [
        (
            r#"{"version":1,"data":{"token":"a"}}"#,
            Some(Kept("a".into())),
        ),
        (r#"{"version":1,"data":null}"#, None),
    ] {
        foundation::state::replace(&path, stored.as_bytes()).unwrap();
        assert!(*Store::<Option<Kept>>::open(&path).unwrap().get() == expected);
    }
}
