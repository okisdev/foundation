use std::{
    fs,
    io::{self, ErrorKind},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use foundation::{
    CodeValue, Failure, Outbox, Store, Work,
    delivery::{Item, Limits, deliver},
    log::{self, File, Level, Place, Record},
    state::{Stored, replace},
    work::Status,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{
    Expected, Report, cases,
    support::{Happened, alone},
};

const LONG: Duration = Duration::from_secs(20);

/// Keeps what is recorded, for a test that runs in a process of its own.
#[derive(Clone, Default)]
struct Kept(Arc<Mutex<Vec<Record>>>);

impl Place for Kept {
    fn write(&mut self, record: &Record) -> io::Result<()> {
        self.0.lock().unwrap().push(record.clone());
        Ok(())
    }
}

impl Kept {
    fn take(&self) -> Vec<Record> {
        assert!(log::flush(LONG));
        std::mem::take(&mut self.0.lock().unwrap())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WrittenCase {
    record: Given,
    expect: WrittenExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Given {
    level: Level,
    from: String,
    says: String,
    #[serde(default)]
    with: Map<String, Value>,
    #[serde(default)]
    private: Map<String, Value>,
    failure: Option<Failure>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WrittenExpect {
    whole: Value,
    shared: Value,
}

#[test]
fn written() {
    if !alone("log::written") {
        return;
    }
    let kept = Kept::default();
    log::to(kept.clone());
    let mut report = Report::default();
    for (name, case) in cases::<WrittenCase>("log", "written") {
        let given = case.record;
        let says = given.says.leak();
        let mut record = match given.level {
            Level::Info => log::info(&given.from, says),
            Level::Warning => log::warning(&given.from, says),
            Level::Error => log::error(&given.from, says),
        };
        let value = |value| serde_json::from_value::<CodeValue>(value).unwrap();
        for (name, one) in given.with {
            record = record.with(&name, value(one));
        }
        for (name, one) in given.private {
            record = record.private(&name, value(one));
        }
        if let Some(failure) = given.failure {
            record = record.failure(&failure);
        }
        assert!(record.at > 0);
        record.at = 0;
        record.write();
        let record = kept.take().remove(0);
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("app.log");
        let mut file = File::open(&path, 10_000).unwrap();
        file.write(&record).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        report.equal(&name, "the lines", text.lines().count(), 1);
        let whole = serde_json::from_str::<Value>(&text).unwrap();
        report.equal(&name, "the log", whole, case.expect.whole);
        let shared = serde_json::from_str::<Value>(&file.shared().unwrap()).unwrap();
        report.equal(&name, "what others get", shared, case.expect.shared);
    }
    report.finish();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EndsCase {
    work: Option<WorkGiven>,
    delivery: Option<DeliveryGiven>,
    told: Option<Happened>,
    aside: Option<String>,
    expect: Vec<Ended>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkGiven {
    restarts: u32,
    failure: Happened,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeliveryGiven {
    lasts: u64,
    failure: Happened,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ended {
    level: Level,
    from: String,
    says: String,
    #[serde(default)]
    with: Map<String, Value>,
    failure: Expected,
    #[serde(default)]
    named: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Text(String);

impl Stored for Text {
    const VERSION: u32 = 1;
}

async fn work_until_given_up(given: WorkGiven) {
    let failure = Failure::from(given.failure);
    let worker = Work::new("sync", LONG)
        .restarts(given.restarts)
        .start(move |_| {
            let failure = failure.clone();
            async move { Err(failure) }
        });
    let mut watch = worker.watch();
    while !matches!(watch.status(), Status::Failed { .. }) {
        watch.next().await;
    }
}

async fn deliver_until_settled(given: DeliveryGiven) {
    let folder = tempfile::tempdir().unwrap();
    let outbox = Outbox::open(folder.path().join("outbox.json"), 1).unwrap();
    outbox.add(Text("hello".into())).unwrap();
    let limits = Limits {
        within: LONG,
        lasts: Duration::from_millis(given.lasts),
    };
    let failure = Failure::from(given.failure);
    let next = deliver("mail", &outbox, limits, async |_: Item<Text>| {
        Err(failure.clone())
    });
    // The time of day of an outbox cannot be set from here.
    assert_eq!(next.await.unwrap(), None, "one try settles it");
}

#[tokio::test(start_paused = true)]
async fn ends() {
    if !alone("log::ends") {
        return;
    }
    let kept = Kept::default();
    log::to(kept.clone());
    let mut report = Report::default();
    for (name, case) in cases::<EndsCase>("log", "ends") {
        let mut id = None;
        if let Some(given) = case.work {
            work_until_given_up(given).await;
        }
        if let Some(given) = case.delivery {
            deliver_until_settled(given).await;
        }
        if let Some(given) = case.told {
            id = Failure::from(given).told().id;
        }
        if let Some(text) = case.aside {
            let folder = tempfile::tempdir().unwrap();
            let path = folder.path().join("value.json");
            replace(&path, text.as_bytes()).unwrap();
            assert!(Store::<Text>::open(path).unwrap().set_aside().is_some());
        }
        let records = kept.take();
        report.equal(
            &name,
            "the number of records",
            records.len(),
            case.expect.len(),
        );
        for (record, expected) in records.iter().zip(case.expect) {
            report.equal(&name, "the level", record.level, expected.level);
            report.equal(&name, "the part", &record.from, &expected.from);
            report.equal(&name, "what it says", &record.says, &expected.says);
            let with = serde_json::to_value(&record.with).unwrap();
            report.equal(&name, "the values", with, Value::Object(expected.with));
            report.failure(&name, record.failure.as_ref(), Some(&expected.failure));
            let named = record.failure.as_ref().and_then(|it| it.id.clone());
            report.equal(&name, "has an id", named.is_some(), expected.named);
            if expected.named {
                report.equal(&name, "the id", &named, &id);
            }
        }
    }
    report.finish();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileCase {
    size: u64,
    before: Option<String>,
    records: u32,
    expect: FileExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileExpect {
    last: u64,
    least: usize,
}

fn numbered(number: u32) -> Record {
    log::info("test", "numbered").with("n", number)
}

fn number_of(record: &Record) -> u64 {
    serde_json::to_value(&record.with["n"])
        .unwrap()
        .as_u64()
        .unwrap()
}

fn size_of(folder: &std::path::Path) -> u64 {
    let files = fs::read_dir(folder).unwrap();
    files
        .map(|file| file.unwrap().metadata().unwrap().len())
        .sum()
}

#[test]
fn files() {
    let mut report = Report::default();
    for (name, case) in cases::<FileCase>("log", "file") {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("app.log");
        if let Some(before) = case.before {
            replace(&path, before.as_bytes()).unwrap();
        }
        let mut file = File::open(&path, case.size).unwrap();
        let mut largest = 0;
        for number in 1..=case.records {
            file.write(&numbered(number)).unwrap();
            largest = largest.max(size_of(folder.path()));
        }
        report.equal(&name, "within its size", largest <= case.size, true);
        let numbers: Vec<_> = file.records().unwrap().iter().map(number_of).collect();
        let last = numbers.last().copied();
        report.equal(&name, "the last one", last, Some(case.expect.last));
        report.equal(&name, "enough", numbers.len() >= case.expect.least, true);
        let is_whole = numbers.windows(2).all(|two| two[0] + 1 == two[1]);
        report.equal(&name, "without a gap", is_whole, true);
    }
    report.finish();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FullCase {
    records: u32,
    expect: FullExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FullExpect {
    written: usize,
    lost: u64,
}

/// Hangs until somebody opens it.
struct Hanging(Arc<(Mutex<bool>, Condvar)>, Kept);

impl Place for Hanging {
    fn write(&mut self, record: &Record) -> io::Result<()> {
        let (is_open, changed) = &*self.0;
        let is_open = is_open.lock().unwrap();
        drop(changed.wait_while(is_open, |is_open| !*is_open).unwrap());
        self.1.write(record)
    }
}

fn is_gap(record: &Record) -> bool {
    (record.from.as_str(), record.says.as_str()) == ("log", "records were lost")
}

fn lost_in(records: &[Record]) -> u64 {
    let gaps = records.iter().filter(|record| is_gap(record));
    gaps.map(|gap| {
        assert_eq!(gap.level, Level::Warning);
        serde_json::to_value(&gap.with["count"])
            .unwrap()
            .as_u64()
            .unwrap()
    })
    .sum()
}

#[test]
fn full() {
    if !alone("log::full") {
        return;
    }
    let mut report = Report::default();
    for (name, case) in cases::<FullCase>("log", "full") {
        let kept = Kept::default();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        log::to(Hanging(gate.clone(), kept.clone()));
        for number in 1..=case.records {
            numbered(number).write();
        }
        report.equal(
            &name,
            "done while it hangs",
            log::flush(Duration::from_millis(10)),
            false,
        );
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        let records = kept.take();
        let written = records.iter().filter(|record| !is_gap(record)).count();
        report.equal(&name, "written", written, case.expect.written);
        report.equal(&name, "lost", lost_in(&records), case.expect.lost);
    }
    report.finish();
}

#[test]
fn a_place_that_fails_or_panics_loses_only_that_time() {
    struct Failing(Arc<AtomicBool>, Kept);

    impl Place for Failing {
        fn write(&mut self, record: &Record) -> io::Result<()> {
            if !self.0.load(Ordering::SeqCst) {
                return self.1.write(record);
            }
            assert!(record.from != "panics", "a place with a mistake");
            Err(ErrorKind::StorageFull.into())
        }
    }

    if !alone("log::a_place_that_fails_or_panics_loses_only_that_time") {
        return;
    }
    let (is_broken, kept) = (Arc::new(AtomicBool::new(true)), Kept::default());
    log::to(Failing(is_broken.clone(), kept.clone()));
    log::info("fails", "one").write();
    log::info("panics", "two").write();
    assert_eq!(kept.take().len(), 0);
    is_broken.store(false, Ordering::SeqCst);
    log::info("test", "three").write();
    let records = kept.take();
    assert_eq!(lost_in(&records), 2);
    assert_eq!(records.last().unwrap().says, "three");
    assert_eq!(records.len(), 2);
}

#[test]
fn a_log_that_was_larger_keeps_its_newest_lines() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("app.log");
    let mut file = File::open(&path, 100_000).unwrap();
    for number in 1..=900 {
        file.write(&numbered(number)).unwrap();
    }
    let file = File::open(&path, 10_000).unwrap();
    assert!(size_of(folder.path()) <= 10_000);
    let records = file.records().unwrap();
    assert_eq!(number_of(records.last().unwrap()), 900);
    assert!(records.len() > 20);
}

#[test]
fn a_log_that_is_just_full_keeps_its_last_line() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("app.log");
    let line = "{\"at\":0,\"level\":\"info\",\"from\":\"sync\",\"says\":\"test\"}\n";
    // Of two lines, the newer one begins exactly where the room does.
    for text in [line.to_owned(), line.repeat(2)] {
        replace(&path, text.as_bytes()).unwrap();
        let size = u64::try_from(line.len() * 2).unwrap();
        assert_eq!(File::open(&path, size).unwrap().records().unwrap().len(), 1);
    }
    // What a crash cut off takes no room.
    let text = format!("{line}{}", "x".repeat(line.len()));
    replace(&path, text.as_bytes()).unwrap();
    let size = u64::try_from(line.len() * 2).unwrap();
    File::open(&path, size).unwrap();
    assert!(fs::metadata(&path).unwrap().len() < size / 2);
}

#[test]
fn a_record_that_is_too_large_does_not_push_out_the_others() {
    let folder = tempfile::tempdir().unwrap();
    let mut file = File::open(folder.path().join("app.log"), 1000).unwrap();
    file.write(&numbered(1)).unwrap();
    let large = numbered(2).private("text", "x".repeat(1000));
    assert!(file.write(&large).is_err());
    assert_eq!(file.records().unwrap().len(), 1);
}

#[cfg(unix)]
#[test]
fn only_its_owner_can_read_a_log() {
    use std::os::unix::fs::PermissionsExt;
    let folder = tempfile::tempdir().unwrap();
    // Others can read these.
    fs::create_dir(folder.path().join("logs")).unwrap();
    for name in ["logs/app.log", "logs/app.log.old"] {
        let path = folder.path().join(name);
        fs::File::create(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    }
    let mut file = File::open(folder.path().join("logs/app.log"), 1000).unwrap();
    for number in 1..=20 {
        file.write(&numbered(number)).unwrap();
    }
    for one in fs::read_dir(folder.path().join("logs")).unwrap() {
        let mode = one.unwrap().metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[test]
fn telling_what_was_told_changes_nothing() {
    let told = Failure::broken("undefined").told();
    assert_eq!(told.id.as_deref().map(str::len), Some(8));
    assert_eq!(told.told(), told);
    let json = json!({ "kind": "broken", "peer": "", "reason": "", "attempts": 0, "id": told.id });
    assert_eq!(serde_json::to_value(&told).unwrap(), json);
    assert_ne!(Failure::broken("undefined").told().id, told.id);
}
