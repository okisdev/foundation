use std::{fmt::Write, io, path::Path, time::Duration};

use sha2::{Digest, Sha256};
use tokio::{
    fs::File,
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    task::spawn_blocking,
};

use crate::{Failure, call::too_large, lines::Silence, state::New};

/// Loads what arrives into a file, which is there completely or not at all. Returns its size.
///
/// `peer` names the one who sends in words a person knows, `quiet` is the longest silence, `limit` the largest size in bytes, and `sha256` the digest as hexadecimal digits, or `None` when nobody knows it. Until all of it is there and right, the old file stays as it was. A download that fails, or whose future is dropped, leaves nothing behind.
///
/// ```no_run
/// # use std::time::Duration;
/// # use foundation::{Failure, call};
/// # async fn load(body: impl tokio::io::AsyncRead + Unpin, digest: &str) -> Result<(), Failure> {
/// call::download("model store", body, "model.bin", Duration::from_secs(30), 1 << 30, Some(digest)).await?;
/// # Ok(())
/// # }
/// ```
pub async fn download(
    peer: &str,
    reader: impl AsyncRead + Unpin,
    path: impl AsRef<Path>,
    quiet: Duration,
    limit: u64,
    sha256: Option<&str>,
) -> Result<u64, Failure> {
    let loaded = load(reader, path.as_ref(), quiet, limit, sha256).await;
    loaded.map_err(|failure| failure.by(peer, 1))
}

async fn load(
    mut reader: impl AsyncRead + Unpin,
    path: &Path,
    quiet: Duration,
    limit: u64,
    sha256: Option<&str>,
) -> Result<u64, Failure> {
    let path = path.to_owned();
    // The one who sends has nothing to do with what goes wrong here.
    let name = path.display().to_string();
    let here = |failure: Failure| failure.by(&name, 1);
    let begun = blocking(move || {
        let new = New::beside(&path, true)?;
        let file = new.writer()?;
        Ok((new, file))
    });
    let (new, file) = begun.await.map_err(here)?;
    let mut file = File::from_std(file);
    let mut silence = Silence::new(quiet);
    let mut digest = Sha256::new();
    let mut chunk = vec![0; 64 * 1024];
    let mut size = 0;
    loop {
        let count = silence.wait(reader.read(&mut chunk)).await??;
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > limit {
            let limit = usize::try_from(limit).unwrap_or(usize::MAX);
            return Err(too_large("download", limit));
        }
        let arrived = &chunk[..count];
        digest.update(arrived);
        let written = file.write_all(arrived).await;
        written.map_err(|error| here(error.into()))?;
    }
    let written = file.flush().await;
    written.map_err(|error| here(error.into()))?;
    drop(file);
    if let Some(expected) = sha256 {
        let found = hexadecimal(&digest.finalize());
        if !found.eq_ignore_ascii_case(expected) {
            let reason = format!("its digest is {found}, not {expected}");
            return Err(Failure::broken(reason));
        }
    }
    blocking(move || new.finish()).await.map_err(here)?;
    Ok(size)
}

fn hexadecimal(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut text, byte| {
        let _ = write!(text, "{byte:02x}");
        text
    })
}

async fn blocking<T: Send + 'static>(
    step: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, Failure> {
    match spawn_blocking(step).await {
        Ok(done) => Ok(done?),
        Err(_) => Err(Failure::broken("the disk was given up on")),
    }
}
