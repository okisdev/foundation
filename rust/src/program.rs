use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fs::File,
    io::{self, Read},
    mem::MaybeUninit,
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::process::CommandExt,
    },
    panic,
    path::PathBuf,
    process::{Child, Command, ExitStatus, Stdio},
    sync::{Arc, Mutex, MutexGuard, Once, PoisonError},
    thread,
    time::{Duration, Instant},
};

use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{ChildStderr, ChildStdin, ChildStdout},
    sync::oneshot,
};

use crate::{
    Call, Failure,
    call::too_large,
    failure::LONGEST_REASON,
    lines::{Partial, Silence},
    link::{Incoming, Outgoing, Wire, line_of},
};

/// What every program needs to start, and none of it a secret.
const BASICS: [&str; 5] = ["PATH", "HOME", "USER", "LANG", "TMPDIR"];
/// Enough for every character a reason can hold.
const LAST_WORDS: usize = 8 * 1024;
/// How long a program may tidy up once it was asked to end.
const GRACE: Duration = Duration::from_secs(2);
/// How often somebody looks whether it has.
const LOOK: Duration = Duration::from_millis(20);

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
    input: Vec<u8>,
    accept: Vec<i32>,
    errors: bool,
}

impl Program {
    /// A program by its path, or by its name in `PATH`.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        let mut program = Self {
            path: path.into(),
            args: Vec::new(),
            variables: BTreeMap::new(),
            directory: None,
            input: Vec::new(),
            accept: Vec::new(),
            errors: false,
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

    /// What the program can read. Without it, its input is at its end from the start.
    pub fn input(mut self, input: impl Into<Vec<u8>>) -> Self {
        self.input = input.into();
        self
    }

    /// Statuses besides zero that are answers and no refusals, such as the 1 with which a search says that it found nothing.
    pub fn accept(mut self, statuses: impl IntoIterator<Item = i32>) -> Self {
        self.accept.extend(statuses);
        self
    }

    /// Follows the lines of its error output too. Only [`Program::lines`] looks at this.
    pub fn with_errors(mut self) -> Self {
        self.errors = true;
        self
    }

    /// Runs the program to its end `within` this time, and reads at most `limit` bytes of its output.
    ///
    /// Whatever it started ends with it, except for a program that moves into a process group of its own. One that has to stop is asked to first, and made to 2 seconds later, which the caller does not wait for. A status other than zero is a refusal with its error output as the reason, see [`Program::accept`].
    pub async fn run(self, within: Duration, limit: usize) -> Result<Output, Failure> {
        let name = self.name();
        let (status, stdout) = Call::to(name.as_str(), within)
            .run(|_| self.once(limit))
            .await?;
        Ok(Output {
            name,
            status,
            stdout,
        })
    }

    /// The same for code that is not async. It blocks the thread until the program ends or its time is over.
    pub fn run_blocking(self, within: Duration, limit: usize) -> Result<Output, Failure> {
        // A thread of its own, because this one may belong to a runtime, and a runtime cannot be started inside another.
        thread::scope(|scope| {
            let run = scope.spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()?
                    .block_on(self.run(within, limit))
            });
            run.join()
                .unwrap_or_else(|crash| panic::resume_unwind(crash))
        })
    }

    /// Starts the program and follows what it prints, line by line, for as long as somebody reads.
    ///
    /// `quiet` is the longest it may print nothing while somebody waits for a line, and `limit` the longest line in bytes. [`Duration::MAX`] lets it be silent for ever, so that only its reader ends it.
    ///
    /// ```
    /// # use std::time::Duration;
    /// # use foundation::{Failure, Program};
    /// # async fn build() -> Result<(), Failure> {
    /// let mut lines = Program::new("make").lines(Duration::from_secs(60), 64 * 1024)?;
    /// while let Some(line) = lines.next().await? {
    ///     println!("{line}");
    /// }
    /// # Ok(())
    /// # }
    /// ```
    pub fn lines(self, quiet: Duration, limit: usize) -> Result<Lines, Failure> {
        let name = self.name();
        let running = self
            .start(self.stdin())
            .map_err(|failure| failure.by(&name, 1))?;
        Ok(Lines {
            running: Some(running),
            name,
            limit,
            accept: self.accept,
            errors: self.errors,
            printed: Partial::default(),
            complained: Partial::default(),
            words: Words::default(),
            status: None,
            silence: Silence::new(quiet),
        })
    }

    /// Starts a program that stays and talks, for a [`Link`](crate::Link). Each message is one line of its input or its output, and `limit` the longest it may send, in bytes.
    ///
    /// Its error output is the reason when it ends by itself. The end of the link ends the program, which is asked to first.
    pub fn talk(self, limit: usize) -> Result<Wire<Talking, TalkingTo>, Failure> {
        let name = self.name();
        let started = self.start(Stdio::piped());
        let mut running = started.map_err(|failure| failure.by(&name, 1))?;
        let outgoing = TalkingTo(running.stdin.take());
        let incoming = Talking {
            running,
            limit,
            printed: Partial::default(),
            words: Words::default(),
        };
        Ok(Wire { incoming, outgoing })
    }

    fn name(&self) -> String {
        let name = self.path.file_name().unwrap_or_default();
        name.to_string_lossy().into_owned()
    }

    async fn once(&self, limit: usize) -> Result<(i32, Vec<u8>), Failure> {
        let mut running = self.start(self.stdin())?;
        let mut words = Words::default();
        let mut stdout = Vec::new();
        loop {
            match running.turn().await? {
                Turn::Printed(chunk) => {
                    stdout.extend_from_slice(&chunk);
                    if stdout.len() > limit {
                        return Err(too_large("answer", limit));
                    }
                    words.printed(&chunk);
                }
                Turn::Complained(chunk) => words.complained(&chunk),
                Turn::Ended(status) => return Ok((words.judge(status, &self.accept)?, stdout)),
            }
        }
    }

    fn stdin(&self) -> Stdio {
        if self.input.is_empty() {
            Stdio::null()
        } else {
            Stdio::piped()
        }
    }

    fn start(&self, stdin: Stdio) -> Result<Running, Failure> {
        #[expect(clippy::disallowed_methods, reason = "this is the way through")]
        let mut command = Command::new(&self.path);
        command
            .args(&self.args)
            .env_clear()
            .envs(&self.variables)
            .stdin(stdin)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        if let Some(directory) = &self.directory {
            command.current_dir(directory);
        }
        let mut child = command.spawn()?;
        let (stdin, stdout, stderr) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (group, ended) = Group::watch(child)?;
        // From here on it is ended when something fails.
        let mut running = Running {
            group,
            ended,
            stdin: None,
            stdout: None,
            stderr: None,
            input: self.input.clone(),
            taken: 0,
            status: None,
        };
        running.stdin = stdin.map(ChildStdin::from_std).transpose()?;
        running.stdout = stdout.map(ChildStdout::from_std).transpose()?;
        running.stderr = stderr.map(ChildStderr::from_std).transpose()?;
        Ok(running)
    }
}

/// What a program printed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    /// Who printed it, for the failures it gives.
    name: String,
    /// How it ended: zero, or one of those from [`Program::accept`].
    pub status: i32,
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

/// The lines of a program that runs, from [`Program::lines`]. Dropping them ends it.
#[derive(Debug)]
#[must_use = "the program ends when nobody follows it"]
pub struct Lines {
    running: Option<Running>,
    name: String,
    limit: usize,
    accept: Vec<i32>,
    errors: bool,
    printed: Partial,
    complained: Partial,
    words: Words,
    status: Option<ExitStatus>,
    silence: Silence,
}

impl Lines {
    /// The next line without its line break, or nothing once the program has ended well. Bytes that are no text are replaced.
    ///
    /// The program waits while nobody calls this. Dropping the future loses nothing, and the silence goes on with the next one.
    pub async fn next(&mut self) -> Result<Option<String>, Failure> {
        let next = self.advance().await;
        if !matches!(next, Ok(Some(_))) {
            self.running = None;
        }
        next.map_err(|failure| failure.by(&self.name, 1))
    }

    async fn advance(&mut self) -> Result<Option<String>, Failure> {
        let Some(running) = &mut self.running else {
            return Ok(None);
        };
        loop {
            let is_over = self.status.is_some();
            for partial in [&mut self.printed, &mut self.complained] {
                if let Some(line) = partial.line("line", self.limit, is_over)? {
                    return Ok(Some(line));
                }
            }
            if let Some(status) = self.status {
                return self.words.judge(status, &self.accept).map(|_| None);
            }
            match self.silence.wait(running.turn()).await?? {
                Turn::Printed(chunk) => {
                    self.words.printed(&chunk);
                    self.printed.add(&chunk);
                }
                Turn::Complained(chunk) => {
                    self.words.complained(&chunk);
                    if self.errors {
                        self.complained.add(&chunk);
                    }
                }
                Turn::Ended(status) => self.status = Some(status),
            }
        }
    }
}

/// What a program says to a [`Link`](crate::Link), from [`Program::talk`]. Dropping it ends the program.
#[derive(Debug)]
pub struct Talking {
    running: Running,
    limit: usize,
    printed: Partial,
    words: Words,
}

impl Incoming for Talking {
    async fn next(&mut self) -> Result<Option<String>, Failure> {
        loop {
            if let Some(line) = self.printed.line("message", self.limit, false)? {
                return Ok(Some(line));
            }
            match self.running.turn().await? {
                Turn::Printed(chunk) => self.printed.add(&chunk),
                Turn::Complained(chunk) => self.words.complained(&chunk),
                // One that is started again can work, so this is no refusal.
                Turn::Ended(status) => {
                    return match self.words.judge(status, &[]) {
                        Ok(_) => Ok(None),
                        Err(failure) => Err(Failure::unavailable(failure.reason)),
                    };
                }
            }
        }
    }
}

/// The input of a program that talks, from [`Program::talk`].
#[derive(Debug)]
pub struct TalkingTo(Option<ChildStdin>);

impl Outgoing for TalkingTo {
    async fn send(&mut self, message: String) -> Result<(), Failure> {
        let Some(stdin) = &mut self.0 else {
            return Err(Failure::broken("it has no input"));
        };
        Ok(stdin.write_all(&line_of(message)).await?)
    }
}

/// The last of what a program said, where it says why it gave up.
#[derive(Debug, Default)]
struct Words {
    printed: Vec<u8>,
    complained: Vec<u8>,
}

impl Words {
    fn printed(&mut self, chunk: &[u8]) {
        keep_last(&mut self.printed, chunk);
    }

    fn complained(&mut self, chunk: &[u8]) {
        keep_last(&mut self.complained, chunk);
    }

    /// The status when it is an answer, and otherwise a refusal in the words of the program.
    fn judge(&self, status: ExitStatus, accept: &[i32]) -> Result<i32, Failure> {
        if let Some(code) = status
            .code()
            .filter(|code| *code == 0 || accept.contains(code))
        {
            return Ok(code);
        }
        let words = [&self.complained, &self.printed]
            .into_iter()
            .map(|output| last_of(output))
            .find(|words| !words.is_empty());
        Err(Failure::refused(
            words.unwrap_or_else(|| format!("it ended with {status}")),
        ))
    }
}

fn keep_last(kept: &mut Vec<u8>, chunk: &[u8]) {
    kept.extend_from_slice(chunk);
    kept.drain(..kept.len().saturating_sub(LAST_WORDS));
}

fn last_of(output: &[u8]) -> String {
    let output = String::from_utf8_lossy(&output[output.len().saturating_sub(LAST_WORDS)..]);
    let words = output.trim();
    let start = words.char_indices().rev().nth(LONGEST_REASON - 1);
    words[start.map_or(0, |(start, _)| start)..].to_owned()
}

/// One step of a program that runs.
enum Turn {
    Printed(Vec<u8>),
    Complained(Vec<u8>),
    /// It has ended, and everything it printed was read.
    Ended(ExitStatus),
}

/// A program that somebody waits for. Dropping it ends the program.
#[derive(Debug)]
struct Running {
    group: Arc<Group>,
    ended: oneshot::Receiver<io::Result<ExitStatus>>,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    stderr: Option<ChildStderr>,
    input: Vec<u8>,
    /// How much of its input it has taken.
    taken: usize,
    status: Option<ExitStatus>,
}

impl Running {
    /// Waits for the next thing to happen. Dropping the future loses nothing.
    async fn turn(&mut self) -> Result<Turn, Failure> {
        let (mut printed, mut complained) = (vec![0; 8192], vec![0; 8192]);
        loop {
            if let (Some(status), None, None) = (self.status, &self.stdout, &self.stderr) {
                return Ok(Turn::Ended(status));
            }
            tokio::select! {
                status = &mut self.ended, if self.status.is_none() => {
                    let status = status.map_err(|_| Failure::broken("nobody kept its status"))?;
                    self.status = Some(status?);
                    self.stdin = None;
                }
                count = write(&mut self.stdin, &self.input[self.taken..]), if self.stdin.is_some() => {
                    self.taken += count;
                    if count == 0 || self.taken == self.input.len() {
                        self.stdin = None;
                    }
                }
                count = read(&mut self.stdout, &mut printed), if self.stdout.is_some() => {
                    match count? {
                        0 => self.stdout = None,
                        count => {
                            printed.truncate(count);
                            return Ok(Turn::Printed(printed));
                        }
                    }
                }
                count = read(&mut self.stderr, &mut complained), if self.stderr.is_some() => {
                    match count? {
                        0 => self.stderr = None,
                        count => {
                            complained.truncate(count);
                            return Ok(Turn::Complained(complained));
                        }
                    }
                }
            }
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stdin = None;
        let stdout = self.stdout.take().map(ChildStdout::into_owned_fd);
        let stderr = self.stderr.take().map(ChildStderr::into_owned_fd);
        let open = [stdout, stderr].into_iter().flatten().flatten();
        self.group.stop(open.map(without_waiting).collect());
    }
}

/// How much of the input the program took, and zero when it takes no more.
async fn write(stdin: &mut Option<ChildStdin>, input: &[u8]) -> usize {
    match stdin {
        Some(stdin) => stdin.write(input).await.unwrap_or(0),
        None => 0,
    }
}

async fn read(output: &mut Option<impl AsyncRead + Unpin>, buffer: &mut [u8]) -> io::Result<usize> {
    match output {
        Some(output) => output.read(buffer).await,
        None => Ok(0),
    }
}

/// A program and everything it started. Threads look after it and no tasks, because the runtime can end before the program does.
#[derive(Debug)]
struct Group(Mutex<Members>);

#[derive(Debug)]
struct Members {
    /// Nothing once its programs are gone, because the number can belong to somebody else then.
    number: Option<libc::pid_t>,
    is_stopping: bool,
}

/// Every group with a program in it, for the end of this process.
static GROUPS: Mutex<BTreeSet<libc::pid_t>> = Mutex::new(BTreeSet::new());

impl Group {
    /// Waits for the program on a thread of its own, and tells how it ended.
    fn watch(
        mut child: Child,
    ) -> Result<(Arc<Self>, oneshot::Receiver<io::Result<ExitStatus>>), Failure> {
        let number = libc::pid_t::try_from(child.id())
            .map_err(|_| Failure::broken("its number makes no sense"))?;
        end_with_this_process();
        lock(&GROUPS).insert(number);
        let group = Arc::new(Self(Mutex::new(Members {
            number: Some(number),
            is_stopping: false,
        })));
        let (send, ended) = oneshot::channel();
        let watched = Arc::clone(&group);
        let watching = thread::Builder::new().name("foundation-program".into());
        let begun = watching.spawn(move || {
            // The number cannot belong to anybody else until its status is collected.
            let is_known = wait_for(number);
            let is_stopping = is_known && watched.leader_ended();
            // Whoever asked may have gone.
            let _ = send.send(child.wait());
            if is_stopping {
                let begun = Instant::now();
                while signal(number, 0) && begun.elapsed() < GRACE * 2 {
                    thread::sleep(LOOK);
                }
            }
            watched.forget();
        });
        if let Err(error) = begun {
            signal(number, libc::SIGKILL);
            group.forget();
            return Err(error.into());
        }
        Ok((group, ended))
    }

    /// Ends what the program left behind, unless all of it was asked to end and can still tidy up.
    fn leader_ended(&self) -> bool {
        let mut members = lock(&self.0);
        if members.is_stopping {
            return true;
        }
        // Programs it left behind still hold its output open.
        if let Some(number) = members.number.take() {
            signal(number, libc::SIGKILL);
            lock(&GROUPS).remove(&number);
        }
        false
    }

    fn forget(&self) {
        if let Some(number) = lock(&self.0).number.take() {
            lock(&GROUPS).remove(&number);
        }
    }

    /// Asks everything that runs to end, and sees to it that it does.
    ///
    /// Somebody reads its output meanwhile, because a program that says goodbye into a pipe that is closed or full never gets to tidy up.
    fn stop(self: &Arc<Self>, mut output: Vec<File>) {
        {
            let mut members = lock(&self.0);
            let Some(number) = members.number else { return };
            members.is_stopping = true;
            signal(number, libc::SIGTERM);
        }
        let group = Arc::clone(self);
        let ending = thread::Builder::new().name("foundation-program".into());
        let begun = ending.spawn(move || {
            let begun = Instant::now();
            let mut rest = vec![0; 64 * 1024];
            while let Some(number) = { lock(&group.0).number } {
                if begun.elapsed() >= GRACE {
                    group.kill();
                }
                // The system itself can hold on to a program, and nothing ends that.
                if begun.elapsed() >= GRACE * 2 {
                    lock(&GROUPS).remove(&number);
                    return;
                }
                for file in &mut output {
                    // A program that prints without end gets its turn again.
                    let _ = (0..64).try_for_each(|_| match file.read(&mut rest) {
                        Ok(count) if count > 0 => Ok(()),
                        _ => Err(()),
                    });
                }
                thread::sleep(LOOK);
            }
        });
        if begun.is_err() {
            self.kill();
        }
    }

    fn kill(&self) {
        if let Some(number) = lock(&self.0).number {
            signal(number, libc::SIGKILL);
        }
    }
}

/// Reading from it does not wait for more to come. The runtime hands it back as one that waits.
#[expect(unsafe_code, reason = "the standard library has no way to do this")]
fn without_waiting(output: OwnedFd) -> File {
    // SAFETY: `fcntl` takes numbers, and `output` keeps the first one open.
    unsafe { libc::fcntl(output.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    File::from(output)
}

/// A thread that panicked while it held one of these left nothing half done.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// When this process ends, nobody is left to force a program.
#[expect(unsafe_code, reason = "the standard library has no way to do this")]
fn end_with_this_process() {
    static ONCE: Once = Once::new();
    extern "C" fn end() {
        // A thread that holds it does not run any more.
        if let Ok(groups) = GROUPS.try_lock() {
            for number in groups.iter() {
                signal(*number, libc::SIGKILL);
            }
        }
    }
    // SAFETY: `end` takes nothing, does not unwind, and lives as long as the process.
    ONCE.call_once(|| _ = unsafe { libc::atexit(end) });
}

/// Waits until a child of this process has ended, and leaves its status and its number where they are. Returns whether there was one.
#[expect(
    unsafe_code,
    reason = "the standard library always collects the status"
)]
fn wait_for(child: libc::pid_t) -> bool {
    let Ok(id) = libc::id_t::try_from(child) else {
        return false;
    };
    loop {
        let mut info = MaybeUninit::<libc::siginfo_t>::zeroed();
        // SAFETY: `info` is a place of the right type that `waitid` may write to, and nothing reads it.
        let done = unsafe {
            libc::waitid(
                libc::P_PID,
                id,
                info.as_mut_ptr(),
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if done == 0 {
            return true;
        }
        if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return false;
        }
    }
}

/// Sends a signal to every program of a group, and returns whether there was one. Zero only asks.
#[expect(
    unsafe_code,
    reason = "the standard library ends one process, never its group"
)]
fn signal(group: libc::pid_t, signal: libc::c_int) -> bool {
    // SAFETY: `killpg` takes two numbers and touches no memory of this process.
    unsafe { libc::killpg(group, signal) == 0 }
}
