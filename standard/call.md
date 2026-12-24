# Call

A call is anything that waits for an answer from outside the process: a request, a socket, a database, another program.

## Rules

### call.1 Every call ends by its deadline

The caller states how long the whole call may take, from the first attempt to the last byte of the answer. There is no default, because only the caller knows how long a person or a program can wait. A limit on each read is not a deadline: a peer that sends one byte a second passes every one of them.

### call.2 A failure says who failed and why

It carries the peer's name and the peer's own words. Of a program, that is the end of its error output, where it says why it gave up, or the end of its output when it said nothing there, as compilers do. A status code alone sends someone to a log on another machine.

### call.3 Only a failure that can pass is tried again, and only when that is safe

A call is tried once unless the caller says how many attempts are safe. Only `unavailable` is tried again.

- The wait starts at 100 ms and doubles up to 5 s. Each wait is a random length between half of that and all of it, so that many callers do not return at the same moment.
- When the peer names a wait, that is the least the caller waits.
- All attempts share the one deadline. When the next wait would pass it, the call ends at once with the last failure. When the deadline comes during an attempt, the failure is a `timeout` that also repeats the last reason.

### call.4 Stopping a call stops the work

A deadline or a caller that goes away ends the work itself, not only the wait for it. For a program, that includes the programs it started, also when it exits well and leaves them behind. A program that should live on is [work](work.md), not a call. One that moves into a process group of its own is out of reach.

### call.5 An answer has a largest size

The caller states it wherever the peer decides how much to send. Reading stops at the limit.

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

`program` runs `sh -c <script> <mark>` as a child process, in real time. The script hands the mark on as `$0`, so that a runner can find the processes that are left.

| Field | Meaning |
| --- | --- |
| `script` | What the program does. Left out, the program does not exist. |
| `expect` | As above. `answer` is its standard output, which is read as text. `leavesNothing` says that no process with the mark is alive afterwards. |
