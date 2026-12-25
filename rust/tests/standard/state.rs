use std::{
    collections::BTreeMap,
    fs,
    hash::{BuildHasher, RandomState},
    io::ErrorKind,
    process::{Child, Command, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};

use foundation::{
    Failure, Store,
    state::{Stored, Versioned, World, bring_forward, replace},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Expected, Report, cases};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Named {
    name: String,
}

impl Default for Named {
    fn default() -> Self {
        Self { name: "new".into() }
    }
}

impl Stored for Named {
    const VERSION: u32 = 2;

    fn step(from: u32, data: Value) -> Result<Value, String> {
        match from {
            1 => Ok(json!({ "name": data["title"] })),
            _ => Err(format!("there is no step forward from version {from}")),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileCase {
    stored: Option<String>,
    set: Option<Named>,
    #[serde(default, deserialize_with = "present")]
    meanwhile: Option<Value>,
    #[serde(default)]
    linked: bool,
    #[serde(default)]
    blocked: bool,
    expect: FileExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FileExpect {
    value: Option<Named>,
    failure: Option<Expected>,
    #[serde(default, deserialize_with = "present")]
    after: Option<Value>,
    written: Option<bool>,
    #[serde(default)]
    set_aside: bool,
    #[serde(default)]
    save_fails: bool,
    private: Option<bool>,
    linked: Option<bool>,
}

/// Tells `null`, which means that there is no file, from a field that is left out.
fn present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(value).map(Some)
}

/// What only the system can say or do.
#[cfg(unix)]
mod system {
    use std::{
        fs::{self, Permissions},
        os::unix::fs::{MetadataExt, PermissionsExt},
        path::Path,
    };

    pub use std::os::unix::fs::symlink;

    /// Changes whenever the file is replaced.
    pub fn mark(path: &Path) -> Option<u64> {
        fs::metadata(path).map(|file| file.ino()).ok()
    }

    pub fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    pub fn set_mode(path: &Path, mode: u32) {
        fs::set_permissions(path, Permissions::from_mode(mode)).unwrap();
    }
}

/// Windows needs a special right for a link, and has no such permissions. Whoever may read a file there follows from its folder.
#[cfg(windows)]
mod system {
    use std::{fs, io, path::Path, time::SystemTime};

    pub fn symlink(_: impl AsRef<Path>, _: impl AsRef<Path>) -> io::Result<()> {
        panic!("this case does not run here")
    }

    pub fn mark(path: &Path) -> Option<SystemTime> {
        fs::metadata(path).and_then(|file| file.modified()).ok()
    }

    pub fn mode(_: &Path) -> u32 {
        0
    }

    pub fn set_mode(_: &Path, _: u32) {}
}

use system::{mark, mode, set_mode, symlink};

#[test]
fn files() {
    let mut report = Report::default();
    for (name, case) in cases::<FileCase>("state", "file") {
        if cfg!(windows) && (case.linked || case.blocked) {
            continue;
        }
        let folder = tempfile::tempdir().unwrap();
        let real = folder.path().join("state.json");
        if let Some(stored) = &case.stored {
            replace(&real, stored.as_bytes()).unwrap();
        }
        let path = if case.linked {
            let link = folder.path().join("link.json");
            symlink(&real, &link).unwrap();
            link
        } else {
            real.clone()
        };
        let before = mark(&real);
        let mut store = match Store::<Named>::open(&path) {
            Ok(store) => Some(store),
            Err(failure) => {
                report.failure(&name, Some(&failure), case.expect.failure.as_ref());
                None
            }
        };
        if let Some(store) = &mut store {
            report.failure(&name, None, case.expect.failure.as_ref());
            match &case.meanwhile {
                None => {}
                Some(Value::String(other)) => replace(&real, other.as_bytes()).unwrap(),
                Some(_) => fs::remove_file(&real).unwrap(),
            }
            if case.blocked {
                set_mode(folder.path(), 0o500);
            }
            let saved = case.set.is_none_or(|value| store.set(value).is_ok());
            set_mode(folder.path(), 0o700);
            report.equal(&name, "the save failed", !saved, case.expect.save_fails);
        }
        let value = store.as_ref().map(|store| store.get().clone());
        report.equal(&name, "the value", value, case.expect.value);
        let aside = store
            .as_ref()
            .and_then(Store::set_aside)
            .map(|path| fs::read_to_string(path).unwrap());
        let expected = case.stored.clone().filter(|_| case.expect.set_aside);
        report.equal(&name, "set aside", aside, expected);
        if let Some(expected) = case.expect.after {
            let after = match fs::read(&real) {
                Ok(bytes) => serde_json::from_slice(&bytes).unwrap(),
                Err(error) => {
                    assert_eq!(error.kind(), ErrorKind::NotFound);
                    Value::Null
                }
            };
            report.equal(&name, "the file", after, expected);
        }
        if let Some(expected) = case.expect.written {
            let after = mark(&real);
            report.equal(&name, "written", before != after, expected);
            if !expected {
                let content = fs::read_to_string(&real).ok();
                report.equal(&name, "the content", content, case.stored);
            }
        }
        if let Some(expected) = case.expect.private {
            report.equal(&name, "private", mode(&real) & 0o077 == 0, expected);
        }
        if let Some(expected) = case.expect.linked {
            report.equal(&name, "linked", path.is_symlink(), expected);
        }
        let leftovers = fs::read_dir(folder.path())
            .unwrap()
            .filter(|file| {
                let name = file.as_ref().unwrap().file_name();
                name.to_string_lossy().ends_with(".new")
            })
            .count();
        report.equal(&name, "leftovers", leftovers, 0);
    }
    report.finish();
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Measured {
    size: f64,
}

impl Stored for Measured {
    const VERSION: u32 = 1;
}

#[test]
fn a_value_that_would_not_read_back_is_refused() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("measured.json");
    let mut store = Store::<Measured>::open(&path).unwrap();
    store.set(Measured { size: 1.5 }).unwrap();
    // JSON has no infinity and stores it as nothing.
    let size = f64::INFINITY;
    let failure = store.set(Measured { size }).unwrap_err();
    assert_eq!(failure.kind, foundation::Kind::Refused);
    assert_eq!(store.get(), &Measured { size: 1.5 });
    let again = Store::<Measured>::open(&path).unwrap();
    assert_eq!(again.get(), &Measured { size: 1.5 });
}

#[cfg(unix)]
#[test]
fn a_file_of_somebody_else_is_never_written_into() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("state.json");
    let other = folder.path().join("other");
    replace(&other, b"kept").unwrap();
    // Every name that the next saves of this process can choose is taken by a link.
    for number in 0..500 {
        let taken = format!("state.json.{}-{number}.new", std::process::id());
        symlink(&other, folder.path().join(taken)).unwrap();
    }
    replace(&path, b"new").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"new");
    assert_eq!(fs::read(&other).unwrap(), b"kept");
}

#[cfg(unix)]
#[test]
fn links_that_lead_in_a_circle_are_a_failure() {
    let folder = tempfile::tempdir().unwrap();
    let [one, two] = ["one", "two"].map(|name| folder.path().join(name));
    symlink(&two, &one).unwrap();
    symlink(&one, &two).unwrap();
    replace(&one, b"new").unwrap_err();
    assert!(one.is_symlink() && two.is_symlink());
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CrashCase {
    letters: usize,
    kills: u32,
}

/// Killed on every way out of the test, so that a failure leaves nothing running.
struct Killed(Child);

impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test kills the program, which `Program` never lets happen halfway"
)]
fn crashes() {
    // The program that is killed is a copy of this test.
    const INNER: &str = "FOUNDATION_CRASH";
    const LETTERS: &str = "FOUNDATION_LETTERS";
    let cases = cases::<CrashCase>("state", "crash");
    if let Ok(path) = std::env::var(INNER) {
        let letters = std::env::var(LETTERS).unwrap().parse().unwrap();
        let mut store = Store::<Named>::open(path).unwrap();
        loop {
            for letter in ["a", "b"] {
                let name = letter.repeat(letters);
                store.set(Named { name }).unwrap();
            }
        }
    }
    let mut report = Report::default();
    for (name, case) in &cases {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("state.json");
        for kill in 0..case.kills {
            let before = mark(&path);
            let mut program = Killed(
                Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "state::crashes"])
                    .env(INNER, &path)
                    .env(LETTERS, case.letters.to_string())
                    .stdout(Stdio::null())
                    .spawn()
                    .unwrap(),
            );
            let deadline = Instant::now() + Duration::from_secs(10);
            while mark(&path) == before && Instant::now() < deadline {
                sleep(Duration::from_millis(1));
            }
            assert_ne!(mark(&path), before, "{name}: it never saved");
            let moment = RandomState::new().hash_one(kill) % 40_000;
            sleep(Duration::from_micros(moment));
            let ended = program.0.try_wait().unwrap();
            assert!(ended.is_none(), "{name}: it ended by itself, {ended:?}");
            drop(program);
            let store = Store::<Named>::open(&path).unwrap();
            let whole = ["a", "b"].map(|letter| letter.repeat(case.letters));
            let kept = whole.contains(&store.get().name) && store.set_aside().is_none();
            report.equal(name, "one whole value", kept, true);
        }
    }
    report.finish();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReconcileCase {
    wanted: Option<Wanted>,
    #[serde(default, rename = "wantedStored", deserialize_with = "present")]
    wanted_stored: Option<Value>,
    actual: BTreeMap<String, i64>,
    #[serde(default)]
    fails: BTreeMap<String, u32>,
    passes: u32,
    expect: ReconcileExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReconcileExpect {
    actual: BTreeMap<String, i64>,
    pending: Option<Vec<String>>,
    failure: Option<Expected>,
    steps: Vec<String>,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
struct Wanted(BTreeMap<String, i64>);

impl Stored for Wanted {
    const VERSION: u32 = 1;
}

struct Scripted {
    actual: BTreeMap<String, i64>,
    fails: BTreeMap<String, u32>,
    steps: Vec<String>,
}

impl Scripted {
    fn step(&mut self, step: &str) -> Result<(), Failure> {
        match self.fails.get_mut(step) {
            Some(left) if *left > 0 => {
                *left -= 1;
                Err(Failure::unavailable("not now"))
            }
            _ => Ok(()),
        }
    }
}

impl World for Scripted {
    type Key = String;
    type Item = i64;

    async fn list(&mut self) -> Result<BTreeMap<String, i64>, Failure> {
        self.step("list")?;
        Ok(self.actual.clone())
    }

    async fn apply(&mut self, key: &String, item: &i64) -> Result<(), Failure> {
        let step = format!("apply {key}");
        self.steps.push(step.clone());
        self.step(&step)?;
        self.actual.insert(key.clone(), *item);
        Ok(())
    }

    async fn remove(&mut self, key: &String) -> Result<(), Failure> {
        let step = format!("remove {key}");
        self.steps.push(step.clone());
        self.step(&step)?;
        self.actual.remove(key);
        Ok(())
    }
}

#[tokio::test]
async fn reconciliation() {
    let mut report = Report::default();
    for (name, case) in cases::<ReconcileCase>("state", "reconcile") {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("wanted.json");
        match (case.wanted, case.wanted_stored) {
            (Some(wanted), None) => Store::open(&path).unwrap().set(wanted).unwrap(),
            (None, Some(Value::String(stored))) => replace(&path, stored.as_bytes()).unwrap(),
            (None, Some(Value::Null)) => {}
            _ => panic!("{name} needs one wish"),
        }
        let mut world = Scripted {
            actual: case.actual,
            fails: case.fails,
            steps: Vec::new(),
        };
        let mut last = None;
        for _ in 0..case.passes {
            let wanted = Store::<Wanted>::open(&path).unwrap();
            last = Some(wanted.reconcile(|wanted| &wanted.0, &mut world).await);
        }
        let last = last.unwrap();
        report.failure(&name, last.as_ref().err(), case.expect.failure.as_ref());
        let pending = last.ok().map(|pending| pending.into_keys().collect());
        report.equal(&name, "pending", pending, case.expect.pending);
        report.equal(&name, "the world", world.actual, case.expect.actual);
        report.equal(&name, "the steps", world.steps, case.expect.steps);
    }
    report.finish();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplaceCase {
    mode: Option<String>,
    expect: ModeExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModeExpect {
    mode: String,
}

#[test]
fn replaced_files() {
    let mut report = Report::default();
    for (name, case) in cases::<ReplaceCase>("state", "replace") {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("file");
        if let Some(before) = case.mode {
            replace(&path, b"old").unwrap();
            set_mode(&path, u32::from_str_radix(&before, 8).unwrap());
        }
        replace(&path, b"new").unwrap();
        if cfg!(unix) {
            let after = format!("{:o}", mode(&path));
            report.equal(&name, "the mode", after, case.expect.mode);
        }
        report.equal(&name, "the file", fs::read(&path).unwrap(), b"new".to_vec());
    }
    report.finish();
}

/// Somebody made it readable for everyone, and the next save takes that back.
#[cfg(unix)]
#[test]
fn a_stored_value_stays_private() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("state.json");
    let mut store = Store::<Named>::open(&path).unwrap();
    store.set(Named { name: "a".into() }).unwrap();
    set_mode(&path, 0o644);
    store.set(Named { name: "b".into() }).unwrap();
    assert_eq!(mode(&path), 0o600);
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VersionsCase {
    found: u32,
    newest: u32,
    fails: Option<u32>,
    forgets: Option<u32>,
    elsewhere: Option<u32>,
    expect: VersionsExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VersionsExpect {
    version: u32,
    steps: Vec<u32>,
    failure: Option<Expected>,
}

struct Database {
    version: u32,
    steps: Vec<u32>,
    fails: Option<u32>,
    forgets: Option<u32>,
    elsewhere: Option<u32>,
}

impl Versioned for Database {
    fn version(&mut self) -> Result<u32, Failure> {
        Ok(self.version)
    }

    fn step(&mut self, to: u32) -> Result<(), Failure> {
        if let Some(version) = self.elsewhere.take() {
            self.version = version;
            return Err(Failure::refused("the table exists already"));
        }
        if self.fails == Some(to) {
            return Err(Failure::refused("no such table"));
        }
        if self.forgets != Some(to) {
            assert_eq!(self.version + 1, to);
            self.version = to;
            self.steps.push(to);
        }
        Ok(())
    }
}

#[test]
fn versions() {
    let mut report = Report::default();
    for (name, case) in cases::<VersionsCase>("state", "versions") {
        let mut database = Database {
            version: case.found,
            steps: Vec::new(),
            fails: case.fails,
            forgets: case.forgets,
            elsewhere: case.elsewhere,
        };
        let failure = bring_forward(&mut database, case.newest).err();
        report.failure(&name, failure.as_ref(), case.expect.failure.as_ref());
        report.equal(&name, "the version", database.version, case.expect.version);
        report.equal(&name, "the steps", database.steps, case.expect.steps);
    }
    report.finish();
}
