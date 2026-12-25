//! A small service with every boundary in it but a login, because nobody signs in to it. It keeps a list of folders in existence.
//!
//! What is wanted is stored first, a supervised worker makes it true, and a client asks over a local socket what a person would see. Run it with `cargo run --example daemon`.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use foundation::{
    Call, Failure, Kind, Store, View, Work, call,
    identity::{accept, me},
    state::{Stored, World},
    work::Run,
};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncWriteExt, net::UnixListener};

const SECOND: Duration = Duration::from_secs(1);

type Shown = Arc<Mutex<View<Vec<String>>>>;

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct Wanted {
    folders: BTreeMap<String, ()>,
}

impl Stored for Wanted {
    const VERSION: u32 = 1;
}

struct Folders(PathBuf);

impl World for Folders {
    type Key = String;
    type Item = ();

    async fn list(&mut self) -> Result<BTreeMap<String, ()>, Failure> {
        std::fs::create_dir_all(&self.0)?;
        let mut names = BTreeMap::new();
        for entry in std::fs::read_dir(&self.0)? {
            let entry = entry?;
            // Something else under a wanted name stays missing, so that creating the folder says what is in its way.
            if entry.file_type()?.is_dir() {
                names.insert(entry.file_name().to_string_lossy().into_owned(), ());
            }
        }
        Ok(names)
    }

    async fn apply(&mut self, name: &String, (): &()) -> Result<(), Failure> {
        Ok(std::fs::create_dir(self.0.join(name))?)
    }

    async fn remove(&mut self, name: &String) -> Result<(), Failure> {
        Ok(std::fs::remove_dir(self.0.join(name))?)
    }
}

fn now() -> u64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
}

fn show(shown: &Shown, change: impl FnOnce(View<Vec<String>>) -> View<Vec<String>>) {
    let mut shown = shown.lock().unwrap_or_else(PoisonError::into_inner);
    *shown = change(shown.clone());
}

/// Makes the stored wish true, again and again, and says what came of it.
async fn keep(run: Run, root: PathBuf, shown: Shown) -> Result<(), Failure> {
    let mut world = Folders(root.join("folders"));
    loop {
        run.alive();
        let wanted = Store::<Wanted>::open(root.join("wanted.json"))?;
        let names = wanted.get().folders.keys().cloned().collect();
        let pending = wanted.reconcile(|wanted| &wanted.folders, &mut world).await;
        let answer = pending.and_then(|pending| match pending.into_iter().next() {
            Some((_, failure)) => Err(failure),
            None => Ok(names),
        });
        show(&shown, |view| view.settle(answer));
        tokio::select! {
            () = run.stopping() => return Ok(()),
            () = tokio::time::sleep(SECOND / 20) => {}
        }
    }
}

/// Tells its owner, and nobody else, what is shown.
async fn serve(run: Run, socket: PathBuf, shown: Shown) -> Result<(), Failure> {
    let _ = std::fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket)?;
    loop {
        run.alive();
        let mut client = tokio::select! {
            () = run.stopping() => return Ok(()),
            () = tokio::time::sleep(SECOND) => continue,
            client = accept(&listener, me()) => match client {
                Err(failure) if failure.kind == Kind::Refused => continue,
                client => client?,
            },
        };
        show(&shown, |view| view.at(now()));
        let view = shown.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let answer = serde_json::to_vec(&view).map_err(std::io::Error::from)?;
        // A client that does not read must not hold up the next one.
        let _ = Call::to("client", SECOND)
            .run(|_| async move {
                client.write_all(&answer).await?;
                Ok(client.shutdown().await?)
            })
            .await;
    }
}

async fn ask(socket: &Path) -> Result<View<Vec<String>>, Failure> {
    Call::to("daemon", 2 * SECOND)
        .repeatable(10)
        .run(|attempt| async move {
            let answer = call::read(attempt.unix(socket).await?, 64 * 1024).await?;
            match serde_json::from_slice(&answer) {
                Ok(View::Loading { .. }) => Err(Failure::unavailable("it is still loading")),
                Ok(view) => Ok(view),
                Err(error) => Err(Failure::broken(error.to_string())),
            }
        })
        .await
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Failure> {
    let root = std::env::temp_dir().join(format!("foundation-{}", std::process::id()));
    let socket = root.join("daemon.sock");

    let mut wanted = Store::<Wanted>::open(root.join("wanted.json"))?;
    let folders = ["music", "photos"].map(|name| (name.to_owned(), ()));
    wanted.set(Wanted {
        folders: folders.into(),
    })?;

    let shown: Shown = Arc::new(Mutex::new(View::off("not started").on(now() + 5000)));
    let keeper = Work::new(5 * SECOND).start({
        let (root, shown) = (root.clone(), shown.clone());
        move |run| keep(run, root.clone(), shown.clone())
    });
    let server = Work::new(5 * SECOND).start({
        let socket = socket.clone();
        move |run| serve(run, socket.clone(), shown.clone())
    });

    let view = ask(&socket).await?;
    match &view {
        View::Off { reason } => println!("off: {reason}"),
        View::Loading { .. } => println!("loading"),
        View::Ready { value } => println!("ready: {}", value.join(", ")),
        View::Stale { value, reason } => println!("{} (old: {reason})", value.join(", ")),
        View::Failed { reason } => println!("failed: {reason}"),
    }

    server.stop(SECOND).await;
    keeper.stop(SECOND).await;
    std::fs::remove_dir_all(&root)?;
    if matches!(view, View::Ready { .. }) {
        Ok(())
    } else {
        Err(Failure::broken("the folders are not there"))
    }
}
