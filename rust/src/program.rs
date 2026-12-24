use std::{collections::BTreeMap, ffi::OsString, path::PathBuf, process::Stdio, time::Duration};

use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

use crate::{Call, Failure, call, failure::LONGEST_REASON};

/// What every program needs to start, and none of it a secret.
const BASICS: [&str; 5] = ["PATH", "HOME", "USER", "LANG", "TMPDIR"];
/// Enough for every character a reason can hold.
const LAST_WORDS: usize = 8 * 1024;

/// A child process that answers and exits. It is a [`Call`], and it gets only the variables it was given.
///
/// ```
/// # use std::time::Duration;
/// # use foundation::{Failure, Program};
/// # async fn head() -> Result<String, Failure> {
/// let output = Program::new("git")
///     .args(["rev-parse", "HEAD"])
///     .run(Duration::from_secs(5), 1024)
///     .await?;
/// output.text()
/// # }
/// ```
#[derive(Clone, Debug)]
#[must_use = "a program does nothing until it runs"]
pub struct Program {
    path: PathBuf,
    args: Vec<OsString>,
    variables: BTreeMap<OsString, OsString>,
    directory: Option<PathBuf>,
}

impl Program {
    /// A program by its path, or by its name in `PATH`.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        let mut program = Self {
            path: path.into(),
            args: Vec::new(),
            variables: BTreeMap::new(),
            directory: None,
        };
        for name in BASICS {
            program = program.grant(name);
        }
        program
    }

    /// Adds arguments.
    pub fn args(mut self, args: impl IntoIterator<Item = impl Into<OsString>>) -> Self {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }

    /// Passes on a variable of this process, when it is set.
    pub fn grant(self, name: impl Into<OsString>) -> Self {
        let name = name.into();
        match std::env::var_os(&name) {
            Some(value) => self.variable(name, value),
            None => self,
        }
    }

    /// Gives the program a variable.
    pub fn variable(mut self, name: impl Into<OsString>, value: impl Into<OsString>) -> Self {
        self.variables.insert(name.into(), value.into());
        self
    }

    /// Runs it in this folder instead of the current one.
    pub fn directory(mut self, directory: impl Into<PathBuf>) -> Self {
        self.directory = Some(directory.into());
        self
    }

    /// Runs the program to its end `within` this time, and reads at most `limit` bytes of its output.
    ///
    /// Whatever it started ends with it, except for a program that moves into a process group of its own. A status other than zero is a refusal with its error output as the reason.
    pub async fn run(self, within: Duration, limit: usize) -> Result<Output, Failure> {
        let name = self.path.file_name().unwrap_or_default();
        let name = name.to_string_lossy().into_owned();
        let stdout = Call::to(name.as_str(), within)
            .run(|_| self.once(limit))
            .await?;
        Ok(Output { name, stdout })
    }

    async fn once(&self, limit: usize) -> Result<Vec<u8>, Failure> {
        #[expect(clippy::disallowed_methods, reason = "this is the way through")]
        let mut command = Command::new(&self.path);
        command
            .args(&self.args)
            .env_clear()
            .envs(&self.variables)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true);
        if let Some(directory) = &self.directory {
            command.current_dir(directory);
        }
        let mut child = command.spawn()?;
        let group = Group(child.id());
        let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
            return Err(Failure::broken("it has no output"));
        };
        let ended = async {
            let status = child.wait().await;
            // Programs it left behind still hold its output open.
            drop(group);
            Ok(status?)
        };
        let (status, stdout, last_words) =
            tokio::try_join!(ended, call::read(stdout, limit), last_words(stderr))?;
        if status.success() {
            return Ok(stdout);
        }
        let words = [&last_words, &stdout]
            .into_iter()
            .map(|output| last_of(output))
            .find(|words| !words.is_empty());
        Err(Failure::refused(
            words.unwrap_or_else(|| format!("it ended with {status}")),
        ))
    }
}

/// What a program printed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    /// Who printed it, for the failures it gives.
    name: String,
    /// Its standard output.
    pub stdout: Vec<u8>,
}

impl Output {
    /// The output as text, without the line break at its end.
    pub fn text(self) -> Result<String, Failure> {
        let text = String::from_utf8(self.stdout)
            .map_err(|_| Failure::broken("its output is not text").by(&self.name, 1))?;
        Ok(text.trim_end_matches(['\r', '\n']).to_owned())
    }
}

/// Reads to the end and keeps only the last part, where a program says why it gave up.
async fn last_words(mut reader: impl AsyncRead + Unpin) -> Result<Vec<u8>, Failure> {
    let mut kept = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return Ok(kept);
        }
        kept.extend_from_slice(&buffer[..count]);
        kept.drain(..kept.len().saturating_sub(LAST_WORDS));
    }
}

fn last_of(output: &[u8]) -> String {
    let output = String::from_utf8_lossy(&output[output.len().saturating_sub(LAST_WORDS)..]);
    let words = output.trim();
    let start = words.char_indices().rev().nth(LONGEST_REASON - 1);
    words[start.map_or(0, |(start, _)| start)..].to_owned()
}

/// The program and everything it started. Dropping it ends all of them.
struct Group(Option<u32>);

impl Drop for Group {
    #[expect(unsafe_code, reason = "tokio ends one process, never its group")]
    fn drop(&mut self) {
        if let Some(id) = self.0.and_then(|id| libc::pid_t::try_from(id).ok()) {
            // SAFETY: `killpg` takes two numbers and touches no memory of this process.
            unsafe { libc::killpg(id, libc::SIGKILL) };
        }
    }
}
