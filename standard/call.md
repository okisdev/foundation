# Call

A call is anything that waits for an answer from outside the process: a request, a socket, a database, another program.

## Rules

### call.1 Every call ends by its deadline

The caller states how long the whole call may take, from the first attempt to the last byte of the answer. There is no default, because only the caller knows how long a person or a program can wait. A limit on each read is not a deadline: a peer that sends one byte a second passes every one of them.

### call.2 A failure says who failed and why

It carries the peer's name and the peer's own words. Of a program, that is the end of its error output, where it says why it gave up, or the end of its output when it said nothing there, as compilers do. A status code alone sends someone to a log on another machine.

A status other than zero is a refusal, unless the caller says which ones are answers. Some programs report with one that they found nothing. The answer holds the status, so nobody has to read it out of the words.

### call.3 Only a failure that can pass is tried again, and only when that is safe

A call is tried once unless the caller says how many attempts are safe. Only `unavailable` is tried again.

- The wait starts at 100 ms and doubles up to 5 s. Each wait is a random length between half of that and all of it, so that many callers do not return at the same moment.
- When the peer names a wait, that is the least the caller waits.
- All attempts share the one deadline. When the next wait would pass it, the call ends at once with the last failure. When the deadline comes during an attempt, the failure is a `timeout` that also repeats the last reason.

### call.4 Stopping a call stops the work

A deadline or a caller that goes away ends the work itself, not only the wait for it. For a program, that includes the programs it started, also when it exits well and leaves them behind.

A program that has to stop is asked to end first, together with those it started, so that it can remove a lock or a file it wrote halfway. Whatever it still prints is read and thrown away, because a full pipe would stop it. What still runs 2 seconds later is ended by force, or at once when the process that started it ends before that. The caller does not wait for that. What a program leaves behind when it exits is ended at once.

A program that should live on is [work](work.md), not a call, and one that answers many questions is the other end of a [link](link.md). One that moves into a process group of its own is out of reach.

### call.5 An answer has a largest size

The caller states it wherever the peer decides how much to send. Reading stops at the limit.

### call.6 What is followed has a longest silence

Some programs run for as long as someone follows them, such as one that prints a log, or for as long as the work takes, such as a build. Some answers over the network never end either. Their lines are read as they come. The caller states the longest silence and the longest line instead of a deadline and a size for all of it. A program that may be silent for ever is a choice that the caller has to write down.

- A program waits while nobody takes its lines, so that they do not pile up here. The silence counts only while someone waits for a line, and a wait that is given up and begun again counts as one.
- It ends when its reader stops.
- When it fails, the lines come first and the failure after them. What was cut off in the middle of a line is not a line.
- A letter that arrives in two pieces is still one letter. Text is made of whole lines, never of the pieces.

### call.7 A program gets the input it is given and no other

Its input ends after that, or at once when there is none, so that it never waits for a person who is not there. It may answer before it has read everything, and it may leave the input unread.

### call.8 A wait that a peer names holds for everyone who asks it

A service that says "slow down" means the caller and not one of its calls. Calls that share a pace all wait until then, those that begin later too. A call whose deadline comes before that ends at once with the words of the peer, and the peer is not asked. The longest wait that was named counts, up to a day, because a peer that names a year is broken.

The app says which calls share a pace, because two accounts at one service each have their own.

### call.9 What is loaded into a file is there completely or not at all

A download can be larger than the memory and take longer than any deadline that makes sense. So the caller states the longest silence and the largest size, and the digest it expects, or that it knows none.

What arrives goes into a new file beside the old one, reaches the disk, and takes its name only when all of it is there and the digest is right. Until then the old file stays as it was. A download that fails or is given up leaves nothing behind.

### call.10 A call goes to the peer it names

A service can answer with the address of another one, and most clients then send it the same request, with the secret in it. A caller that sends a secret says that such an answer is a refusal. That holds for another place on the same host too, because a browser does not say where the answer points. Otherwise the refusal names the other host, and nothing is sent there.

## Cases

`call` runs one operation against a scripted peer.

| Field | Meaning |
| --- | --- |
| `within` | The deadline. |
| `attempts` | How many attempts are safe. Left out, the call is not repeatable. |
| `limit` | The largest answer, in bytes, for a peer that streams. |
| `cancelAt` | When the caller goes away. |
| `peer` | What the peer does on each attempt. The last step repeats. `after` delays it. `answer`, `unavailable`, and `refuse` hold its words, `refuseLength` and `unavailableLength` make a reason that long, `retryAfter` names a wait, `hang` never answers, and `stream` sends `chunks` pieces of `size` bytes, one `every` so often. |
| `expect` | `answer` or `failure`, where `reason` is a part of the full reason and `peer` the name of the other side. `took` is the least and the most time. `stopped` says that the peer's work ended with the call. |

`program` runs `sh -c <script> <mark>` as a child process, in real time. The script hands the mark on as `$0`, so that a runner can find the processes that are left. `$1` is the path of a file that does not exist yet.

| Field | Meaning |
| --- | --- |
| `script` | What the program does. Left out, the program does not exist. |
| `input` | What it can read. `inputLength` makes one that long. |
| `accept` | The statuses besides zero that are answers. |
| `expect` | As above. `answer` is its standard output, which is read as text, `answerLength` the size of a long one, and `status` how it ended. `wrote` is what the file holds in the end, and `leavesNothing` says that no process with the mark is alive in the end. |

`lines` follows the same kind of program.

| Field | Meaning |
| --- | --- |
| `script`, `input`, `accept` | As above. |
| `quiet` | The longest silence. |
| `limit` | The longest line, in bytes and without its line break. |
| `errors` | The lines of the error output are wanted too. |
| `stopAfter` | The reader stops after this many lines. |
| `expect` | `lines` are all that arrived. The others are as above. |

`pace` makes several calls that share one pace, against one peer.

| Field | Meaning |
| --- | --- |
| `peer` | What it does each time it is asked, as above. |
| `calls` | When each call begins, `at`, with its `within` and `attempts`. One that is `alone` does not share the pace. |
| `expect` | `calls` has the `answer` or the `failure` of each and the time it `took`. `asked` is how often the peer was asked. |

`stream` follows the lines of something that arrives in pieces.

| Field | Meaning |
| --- | --- |
| `pieces` | What arrives: a `text`, or bytes as `hex`, each `after` a time since the one before. |
| `ends` | What comes after the last piece: it is `closed`, the connection is `cut`, or it stays `open`. |
| `quiet`, `limit`, `stopAfter` | As above. |
| `expect` | `lines`, `failure`, and `took` as above. `stopped` says that the sender was told that nobody reads any more. |

`download` loads something into a file.

| Field | Meaning |
| --- | --- |
| `stored` | What the file holds before, or `null` when there is none. |
| `pieces`, `ends`, `quiet`, `limit` | As above. |
| `digest` | The digest the caller expects is `right` or `wrong`. Left out, the caller knows none. |
| `leaveAt` | When the caller goes away. |
| `expect` | What the file holds afterwards, `stored`, and the `failure`. In every case nothing else is left in the folder. |

`redirect` asks one host, which names another one.

| Field | Meaning |
| --- | --- |
| `redirects` | What the caller said: `follow` or `refuse`. |
| `expect` | The `answer` or the `failure`, and whether the other host was `reached`. |
