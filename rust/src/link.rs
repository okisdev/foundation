//! A connection that stays open while both sides ask, answer, and tell each other things.

use std::{
    collections::{BTreeMap, VecDeque},
    future::poll_fn,
    io::{self, Read as _, Write as _},
    ops::Deref,
    panic::{AssertUnwindSafe, catch_unwind},
    pin::pin,
    sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError},
    task::Poll,
    thread,
    time::Duration,
};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
    task::{AbortHandle, JoinSet, yield_now},
    time::timeout,
};

use crate::{Call, Failure, Kind, lines::Partial, work::words};

/// How many questions of the other side are worked on at once.
const MOST_QUESTIONS: usize = 100;
/// How many news can wait to be heard.
const MOST_NEWS: usize = 100;
/// How many messages can wait to be sent.
const MOST_UNSENT: usize = 100;
/// How many answers that say how busy it is can wait to be sent.
const MOST_BUSY: usize = 100;
/// How often a sign of life is given within the silence that the other side accepts.
const SIGNS: u32 = 3;
/// However impatient the other side is, it gets no more signs than this allows.
const SHORTEST_PAUSE: Duration = Duration::from_millis(10);
/// How long a link that ends may take to say why, and one that cannot send any more to hear why.
const LAST_STEP: Duration = Duration::from_secs(1);
/// Every implementation can count this many milliseconds.
const LONGEST_QUIET: u64 = i32::MAX as u64;

/// What a link brings from the other side.
pub trait Incoming: Send + 'static {
    /// The next message, or nothing once the other side has closed the connection. It stops reading at the largest size it takes, and fails.
    fn next(&mut self) -> impl Future<Output = Result<Option<String>, Failure>> + Send;
}

/// What a link takes to the other side.
pub trait Outgoing: Send + 'static {
    /// Sends one message, and waits until the connection has taken it. A message holds no line break.
    fn send(&mut self, message: String) -> impl Future<Output = Result<(), Failure>> + Send;
}

/// A connection for a [`Link`]. It comes from [`over`], [`own`], [`Program::talk`](crate::Program::talk), or an [`Incoming`] and an [`Outgoing`] of the app, such as the two halves of a WebSocket.
#[derive(Debug)]
#[must_use = "nobody talks over it until a link is opened"]
pub struct Wire<I, O> {
    /// What comes from the other side.
    pub incoming: I,
    /// What goes to the other side.
    pub outgoing: O,
}

/// A stream of bytes, such as the two halves of a socket. A message is one line, and `limit` the longest that is taken, in bytes.
pub fn over<R, W>(reader: R, writer: W, limit: usize) -> Wire<Reading<R>, Writing<W>>
where
    R: AsyncRead + Send + Unpin + 'static,
    W: AsyncWrite + Send + Unpin + 'static,
{
    let incoming = Reading {
        reader,
        limit,
        kept: Partial::default(),
        chunk: vec![0; 8192],
    };
    Wire {
        incoming,
        outgoing: Writing(writer),
    }
}

/// The messages of a stream of bytes, from [`over`].
#[derive(Debug)]
pub struct Reading<R> {
    reader: R,
    limit: usize,
    kept: Partial,
    chunk: Vec<u8>,
}

impl<R: AsyncRead + Send + Unpin + 'static> Incoming for Reading<R> {
    async fn next(&mut self) -> Result<Option<String>, Failure> {
        loop {
            // What is left at the end was cut off, and is no message.
            if let Some(line) = self.kept.line("message", self.limit, false)? {
                return Ok(Some(line));
            }
            match self.reader.read(&mut self.chunk).await? {
                0 => return Ok(None),
                count => self.kept.add(&self.chunk[..count]),
            }
        }
    }
}

/// The way into a stream of bytes, from [`over`].
#[derive(Debug)]
pub struct Writing<W>(W);

impl<W: AsyncWrite + Send + Unpin + 'static> Outgoing for Writing<W> {
    async fn send(&mut self, message: String) -> Result<(), Failure> {
        self.0.write_all(&line_of(message)).await?;
        Ok(self.0.flush().await?)
    }
}

pub(crate) fn line_of(message: String) -> Vec<u8> {
    let mut line = message.into_bytes();
    line.push(b'\n');
    line
}

/// The input and the output of this program, for one that was started with [`Program::talk`](crate::Program::talk) or its like in another language.
///
/// From then on nothing else may read the one or print to the other. Print to the error output instead.
pub fn own(limit: usize) -> Result<Wire<Reading<OwnInput>, OwnOutput>, Failure> {
    // Threads and no tasks, because a read of the input cannot be given up, and the runtime would wait for it.
    let (arrived, chunks) = mpsc::channel(1);
    let reading = thread::Builder::new().name("foundation-input".into());
    reading.spawn(move || {
        let mut chunk = vec![0; 8192];
        loop {
            let read = io::stdin().read(&mut chunk);
            let is_over = !matches!(read, Ok(count) if count > 0);
            let sent = arrived.blocking_send(read.map(|count| chunk[..count].to_vec()));
            if is_over || sent.is_err() {
                return;
            }
        }
    })?;
    let (messages, mut unsent) = mpsc::channel::<Unsent>(1);
    let writing = thread::Builder::new().name("foundation-output".into());
    writing.spawn(move || {
        while let Some((line, done)) = unsent.blocking_recv() {
            let mut output = io::stdout().lock();
            // Whoever sent it may have gone.
            let _ = done.send(output.write_all(&line).and_then(|()| output.flush()));
        }
    })?;
    let Wire { incoming, .. } = over(OwnInput { chunks }, tokio::io::sink(), limit);
    Ok(Wire {
        incoming,
        outgoing: OwnOutput(messages),
    })
}

type Unsent = (Vec<u8>, oneshot::Sender<io::Result<()>>);

/// The input of this program, from [`own`].
#[derive(Debug)]
pub struct OwnInput {
    chunks: mpsc::Receiver<io::Result<Vec<u8>>>,
}

impl AsyncRead for OwnInput {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.chunks.poll_recv(context).map(|chunk| {
            // The thread reads no more at once than whoever asks here has room for.
            buffer.put_slice(&chunk.transpose()?.unwrap_or_default());
            Ok(())
        })
    }
}

/// The output of this program, from [`own`].
#[derive(Debug)]
pub struct OwnOutput(mpsc::Sender<Unsent>);

impl Outgoing for OwnOutput {
    async fn send(&mut self, message: String) -> Result<(), Failure> {
        let (done, sent) = oneshot::channel();
        let gone = || Failure::broken("nobody writes the output any more");
        let line = (line_of(message), done);
        self.0.send(line).await.map_err(|_| gone())?;
        Ok(sent.await.map_err(|_| gone())??)
    }
}

/// What this side does. A link shares it, and calls it from several tasks at once.
pub trait Side: Send + Sync + 'static {
    /// Asks for what is true now. It runs each time a link opens, and nothing is [heard](Side::hear) before it has ended well.
    ///
    /// A side that needs nothing from the other returns `Ok(())`. A failure ends the link, because everything told after that would build on a gap.
    fn catch_up(&self, peer: &Peer) -> impl Future<Output = Result<(), Failure>> + Send;

    /// Hears what the other side tells, one after another. A failure ends the link, and the next one catches up.
    fn hear(&self, news: Value) -> impl Future<Output = Result<(), Failure>> + Send;

    /// Answers a question. The future is dropped when nobody waits for the answer any more. Left out, this side answers none.
    fn answer(&self, question: Value) -> impl Future<Output = Result<Value, Failure>> + Send {
        let _ = question;
        async { Err(Failure::refused("it answers no questions")) }
    }

    /// Something arrived. Pass it on to the [`Run`](crate::work::Run) that the link belongs to.
    fn alive(&self) {}
}

/// What this side asks of a link.
#[derive(Clone, Debug)]
pub struct Terms {
    /// The versions that this side speaks. Both take the highest one they share.
    pub versions: Vec<u32>,
    /// How long opening may take, up to the first message of the other side.
    pub within: Duration,
    /// The longest silence it accepts. The other side sends something three times as often.
    pub quiet: Duration,
}

/// A link that is open, or opening. Dropping it ends the link.
///
/// It does not come back by itself. Open it inside of [`Work`](crate::Work) that may be restarted any number of times.
///
/// ```
/// # use std::{path::PathBuf, time::Duration};
/// # use foundation::{Call, Failure, Link, Work, link::{self, Peer, Side, Terms}, work::Run};
/// # use serde_json::Value;
/// struct App(Run);
///
/// impl Side for App {
///     async fn catch_up(&self, peer: &Peer) -> Result<(), Failure> {
///         let _now: Value = peer.ask("status", Duration::from_secs(5)).await?;
///         Ok(())
///     }
///
///     async fn hear(&self, _news: Value) -> Result<(), Failure> {
///         Ok(())
///     }
///
///     fn alive(&self) {
///         self.0.alive();
///     }
/// }
///
/// # #[cfg(unix)]
/// # fn follow(socket: PathBuf) -> foundation::work::Worker {
/// Work::new(Duration::from_secs(60)).restarts(u32::MAX).start(move |run| {
///     let socket = socket.clone();
///     async move {
///         let call = Call::to("daemon", Duration::from_secs(5));
///         let stream = call.run(async |attempt| attempt.unix(&socket).await).await?;
///         let (reader, writer) = stream.into_split();
///         let terms = Terms {
///             versions: vec![1],
///             within: Duration::from_secs(5),
///             quiet: Duration::from_secs(30),
///         };
///         let link = Link::open("daemon", link::over(reader, writer, 64 * 1024), terms, App(run.clone()));
///         tokio::select! {
///             ended = link.ended() => ended,
///             () = run.stopping() => Ok(link.close().await),
///         }
///     }
/// })
/// # }
/// ```
#[derive(Debug)]
#[must_use = "dropping it ends the link"]
pub struct Link(Peer);

impl Link {
    /// Opens a link to `peer`, a name a person knows. It returns at once, and whoever asks waits until the link is open.
    #[expect(
        clippy::disallowed_methods,
        reason = "it ends with the link, which says how"
    )]
    pub fn open<I: Incoming, O: Outgoing>(
        peer: impl Into<String>,
        wire: Wire<I, O>,
        terms: Terms,
        side: impl Side,
    ) -> Self {
        let shared = Arc::new(Shared {
            peer: peer.into(),
            version: OnceLock::new(),
            questions: Mutex::new(Questions::default()),
            unsent: Mutex::new(VecDeque::new()),
            news: Notify::new(),
            room: Arc::new(Semaphore::new(MOST_UNSENT)),
            phase: watch::Sender::new(Phase::Opening),
            closing: watch::Sender::new(false),
            is_gone: watch::Sender::new(false),
        });
        tokio::spawn(drive(Arc::clone(&shared), wire, terms, Arc::new(side)));
        Self(Peer(shared))
    }
}

impl Deref for Link {
    type Target = Peer;

    fn deref(&self) -> &Peer {
        &self.0
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.0.0.closing.send_replace(true);
    }
}

/// The other side of a [`Link`]. It can be cloned, and does not keep the link open.
#[derive(Clone, Debug)]
pub struct Peer(Arc<Shared>);

#[derive(Debug)]
struct Shared {
    peer: String,
    version: OnceLock<u32>,
    questions: Mutex<Questions>,
    unsent: Mutex<VecDeque<Message>>,
    /// Something was put there.
    news: Notify,
    room: Arc<Semaphore>,
    phase: watch::Sender<Phase>,
    closing: watch::Sender<bool>,
    /// The connection is closed too.
    is_gone: watch::Sender<bool>,
}

#[derive(Debug, Default)]
struct Questions {
    last: u64,
    /// Who waits for which answer.
    open: BTreeMap<u64, oneshot::Sender<Result<Value, Failure>>>,
}

#[derive(Clone, Debug)]
enum Phase {
    Opening,
    Open,
    /// With the failure, unless it was closed here.
    Ended(Option<Failure>),
}

/// A message that waits to be sent.
#[derive(Debug)]
struct Message {
    text: String,
    /// The question in it, which can still be withdrawn.
    question: Option<u64>,
    /// The question of the other side that it answers, which can be withdrawn as well.
    answers: Option<u64>,
    is_last: bool,
    is_busy: bool,
    /// Takes a place among those that wait. What cannot pile up needs none.
    _room: Option<OwnedSemaphorePermit>,
    sent: Option<oneshot::Sender<()>>,
}

impl Message {
    fn new(content: &Value) -> Self {
        Self {
            text: content.to_string(),
            question: None,
            answers: None,
            is_last: false,
            is_busy: false,
            _room: None,
            sent: None,
        }
    }
}

impl Peer {
    /// The version that both sides agreed on, once they have.
    pub fn version(&self) -> Option<u32> {
        self.0.version.get().copied()
    }

    /// Asks a question, and waits at most this long for the answer, also for the link to open. Dropping the future withdraws the question.
    pub async fn ask<A: DeserializeOwned>(
        &self,
        question: impl Serialize,
        within: Duration,
    ) -> Result<A, Failure> {
        let question = value_of(question)?;
        let answer = Call::to(self.0.peer.as_str(), within)
            .run(|_| self.answer_to(question))
            .await?;
        serde_json::from_value(answer).map_err(|error| {
            Failure::broken(format!("the answer makes no sense: {error}")).by(&self.0.peer, 1)
        })
    }

    async fn answer_to(&self, question: Value) -> Result<Value, Failure> {
        let room = self.0.room_to_send().await?;
        let (answer, answered) = oneshot::channel();
        let asked = {
            let mut questions = lock(&self.0.questions);
            // Ended in this moment, so nobody would ever answer.
            self.0.is_open()?;
            questions.last += 1;
            let id = questions.last;
            questions.open.insert(id, answer);
            let mut message = Message::new(&json!({ "id": id, "ask": question }));
            message.question = Some(id);
            message._room = Some(room);
            self.0.put(message);
            Asked(&self.0, id)
        };
        let answer = answered.await;
        drop(asked);
        answer.unwrap_or_else(|_| Err(self.0.why_ended()))
    }

    /// Tells the other side something it did not ask for, and waits at most this long until it is sent.
    pub async fn tell(&self, news: impl Serialize, within: Duration) -> Result<(), Failure> {
        let news = value_of(news)?;
        let tell = async {
            let mut message = Message::new(&json!({ "news": news }));
            message._room = Some(self.0.room_to_send().await?);
            let (sent, is_sent) = oneshot::channel();
            message.sent = Some(sent);
            self.0.put(message);
            is_sent.await.map_err(|_| self.0.why_ended())
        };
        Call::to(self.0.peer.as_str(), within).run(|_| tell).await
    }

    /// Waits for the end of the link. It is `Ok` when this side closed it, and otherwise says why it ended.
    pub async fn ended(&self) -> Result<(), Failure> {
        let mut phase = self.0.phase.subscribe();
        let ended = phase
            .wait_for(|phase| matches!(phase, Phase::Ended(_)))
            .await;
        match ended.as_deref() {
            Ok(Phase::Ended(Some(failure))) => Err(failure.clone()),
            _ => Ok(()),
        }
    }

    /// Ends the link, tells the other side, and waits until the connection is closed. That takes a second at most.
    pub async fn close(&self) {
        self.0.closing.send_replace(true);
        // It cannot fail while this holds the sender.
        let _ = self
            .0
            .is_gone
            .subscribe()
            .wait_for(|is_gone| *is_gone)
            .await;
    }
}

/// A question that is under way. Dropping it withdraws the question, unless the answer came.
struct Asked<'a>(&'a Shared, u64);

impl Drop for Asked<'_> {
    fn drop(&mut self) {
        let Self(shared, id) = self;
        if lock(&shared.questions).open.remove(id).is_none() {
            return;
        }
        let was_unsent = {
            let mut unsent = lock(&shared.unsent);
            let before = unsent.len();
            unsent.retain(|message| message.question != Some(*id));
            unsent.len() < before
        };
        if !was_unsent {
            shared.put(Message::new(&json!({ "id": id, "cancel": true })));
        }
    }
}

impl Shared {
    fn put(&self, message: Message) {
        // Whatever comes after the last message has nobody who sends it.
        let mut unsent = lock(&self.unsent);
        if unsent.back().is_none_or(|last| !last.is_last) {
            unsent.push_back(message);
            self.news.notify_one();
        }
    }

    /// Waits until the link is open and has room for one more message.
    async fn room_to_send(&self) -> Result<OwnedSemaphorePermit, Failure> {
        let mut phase = self.phase.subscribe();
        // It cannot fail while this holds the sender.
        let _ = phase
            .wait_for(|phase| !matches!(phase, Phase::Opening))
            .await;
        self.is_open()?;
        // Closed when the link ends.
        let room = Arc::clone(&self.room).acquire_owned().await;
        room.map_err(|_| self.why_ended())
    }

    fn is_open(&self) -> Result<(), Failure> {
        match &*self.phase.borrow() {
            Phase::Ended(_) => Err(self.why_ended()),
            Phase::Opening | Phase::Open => Ok(()),
        }
    }

    fn why_ended(&self) -> Failure {
        match &*self.phase.borrow() {
            Phase::Ended(Some(failure)) => failure.clone(),
            _ => Failure::new(Kind::Cancelled, "it was closed").by(&self.peer, 1),
        }
    }

    /// Ends every question that is open. Only the first end counts.
    fn end(&self, failure: Option<Failure>) {
        let failure = failure.map(|failure| failure.by(&self.peer, 1));
        self.phase.send_if_modified(|phase| {
            let is_first = !matches!(phase, Phase::Ended(_));
            if is_first {
                *phase = Phase::Ended(failure);
            }
            is_first
        });
        self.room.close();
        // Dropping these tells whoever waits to look at the phase.
        lock(&self.questions).open.clear();
    }
}

/// How a link comes to its end.
enum End {
    /// This side ends it, with a failure unless it was asked to.
    Here(Option<Failure>),
    /// The connection does not carry anything any more, or the other side has said goodbye.
    There(Failure),
}

/// Whatever becomes of the task, nobody waits for a link that is gone.
struct Gone(Arc<Shared>);

impl Drop for Gone {
    fn drop(&mut self) {
        self.0.end(Some(Failure::broken("it was cut off")));
        self.0.is_gone.send_replace(true);
        lock(&self.0.unsent).clear();
    }
}

async fn drive<I: Incoming, O: Outgoing, S: Side>(
    shared: Arc<Shared>,
    wire: Wire<I, O>,
    terms: Terms,
    side: Arc<S>,
) {
    // The first one here, so that it is the last one to go, after the connection.
    let _gone = Gone(Arc::clone(&shared));
    let quiet = u64::try_from(terms.quiet.as_millis())
        .map_or(LONGEST_QUIET, |quiet| quiet.min(LONGEST_QUIET));
    let hello = json!({ "hello": { "versions": terms.versions, "quiet": quiet } });
    shared.put(Message::new(&hello));
    let (pause, pauses) = watch::channel(None);
    let (heard, news) = mpsc::channel(MOST_NEWS);
    // A set, because dropping it ends the tasks inside.
    let answers = Mutex::new(JoinSet::new());
    let Wire {
        mut incoming,
        outgoing,
    } = wire;
    let mut write = pin!(write(&shared, outgoing, pauses, terms.quiet));
    let mut read = Box::pin(read(
        &shared,
        &mut incoming,
        &terms,
        &side,
        &answers,
        pause,
        heard,
    ));
    let hear = pin!(hear(&shared, &side, news));
    let mut closing = shared.closing.subscribe();
    // It cannot fail while this holds the sender.
    let closed = async { _ = closing.wait_for(|closing| *closing).await };
    let (end, is_writing) = tokio::select! {
        biased;
        end = &mut read => (end, true),
        failure = &mut write => {
            // Its last words can say more about it than a pipe that broke.
            let end = timeout(LAST_STEP, &mut read).await;
            (end.unwrap_or(End::There(failure)), false)
        }
        end = hear => (end, true),
        () = closed => (End::Here(None), true),
    };
    drop(read);
    lock(&answers).abort_all();
    match end {
        End::Here(failure) => {
            let reason = failure.as_ref().map(|failure| failure.reason.clone());
            let bye = json!({ "bye": reason.as_deref().unwrap_or("it was closed") });
            shared.end(failure);
            if is_writing {
                shared.put(Message {
                    is_last: true,
                    ..Message::new(&bye)
                });
                let goodbye = async {
                    write.await;
                    // The other side closes the connection when it hears that. A program tidies up first, and would be ended over it.
                    while let Ok(Some(_)) = incoming.next().await {}
                };
                // One that does not listen any more holds nothing up.
                let _ = timeout(LAST_STEP, goodbye).await;
            }
        }
        End::There(failure) => shared.end(Some(failure)),
    }
}

/// Sends what waits, and a sign of life when there is nothing. It ends when the connection fails, or after the last message.
async fn write(
    shared: &Shared,
    mut outgoing: impl Outgoing,
    mut pauses: watch::Receiver<Option<Duration>>,
    longest: Duration,
) -> Failure {
    loop {
        let next = lock(&shared.unsent).pop_front();
        let Some(message) = next else {
            let pause = *pauses.borrow_and_update();
            tokio::select! {
                () = shared.news.notified() => {}
                // The other side has said how long it waits. Afterwards nothing changes here.
                Ok(()) = pauses.changed() => {}
                () = tokio::time::sleep(pause.unwrap_or_default()), if pause.is_some() => {
                    shared.put(Message::new(&json!({ "alive": true })));
                }
            }
            continue;
        };
        if message
            .sent
            .as_ref()
            .is_some_and(oneshot::Sender::is_closed)
        {
            // Whoever told it was already told that it was not sent.
            continue;
        }
        match timeout(longest, outgoing.send(message.text)).await {
            Ok(Ok(())) => {}
            Ok(Err(failure)) => return failure,
            Err(_) => {
                let reason = format!("it took no message for {} ms", longest.as_millis());
                return Failure::new(Kind::Timeout, reason);
            }
        }
        if let Some(sent) = message.sent {
            // Whoever told it may have gone meanwhile.
            let _ = sent.send(());
        }
        if message.is_last {
            return Failure::new(Kind::Cancelled, "it was closed");
        }
    }
}

/// Takes what arrives, until the link ends.
async fn read<S: Side>(
    shared: &Arc<Shared>,
    incoming: &mut impl Incoming,
    terms: &Terms,
    side: &Arc<S>,
    answers: &Mutex<JoinSet<()>>,
    pause: watch::Sender<Option<Duration>>,
    news: mpsc::Sender<Value>,
) -> End {
    let within = terms.within.as_millis();
    let late = || Failure::new(Kind::Timeout, format!("no hello within {within} ms"));
    let arrived = match timeout(terms.within, incoming.next()).await {
        Ok(arrived) => arrived,
        Err(_) => return End::Here(Some(late())),
    };
    let first = match text_of(arrived) {
        Ok(text) => text,
        Err(end) => return end,
    };
    side.alive();
    let (versions, their_quiet) = match Received::parse(&first) {
        Some(Received::Hello { versions, quiet }) => (versions, quiet),
        Some(Received::Bye(reason)) => return End::There(Failure::unavailable(reason)),
        _ => return End::Here(Some(Failure::broken("it did not begin with a hello"))),
    };
    let ours = terms.versions.iter().copied();
    let Some(version) = ours.filter(|version| versions.contains(version)).max() else {
        let list = |versions: &[u32]| {
            let versions: Vec<_> = versions.iter().map(u32::to_string).collect();
            versions.join(", ")
        };
        return End::Here(Some(Failure::refused(format!(
            "the other side speaks version {}, and this one speaks {}",
            list(&versions),
            list(&terms.versions)
        ))));
    };
    let _ = shared.version.set(version);
    pause.send_replace(Some((their_quiet / SIGNS).max(SHORTEST_PAUSE)));
    shared.phase.send_replace(Phase::Open);

    let mut working: BTreeMap<u64, AbortHandle> = BTreeMap::new();
    loop {
        let arrived = match timeout(terms.quiet, incoming.next()).await {
            Ok(arrived) => arrived,
            Err(_) => {
                let reason = format!("it was silent for {} ms", terms.quiet.as_millis());
                return End::Here(Some(Failure::new(Kind::Timeout, reason)));
            }
        };
        let text = match text_of(arrived) {
            Ok(text) => text,
            Err(end) => return end,
        };
        side.alive();
        while lock(answers).try_join_next().is_some() {}
        working.retain(|_, work| !work.is_finished());
        match Received::parse(&text) {
            Some(Received::Alive) => {}
            Some(Received::Bye(reason)) => return End::There(Failure::unavailable(reason)),
            Some(Received::News(value)) => {
                if news.try_send(value).is_err() {
                    let reason = format!("{MOST_NEWS} news wait already");
                    return End::Here(Some(Failure::unavailable(reason)));
                }
                // Many can arrive in one piece, and whoever hears them needs a turn.
                yield_now().await;
            }
            Some(Received::Answer(id, answer)) => {
                // Nobody may wait for it any more.
                if let Some(asked) = lock(&shared.questions).open.remove(&id) {
                    let _ = asked.send(answer);
                }
            }
            Some(Received::Cancel(id)) => {
                if let Some(work) = working.remove(&id) {
                    work.abort();
                }
                lock(&shared.unsent).retain(|message| message.answers != Some(id));
            }
            Some(Received::Ask(id, _)) if working.contains_key(&id) => {
                let reason = format!("it asked twice with the number {id}");
                return End::Here(Some(Failure::broken(reason)));
            }
            Some(Received::Ask(id, _)) if working.len() >= MOST_QUESTIONS => {
                let reason = format!("it is busy with {MOST_QUESTIONS} other questions");
                let is_busy = |message: &&Message| message.is_busy;
                if lock(&shared.unsent).iter().filter(is_busy).count() >= MOST_BUSY {
                    let reason = "it asks without end and takes no answer";
                    return End::Here(Some(Failure::unavailable(reason)));
                }
                let failure = Failure::unavailable(reason);
                shared.put(Message {
                    is_busy: true,
                    answers: Some(id),
                    ..Message::new(&json!({ "id": id, "failure": failure }))
                });
            }
            Some(Received::Ask(id, question)) => {
                let (shared, side) = (Arc::clone(shared), Arc::clone(side));
                let work = lock(answers).spawn(async move {
                    let reply = match caught(side.answer(question)).await {
                        Ok(answer) => json!({ "id": id, "answer": answer }),
                        Err(failure) if failure.is_denied() => {
                            json!({ "id": id, "failure": failure, "denied": true })
                        }
                        Err(failure) => json!({ "id": id, "failure": failure }),
                    };
                    let room = Arc::clone(&shared.room).acquire_owned().await;
                    shared.put(Message {
                        _room: room.ok(),
                        answers: Some(id),
                        ..Message::new(&reply)
                    });
                });
                working.insert(id, work);
            }
            Some(Received::Hello { .. }) | None => {
                let reason = "it sent something that is no message";
                return End::Here(Some(Failure::broken(reason)));
            }
        }
    }
}

/// Catches up, and then hears what is told.
async fn hear<S: Side>(
    shared: &Arc<Shared>,
    side: &Arc<S>,
    mut news: mpsc::Receiver<Value>,
) -> End {
    let mut phase = shared.phase.subscribe();
    let _ = phase
        .wait_for(|phase| !matches!(phase, Phase::Opening))
        .await;
    let peer = Peer(Arc::clone(shared));
    let failed = |what: &str, failure: Failure| {
        let reason = format!("it could not {what}: {failure}");
        End::Here(Some(Failure::new(failure.kind, reason)))
    };
    if let Err(failure) = caught(side.catch_up(&peer)).await {
        return failed("catch up", failure);
    }
    while let Some(one) = news.recv().await {
        if let Err(failure) = caught(side.hear(one)).await {
            return failed("take the news", failure);
        }
    }
    // The reader has ended, and says why.
    std::future::pending().await
}

/// A message, or how a connection that brings none any more ends the link.
fn text_of(arrived: Result<Option<String>, Failure>) -> Result<String, End> {
    match arrived {
        Ok(Some(text)) => Ok(text),
        Ok(None) => Err(End::There(Failure::unavailable(
            "the connection was closed",
        ))),
        Err(failure) if failure.kind == Kind::TooLarge => Err(End::Here(Some(failure))),
        Err(failure) => Err(End::There(failure)),
    }
}

/// Turns a panic into a failure.
async fn caught<T>(work: impl Future<Output = Result<T, Failure>>) -> Result<T, Failure> {
    let mut work = pin!(work);
    poll_fn(|context| {
        catch_unwind(AssertUnwindSafe(|| work.as_mut().poll(context)))
            .unwrap_or_else(|panic| Poll::Ready(Err(Failure::broken(words(panic.as_ref())))))
    })
    .await
}

fn value_of(content: impl Serialize) -> Result<Value, Failure> {
    serde_json::to_value(content)
        .map_err(|error| Failure::refused(format!("it cannot be sent: {error}")))
}

/// What the other side sends.
enum Received {
    Hello { versions: Vec<u32>, quiet: Duration },
    Ask(u64, Value),
    Answer(u64, Result<Value, Failure>),
    Cancel(u64),
    News(Value),
    Alive,
    Bye(String),
}

impl Received {
    fn parse(text: &str) -> Option<Self> {
        let mut fields: Map<String, Value> = serde_json::from_str(text).ok()?;
        let received = if let Some(id) = fields.remove("id") {
            let id = id.as_u64()?;
            if let Some(question) = fields.remove("ask") {
                Self::Ask(id, question)
            } else if let Some(answer) = fields.remove("answer") {
                Self::Answer(id, Ok(answer))
            } else if let Some(failure) = fields.remove("failure") {
                let failure: Failure = serde_json::from_value(failure).ok()?;
                let reason = failure.reason.clone();
                let failure = failure.because(reason);
                Self::Answer(
                    id,
                    Err(match fields.remove("denied") {
                        Some(denied) => (denied == true).then(|| failure.marked_denied())?,
                        None => failure,
                    }),
                )
            } else {
                (fields.remove("cancel")? == true).then_some(Self::Cancel(id))?
            }
        } else if let Some(news) = fields.remove("news") {
            Self::News(news)
        } else if let Some(alive) = fields.remove("alive") {
            (alive == true).then_some(Self::Alive)?
        } else if let Some(Value::String(reason)) = fields.remove("bye") {
            Self::Bye(reason)
        } else {
            let hello = fields.remove("hello")?;
            Self::Hello {
                versions: serde_json::from_value(hello.get("versions")?.clone()).ok()?,
                quiet: quiet_of(hello.get("quiet")?)?,
            }
        };
        fields.is_empty().then_some(received)
    }
}

/// Whole milliseconds, but nobody is turned away over a fraction.
fn quiet_of(quiet: &Value) -> Option<Duration> {
    let quiet = quiet.as_f64().filter(|quiet| *quiet >= 0.0)?;
    Duration::try_from_secs_f64(quiet / 1000.0).ok()
}

/// A thread that panicked while it held one of these left nothing half done.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
