//! What happened, for someone who was not there.
//!
//! The boundaries record by themselves where a failure ends. An app adds what else it wants to know, and says where all of it goes:
//!
//! ```
//! # use std::time::Duration;
//! # use foundation::{Failure, log};
//! # fn main() -> Result<(), Failure> {
//! # let folder = tempfile::tempdir()?;
//! # let path = folder.path().join("app.log");
//! let file = log::File::open(path, 1024 * 1024)?;
//! log::to(file.clone());
//! log::info("sync", "it began").with("folders", 3_u32).private("home", "/Users/ada").write();
//! // Before the program ends.
//! log::flush(Duration::from_secs(1));
//! // What a person can send to others. It says nothing about them.
//! let report = file.shared()?;
//! # assert!(report.contains("folders") && !report.contains("ada"));
//! # Ok(())
//! # }
//! ```

use std::{
    collections::{BTreeMap, VecDeque},
    fmt::Debug,
    fs::{self, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    panic::{AssertUnwindSafe, catch_unwind},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::{
    CodeValue, Failure, Kind,
    failure::About,
    state::{Folder, replace},
};

/// How many records wait to be written, with the one that is being written.
const MOST_WAITING: usize = 1000;

/// How much a record matters.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    /// Something changed.
    Info,
    /// It can pass by itself.
    Warning,
    /// Somebody has to repair it.
    Error,
}

/// Something that happened. [`info`], [`warning`] and [`error`] begin one, and [`write`](Self::write) records it.
///
/// Never put a secret into one, such as a password or a token.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Record {
    /// When, in milliseconds since 1970.
    pub at: u64,
    /// How much it matters.
    pub level: Level,
    /// The part of the program.
    pub from: String,
    /// What happened, in words that never change.
    pub says: String,
    /// Values that say nothing about a person.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub with: BTreeMap<String, CodeValue>,
    /// Every other value. It stays on this machine.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub private: BTreeMap<String, CodeValue>,
    /// The whole failure, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
}

/// What others get of a [`Record`]: nothing private, and nothing in the words of others.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Shared {
    at: u64,
    level: Level,
    from: String,
    says: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    with: BTreeMap<String, CodeValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<SharedFailure>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct SharedFailure {
    kind: Kind,
    attempts: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    about: Option<About>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
}

/// Something changed in this part of the program. `says` stands in the code, and whatever differs from one time to the next is a value.
#[must_use = "`write` records it"]
pub fn info(from: &str, says: &'static str) -> Record {
    Record::new(Level::Info, from, says)
}

/// Something went wrong that can pass by itself. See [`info`].
#[must_use = "`write` records it"]
pub fn warning(from: &str, says: &'static str) -> Record {
    Record::new(Level::Warning, from, says)
}

/// Something went wrong that somebody has to repair. See [`info`].
#[must_use = "`write` records it"]
pub fn error(from: &str, says: &'static str) -> Record {
    Record::new(Level::Error, from, says)
}

impl Record {
    pub(crate) fn new(level: Level, from: &str, says: &'static str) -> Self {
        let since = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Self {
            at: u64::try_from(since.as_millis()).unwrap_or(u64::MAX),
            level,
            from: from.to_owned(),
            says: says.to_owned(),
            with: BTreeMap::new(),
            private: BTreeMap::new(),
            failure: None,
        }
    }

    /// Adds a value that says nothing about a person: a count, a time, a version. Others get to see it.
    #[must_use = "`write` records it"]
    pub fn with(mut self, name: &str, value: impl Into<CodeValue>) -> Self {
        self.with.insert(name.to_owned(), value.into());
        self
    }

    /// Adds any other value: a path, a name, an address.
    #[must_use = "`write` records it"]
    pub fn private(mut self, name: &str, value: impl Into<CodeValue>) -> Self {
        self.private.insert(name.to_owned(), value.into());
        self
    }

    /// Adds the failure that it is about.
    #[must_use = "`write` records it"]
    pub fn failure(mut self, failure: &Failure) -> Self {
        self.failure = Some(failure.clone());
        self
    }

    /// Records it, without waiting for the place. When 1,000 records wait there already, this one is lost, and the log says so. A failure that was cancelled is recorded nowhere, because somebody asked for it.
    pub fn write(self) {
        if self
            .failure
            .as_ref()
            .is_some_and(|failure| failure.kind == Kind::Cancelled)
        {
            return;
        }
        current().add(self);
    }

    /// What others get of it.
    pub fn shared(&self) -> Shared {
        Shared {
            at: self.at,
            level: self.level,
            from: self.from.clone(),
            says: self.says.clone(),
            with: self.with.clone(),
            failure: self.failure.as_ref().map(|failure| SharedFailure {
                kind: failure.kind,
                attempts: failure.attempts,
                about: failure.about,
                code: failure.code.as_ref().map(|code| code.name().to_owned()),
                id: failure.id.clone(),
            }),
        }
    }
}

/// Where records go. An app that has a log already hands them on to it here.
pub trait Place: Send {
    /// Writes one record. It runs on a thread of its own and may block. A record that fails is counted as lost.
    fn write(&mut self, record: &Record) -> io::Result<()>;
}

/// Sends every record from now on to this place, for the whole program. Until then they go to the error output, one JSON object in each line.
pub fn to(place: impl Place + 'static) {
    let writer = Writer::start(place);
    let mut writers = lock(&WRITERS);
    for old in writers.iter() {
        old.end();
    }
    // One that still has something to write goes on until it is done.
    writers.retain(|old| !lock(&old.state).is_idle());
    writers.push(writer);
}

/// Waits until everything that was recorded is written, and returns whether it was. Call it before the program ends, because nothing is written after that. It blocks its thread.
pub fn flush(within: Duration) -> bool {
    let end = Instant::now().checked_add(within);
    let writers = lock(&WRITERS).clone();
    // All of them, so that a place that hangs does not hide the others.
    let left = writers.iter().filter(|writer| !writer.flush(end)).count();
    left == 0
}

/// The last one is where records go now.
static WRITERS: Mutex<Vec<Arc<Writer>>> = Mutex::new(Vec::new());

fn current() -> Arc<Writer> {
    let mut writers = lock(&WRITERS);
    if let Some(writer) = writers.last() {
        return writer.clone();
    }
    let writer = Writer::start(ErrorOutput);
    writers.push(writer.clone());
    writer
}

struct ErrorOutput;

impl Place for ErrorOutput {
    fn write(&mut self, record: &Record) -> io::Result<()> {
        io::stderr().lock().write_all(&line(record)?)
    }
}

/// A thread that writes, and what waits for it.
#[derive(Debug, Default)]
struct Writer {
    state: Mutex<Waiting>,
    changed: Condvar,
}

#[derive(Debug, Default)]
struct Waiting {
    /// Each one with how many were lost right before it.
    records: VecDeque<(u64, Record)>,
    is_writing: bool,
    /// How many found no room since the last one that did.
    lost: u64,
    has_ended: bool,
}

impl Waiting {
    fn is_idle(&self) -> bool {
        self.records.is_empty() && !self.is_writing && self.lost == 0
    }
}

impl Writer {
    fn start(place: impl Place + 'static) -> Arc<Self> {
        let writer = Arc::new(Self::default());
        let own = writer.clone();
        // Without a thread the room fills up, and the program goes on.
        let _ = thread::Builder::new()
            .name("log".to_owned())
            .spawn(move || own.run(place));
        writer
    }

    fn add(&self, record: Record) {
        let mut state = lock(&self.state);
        if state.records.len() + usize::from(state.is_writing) >= MOST_WAITING {
            state.lost += 1;
            return;
        }
        let lost = std::mem::take(&mut state.lost);
        state.records.push_back((lost, record));
        drop(state);
        self.changed.notify_all();
    }

    fn end(&self) {
        lock(&self.state).has_ended = true;
        self.changed.notify_all();
    }

    fn flush(&self, end: Option<Instant>) -> bool {
        let mut state = lock(&self.state);
        while !state.is_idle() {
            let left = end.map(|end| end.saturating_duration_since(Instant::now()));
            if left.is_some_and(|left| left.is_zero()) {
                return false;
            }
            let waited = self
                .changed
                .wait_timeout(state, left.unwrap_or(Duration::MAX));
            state = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
        true
    }

    fn run(&self, mut place: impl Place) {
        let mut write = |record: &Record| {
            let done = catch_unwind(AssertUnwindSafe(|| place.write(record)));
            matches!(done, Ok(Ok(())))
        };
        // Those that the place did not take, and nobody was told yet.
        let mut owed = 0;
        while let Some((lost, record)) = self.next() {
            owed += lost;
            let gap = || warning("log", "records were lost").with("count", owed);
            if owed > 0 && write(&gap()) {
                owed = 0;
            }
            if let Some(record) = record
                && (owed > 0 || !write(&record))
            {
                owed += 1;
            }
            lock(&self.state).is_writing = false;
            self.changed.notify_all();
        }
    }

    /// Waits for the next record. Without one, there can still be a number to report.
    fn next(&self) -> Option<(u64, Option<Record>)> {
        let mut state = lock(&self.state);
        loop {
            if let Some((lost, record)) = state.records.pop_front() {
                state.is_writing = true;
                return Some((lost, Some(record)));
            }
            if state.lost > 0 {
                state.is_writing = true;
                return Some((std::mem::take(&mut state.lost), None));
            }
            if state.has_ended {
                return None;
            }
            state = self
                .changed
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }
}

/// A log in a file, for one program. Its clones are the same log, so one can be the [`Place`] and another one reads.
///
/// It is made of two files, the one of this name and an older one that ends in `.old`, and both together stay within the size. Only their owner can read them. On Windows, the folder decides who can.
#[derive(Clone, Debug)]
pub struct File {
    path: PathBuf,
    old: PathBuf,
    /// The largest size of each of the two.
    half: u64,
    /// So that nobody reads while the files change their names.
    turn: Arc<Mutex<()>>,
}

impl File {
    /// Opens the log, and goes on where the last start of the program ended. `size` is the most that it takes, in bytes. A record that is larger than half of it is lost.
    pub fn open(path: impl Into<PathBuf>, size: u64) -> Result<Self, Failure> {
        let path = path.into();
        let mut old = path.as_os_str().to_owned();
        old.push(".old");
        let log = Self {
            old: old.into(),
            path,
            half: size / 2,
            turn: Arc::default(),
        };
        log.prepare()
            .map_err(|error| Failure::from(error).by(&log.path.display().to_string(), 1))?;
        Ok(log)
    }

    fn prepare(&self) -> io::Result<()> {
        Folder::of(&self.path)?;
        for path in [&self.old, &self.path] {
            shorten(path, self.half)?;
            for_owner(path)?;
        }
        let mut file = self.append()?;
        if file.metadata()?.len() > 0 && !ends_with_line(&self.path)? {
            file.write_all(b"\n")?;
        }
        Ok(())
    }

    fn append(&self) -> io::Result<fs::File> {
        let mut options = OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&self.path)
    }

    /// Every record that is there, the oldest first. A line that a crash cut off is left out.
    pub fn records(&self) -> Result<Vec<Record>, Failure> {
        let _turn = lock(&self.turn);
        let mut records = Vec::new();
        for path in [&self.old, &self.path] {
            let bytes = match fs::read(path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                bytes => bytes
                    .map_err(|error| Failure::from(error).by(&path.display().to_string(), 1))?,
            };
            let lines = bytes.split(|byte| *byte == b'\n');
            records.extend(lines.filter_map(|line| serde_json::from_slice(line).ok()));
        }
        Ok(records)
    }

    /// The log for others, such as a report that a person sends: what [`Record::shared`] leaves of each record, one in each line.
    pub fn shared(&self) -> Result<String, Failure> {
        let mut text = String::new();
        for record in self.records()? {
            let line = serde_json::to_string(&record.shared()).map_err(io::Error::from)?;
            text.push_str(&line);
            text.push('\n');
        }
        Ok(text)
    }
}

impl Place for File {
    fn write(&mut self, record: &Record) -> io::Result<()> {
        let line = line(record)?;
        let size = u64::try_from(line.len()).unwrap_or(u64::MAX);
        if size > self.half {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        let _turn = lock(&self.turn);
        // Opened each time, so that the log goes on when somebody cleared it away.
        let mut file = self.append()?;
        if file.metadata()?.len().saturating_add(size) > self.half {
            drop(file);
            fs::rename(&self.path, &self.old)?;
            file = self.append()?;
        }
        file.write_all(&line)
    }
}

/// A record in one line, written at once.
fn line(record: &Record) -> io::Result<Vec<u8>> {
    let mut line = serde_json::to_vec(record)?;
    line.push(b'\n');
    Ok(line)
}

fn ends_with_line(path: &Path) -> io::Result<bool> {
    let mut file = fs::File::open(path)?;
    file.seek(SeekFrom::End(-1))?;
    let mut last = [0];
    file.read_exact(&mut last)?;
    Ok(last == *b"\n")
}

/// It can be there already, and others could read it.
#[cfg(unix)]
fn for_owner(path: &Path) -> io::Result<()> {
    let mode = std::os::unix::fs::PermissionsExt::from_mode(0o600);
    match fs::metadata(path) {
        Ok(found) if found.is_file() => fs::set_permissions(path, mode),
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

#[cfg(not(unix))]
fn for_owner(_: &Path) -> io::Result<()> {
    Ok(())
}

/// Keeps the newest whole lines that fit, for a log that had a larger size before.
fn shorten(path: &Path, most: u64) -> io::Result<()> {
    let size = match fs::metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        found => found?.len(),
    };
    if size < most {
        return Ok(());
    }
    let mut file = fs::File::open(path)?;
    // From one byte earlier, to see whether a line begins right there.
    file.seek(SeekFrom::Start((size - most).saturating_sub(1)))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let is_end = |byte: &u8| *byte == b'\n';
    let begin = if size > most {
        bytes
            .iter()
            .position(is_end)
            .map_or(bytes.len(), |at| at + 1)
    } else {
        0
    };
    let kept = &bytes[begin..];
    let end = kept.iter().rposition(is_end).map_or(0, |at| at + 1);
    replace(path, &kept[..end])
}

/// A thread that panicked while it held one of these left nothing half done.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
