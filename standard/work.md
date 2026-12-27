# Work

Work is anything that goes on without someone waiting for it: a sync, a watcher, a server loop, a queue between two of them.

## Rules

### work.1 Work has an owner and ends with it

Nothing runs detached. The work has a name, under which a [log](log.md) says what became of it. The owner holds a handle, and letting go of the handle ends the work. Stopping asks first, waits as long as the owner allows, and then ends it by force. When it returns, the work has ended, so that nothing it held is used twice.

### work.2 Work that dies is started again, and says so when it cannot be

- The first wait is 100 ms and doubles up to 30 s, with the same randomness as [call.3](call.md).
- After 5 restarts in a row, unless the owner sets another number, the work is `failed` and stays that way with its last failure. A run that lasts one minute, up to its last sign of life, makes the next wait a short one again. Only a run of ten minutes counts as recovered and starts the count again, because work that dies every two minutes is broken, however well it starts.
- Work that only follows something that can be away for hours, such as a server, is allowed any number. It waits up to 30 s between two tries, and says all the while what stands in its way. The connection itself is a [link](link.md).
- A crash counts like a returned failure, and is `broken`. It never takes the owner down and never goes unseen.

### work.3 Running is not the same as working

The owner states how long the work may stay silent. Work gives a sign of life at least that often, and silence past it counts as a `timeout`, because a process that exists and does nothing looks healthy to everything else.

Time in which the whole program stood still is not silence. A laptop that sleeps and a phone that freezes an app stop the clockwork of the work and of its owner alike, so after such a pause the work gets its full time again. A pause that is shorter than a quarter of the silence can go unnoticed.

### work.4 A queue is bounded, and a full one delays only its sender

Whoever adds an item says how long it can wait for room. When nobody reads, the sender gets a failure and everything beside it keeps going.

### work.5 Work rests while something it needs is missing

The owner names what the work needs from outside, such as a network, or an app that a person is looking at, and the failure that a person hears while it is missing. While one of them is missing, the work does not run, and that is not a failure. A run that is under way is asked to end, and gets a second for it. When everything is there again, the work starts at once with a count of zero, also when it was `failed`, because what stood in its way may be gone. A gap that is over before anyone looked is still a gap, because the connections of the work ended with it.

Without this, a phone that is offline for ten minutes uses up every restart, and the work never comes back.

## Status

Work reports one of these, and nothing else.

| Status | Meaning |
| --- | --- |
| `{ "state": "running", "restarts": 0 }` | It is running. |
| `{ "state": "waiting", "restarts": 1, "failure": … }` | It failed and starts again soon. |
| `{ "state": "failed", "restarts": 5, "failure": … }` | It failed too often and nobody is trying any more. |
| `{ "state": "resting", "failure": … }` | Something it needs is missing. It starts again when that is back. |
| `{ "state": "done" }` | It finished what it had to do. |
| `{ "state": "stopped" }` | Its owner stopped it. |

## Cases

`worker` supervises a scripted piece of work and looks at it once.

| Field | Meaning |
| --- | --- |
| `quiet` | The longest silence allowed. |
| `restarts` | How many restarts in a row are allowed. |
| `runs` | What each run does. The last one repeats. A run gives a sign of life every 100 ms for as long as `after`, then does what it says. `every` lets the signs come further apart, counted in the time the program runs. `fail` returns a failure, `crash` panics or throws, `silent` stops giving signs and hangs, and `finish` ends well. Without any of them it goes on. `ignoresStop` keeps it going when it is asked to stop. |
| `missing` | From when to when something it needs is missing, and the `failure`. Without `to` it stays missing. |
| `frozen` | From when to when the whole program stands still. |
| `stopAt`, `stopWithin` | When the owner stops it, and how long that may take. |
| `releaseAt` | When the owner lets go of the handle without stopping it. |
| `at` | When to look. |
| `expect` | The `status`, how many `runs` were started, whether it `ended` by `itself` or was `forced`, and whether anything is still `alive`, when stopping returns and at the end. |

`queue` sends items one after another.

| Field | Meaning |
| --- | --- |
| `capacity`, `sends`, `within` | The room, how many items are sent, and how long each may wait. |
| `takeAt` | When the reader takes one item. Left out, it never reads. |
| `readerGone` | The reader has gone away. |
| `expect` | How many were `sent`, and the `failure` that ended it. |
