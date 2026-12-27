//! Anything that must still be true after the process ends.

use std::{
    collections::BTreeMap,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{Failure, log};

/// A type that can be stored. It states its version, and how older data becomes data of today.
pub trait Stored: Clone + Default + PartialEq + Serialize + DeserializeOwned {
    /// Goes up by one whenever older data no longer reads as this type, or means something else.
    const VERSION: u32;

    /// Turns data of version `from` into data of the version after it.
    ///
    /// JSON without a version, as an app stored it before it used this type, is version 0.
    fn step(from: u32, data: Value) -> Result<Value, String> {
        let _ = data;
        Err(format!("there is no step forward from version {from}"))
    }
}

/// Something that may not be there, such as a login. Its data is `null` until it is.
impl<T: Stored> Stored for Option<T> {
    const VERSION: u32 = T::VERSION;

    fn step(from: u32, data: Value) -> Result<Value, String> {
        if data.is_null() {
            return Ok(data);
        }
        T::step(from, data)
    }
}

#[derive(Serialize)]
struct Envelope<'a, T> {
    version: u32,
    data: &'a T,
}

/// One value in one file. It exists only once the file has been read, so nothing can overwrite data it never saw.
///
/// ```no_run
/// # use foundation::{Failure, Store, state::Stored};
/// # use serde::{Deserialize, Serialize};
/// #[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
/// struct Settings {
///     theme: String,
/// }
///
/// impl Stored for Settings {
///     const VERSION: u32 = 1;
/// }
///
/// # fn main() -> Result<(), Failure> {
/// let mut settings = Store::<Settings>::open("settings.json")?;
/// settings.set(Settings { theme: "dark".into() })?;
/// # Ok(())
/// # }
/// ```
#[derive(Debug)]
pub struct Store<T> {
    path: PathBuf,
    value: T,
    /// What the file held when it was last read or written.
    seen: Option<Vec<u8>>,
    current: bool,
    set_aside: Option<PathBuf>,
}

impl<T: Stored> Store<T> {
    /// Reads the file. Without one the value is the default, and nothing is written yet.
    ///
    /// Data of a newer version is refused. A file that cannot be read as data is moved aside and recorded in the [`log`], see [`Store::set_aside`].
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, Failure> {
        let mut store = Self {
            path: path.into(),
            value: T::default(),
            seen: None,
            current: false,
            set_aside: None,
        };
        store.load().map_err(|failure| store.failure(failure))?;
        Ok(store)
    }

    /// Reads the file again, for a value that other processes change too.
    #[cfg(feature = "async")]
    pub(crate) fn reload(&mut self) -> Result<(), Failure> {
        *self = Self::open(&self.path)?;
        Ok(())
    }

    fn load(&mut self) -> Result<(), Failure> {
        let Some(bytes) = read(&self.path)? else {
            return Ok(());
        };
        match decode(&bytes)? {
            Some((value, current)) => {
                self.value = value;
                self.seen = Some(bytes);
                self.current = current;
            }
            None => {
                let file = behind(&self.path)?;
                let aside = aside(&file);
                fs::rename(&file, &aside)?;
                let failure = self.failure(Failure::broken("it is no data of this program"));
                log::error("state", "what was stored cannot be read and was set aside")
                    .private("aside", aside.display().to_string())
                    .failure(&failure)
                    .write();
                self.set_aside = Some(aside);
            }
        }
        Ok(())
    }

    /// The value.
    pub fn get(&self) -> &T {
        &self.value
    }

    /// Saves a new value. When that fails, the old one stays, in the file and here.
    ///
    /// It is refused when another program stored something in the meantime. Open the file again to see what.
    pub fn set(&mut self, value: T) -> Result<(), Failure> {
        if let Some(bytes) = self.save(&value).map_err(|failure| self.failure(failure))? {
            self.value = value;
            self.seen = Some(bytes);
            self.current = true;
        }
        Ok(())
    }

    /// Returns what it wrote, or nothing when the value is there already.
    fn save(&self, value: &T) -> Result<Option<Vec<u8>>, Failure> {
        let now = read(&self.path)?;
        if now.is_some() && now != self.seen {
            return Err(Failure::refused("another program stored something else"));
        }
        if now.is_some() && self.current && self.value == *value {
            return Ok(None);
        }
        let envelope = Envelope {
            version: T::VERSION,
            data: value,
        };
        let bytes = serde_json::to_vec_pretty(&envelope).map_err(io::Error::from)?;
        if !matches!(decode::<T>(&bytes)?, Some((again, true)) if again == *value) {
            return Err(Failure::refused("the value would not read back the same"));
        }
        New::beside(&self.path, false)?.fill(&bytes)?;
        Ok(Some(bytes))
    }

    fn failure(&self, failure: Failure) -> Failure {
        failure.by(&self.path.display().to_string(), 1)
    }

    /// Where the old file is, when it could not be read. Tell the person, because it may be the only copy.
    pub fn set_aside(&self) -> Option<&Path> {
        self.set_aside.as_deref()
    }

    /// Makes one pass over the world and does what is missing, removals first. `wanted` picks the items out of the stored value.
    ///
    /// Returns what is still pending and why. Run it at the start of the program, after each change, and again while anything is pending. It is refused until a value was saved, because an empty wish would remove everything.
    pub async fn reconcile<W: World>(
        &self,
        wanted: impl FnOnce(&T) -> &BTreeMap<W::Key, W::Item>,
        world: &mut W,
    ) -> Result<BTreeMap<W::Key, Failure>, Failure> {
        if self.seen.is_none() {
            let reason = "nothing was saved here, so nobody knows what is wanted";
            return Err(self.failure(Failure::refused(reason)));
        }
        let wanted = wanted(&self.value);
        let actual = world.list().await?;
        let mut pending = BTreeMap::new();
        for key in actual.keys().filter(|key| !wanted.contains_key(key)) {
            if let Err(failure) = world.remove(key).await {
                pending.insert(key.clone(), failure);
            }
        }
        for (key, item) in wanted {
            if actual.get(key) == Some(item) {
                continue;
            }
            if let Err(failure) = world.apply(key, item).await {
                pending.insert(key.clone(), failure);
            }
        }
        Ok(pending)
    }
}

fn read(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// The value and whether it was stored in this version, or nothing when the bytes are not data at all.
fn decode<T: Stored>(bytes: &[u8]) -> Result<Option<(T, bool)>, Failure> {
    let Ok(json) = serde_json::from_slice::<Value>(bytes) else {
        return Ok(None);
    };
    let named = json.get("version").and_then(Value::as_u64);
    if let Some(version) = named.filter(|version| *version > u64::from(T::VERSION)) {
        return Err(Failure::refused(format!(
            "it was stored as version {version}, and this program reads up to version {}",
            T::VERSION
        )));
    }
    let (version, mut data) = unwrap(json);
    if version == T::VERSION {
        let value = serde_json::from_value(data).ok();
        return Ok(value.map(|value| (value, true)));
    }
    for from in version..T::VERSION {
        data = T::step(from, data).map_err(Failure::refused)?;
    }
    let value = serde_json::from_value(data).map_err(|error| {
        Failure::broken(format!(
            "its step forward from version {version} is wrong: {error}"
        ))
    })?;
    Ok(Some((value, false)))
}

/// Takes the data out of its envelope. Anything that is not exactly one is data from before there were versions.
fn unwrap(json: Value) -> (u32, Value) {
    let version = json
        .as_object()
        .filter(|fields| fields.len() == 2 && fields.contains_key("data"))
        .and_then(|fields| fields.get("version")?.as_u64())
        .and_then(|version| u32::try_from(version).ok());
    match (version, json) {
        (Some(version), Value::Object(mut fields)) => {
            (version, fields.remove("data").unwrap_or_default())
        }
        (_, json) => (0, json),
    }
}

/// The first name beside the file that nothing has.
fn aside(path: &Path) -> PathBuf {
    let mut number = 1;
    loop {
        let mut name = path.as_os_str().to_owned();
        name.push(format!(".unreadable-{number}"));
        let aside = PathBuf::from(name);
        if fs::symlink_metadata(&aside).is_err() {
            return aside;
        }
        number += 1;
    }
}

/// The file a link leads to, even when that file does not exist yet.
fn behind(path: &Path) -> io::Result<PathBuf> {
    // No system follows more of them.
    const MOST_LINKS: usize = 40;
    let mut file = path.to_owned();
    for _ in 0..=MOST_LINKS {
        match fs::symlink_metadata(&file) {
            Ok(found) if found.is_symlink() => {
                let next = fs::read_link(&file)?;
                file = file.parent().unwrap_or(Path::new("")).join(next);
            }
            Ok(_) => return Ok(file),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(file),
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "its links lead nowhere",
    ))
}

/// Replaces a file completely or not at all, for a format that is not a [`Store`].
///
/// The bytes go to a new file beside it, reach the disk, and take its name. A file that is there keeps its permissions, and a new one can be read by its owner only. On Windows, the folder decides who can read it.
pub fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    New::beside(path, true)?.fill(bytes)
}

/// A file that takes the name of another one once it is complete. Dropping it before that leaves nothing behind.
#[derive(Debug)]
pub(crate) struct New {
    path: PathBuf,
    target: PathBuf,
    file: File,
    folder: Folder,
    is_done: bool,
}

impl New {
    /// Creates it. With `keeps`, it gets the permissions of the file it replaces.
    pub(crate) fn beside(path: &Path, keeps: bool) -> io::Result<Self> {
        let target = behind(path)?;
        let folder = Folder::of(&target)?;
        let (path, file) = create_beside(&target)?;
        let new = Self {
            path,
            target,
            file,
            folder,
            is_done: false,
        };
        if keeps {
            keep_permissions(&new.target, &new.file)?;
        }
        Ok(new)
    }

    fn fill(mut self, bytes: &[u8]) -> io::Result<()> {
        self.file.write_all(bytes)?;
        self.finish()
    }

    /// A second way to write into it.
    #[cfg(feature = "download")]
    pub(crate) fn writer(&self) -> io::Result<File> {
        self.file.try_clone()
    }

    /// Brings it to the disk and gives it its name.
    pub(crate) fn finish(mut self) -> io::Result<()> {
        self.file.sync_all()?;
        fs::rename(&self.path, &self.target)?;
        self.is_done = true;
        // From here on the new content is in place. Without this, a lost battery can bring the old one back, whole.
        self.folder.sync();
        Ok(())
    }
}

impl Drop for New {
    fn drop(&mut self) {
        if !self.is_done {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// The folder that a file is in.
#[derive(Debug)]
pub(crate) struct Folder {
    #[cfg(unix)]
    entry: File,
}

impl Folder {
    pub(crate) fn of(file: &Path) -> io::Result<Self> {
        let path = match file.parent() {
            Some(folder) if folder != Path::new("") => folder,
            _ => Path::new("."),
        };
        let mut folders = DirBuilder::new();
        folders.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut folders, 0o700);
        folders.create(path)?;
        Ok(Self {
            #[cfg(unix)]
            entry: File::open(path)?,
        })
    }

    #[cfg(unix)]
    fn sync(&self) {
        let _ = self.entry.sync_all();
    }

    /// Windows opens no folder like a file, and writes the new name down by itself.
    #[cfg(not(unix))]
    fn sync(&self) {}
}

#[cfg(unix)]
fn keep_permissions(from: &Path, to: &File) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    match fs::metadata(from) {
        Ok(found) => {
            let mode = found.permissions().mode() & 0o777;
            to.set_permissions(fs::Permissions::from_mode(mode))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

/// The folder decides who can read a file, and the new one is in the same folder.
#[cfg(not(unix))]
fn keep_permissions(_: &Path, _: &File) -> io::Result<()> {
    Ok(())
}

/// Creates a file that did not exist, so that it never writes into one of somebody else.
fn create_beside(target: &Path) -> io::Result<(PathBuf, File)> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    loop {
        let mut name = target.as_os_str().to_owned();
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        name.push(format!(".{}-{number}.new", std::process::id()));
        let new = PathBuf::from(name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&new) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            file => return Ok((new, file?)),
        }
    }
}

/// A database that knows its version, and how to get from one to the next.
pub trait Versioned {
    /// The version it has now, and zero for a new one. Read it from the database each time, because another process can have changed it.
    fn version(&mut self) -> Result<u32, Failure>;

    /// Takes the step from the version before `to`, and saves the number `to` in the same transaction.
    fn step(&mut self, to: u32) -> Result<(), Failure>;
}

/// Brings a database forward to the `newest` version this program knows, one version at a time.
///
/// A database of a newer version is refused and left alone. When a step fails, everything before it stays done.
pub fn bring_forward(database: &mut impl Versioned, newest: u32) -> Result<(), Failure> {
    let mut version = database.version()?;
    while version < newest {
        let to = version + 1;
        let done = database.step(to);
        let now = database.version();
        if let Err(failure) = done {
            // Another process can have taken the same step in this moment.
            match now {
                Ok(now) if now > version => version = now,
                _ => return Err(failure),
            }
            continue;
        }
        let now = now?;
        if now <= version {
            let reason = format!("the step to version {to} did not save its number");
            return Err(Failure::broken(reason));
        }
        version = now;
    }
    if version > newest {
        return Err(Failure::refused(format!(
            "it is of version {version}, and this program knows up to version {newest}"
        )));
    }
    Ok(())
}

/// The part of the world a program is responsible for: what is there, and how to change it. [`Store::reconcile`] makes it what is wanted.
pub trait World {
    /// Names one item.
    type Key: Ord + Clone + Send;
    /// What is wanted of one item.
    type Item: PartialEq + Send;

    /// Reads what is there. Ask the world itself, never a memory of earlier passes.
    fn list(
        &mut self,
    ) -> impl Future<Output = Result<BTreeMap<Self::Key, Self::Item>, Failure>> + Send;

    /// Adds an item, or changes it to what is wanted.
    fn apply(
        &mut self,
        key: &Self::Key,
        item: &Self::Item,
    ) -> impl Future<Output = Result<(), Failure>> + Send;

    /// Removes an item nobody wants.
    fn remove(&mut self, key: &Self::Key) -> impl Future<Output = Result<(), Failure>> + Send;
}
