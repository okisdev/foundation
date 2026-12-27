# Service

A service is asked by others: by an app, a page, another service, a webhook. It decides who may ask, how much and how often, and what they hear.

## Rules

### service.1 What arrives has a largest size and a deadline

The service states both. It stops reading at the limit instead of measuring what it has read, and it does not wait for a sender that sends one byte a minute. A size that the sender announces is enough for a refusal and never enough for trust.

### service.2 A try is counted before it is judged

Whoever guesses a password can send a hundred guesses at once. A service that looks at the count, checks the guess, and counts afterwards lets all of them pass. So each try is counted first, in one step that no other can come between, and it is refused when it is one too many. The refusal says when the next try makes sense.

When the count cannot be read, the service says beforehand which one it is: a login refuses, because otherwise an outage opens it for guessing, and something harmless admits.

### service.3 A signed message counts once, soon, and as it arrived

- The signature is checked over the bytes that arrived, and not over what a parser made of them.
- It holds the time at which it was signed. A message that is more than 5 minutes away from now, in either direction, is refused.
- The comparison takes the same time wherever the first difference is.

A message that passes can still be a repeat.

### service.4 What arrives twice is done once

A sender that heard nothing sends again, and is right to do so. So it names each request, and the service does it once. A repeat gets the answer of the first one, without the work.

- While the first one is under way, a repeat is `unavailable`.
- When the first one failed, nothing was done, and the next one does it.
- When the program died in the middle, or the work was cut off because the one who asked went away, nobody knows what was done. The next one does it after the time that the service states for the work, unless that work came to an end after all.
- A repeat with the same name and another content is `refused`, because one of the two would be lost.

### service.5 A failure says whose it is, and nothing more

Whoever asks learns from the status whether to change the request or to come again, and from the [failure](failure.md) in the answer what to tell a person. What went wrong inside is for the log.

| Failure | Status | The one who asked hears |
| --- | --- | --- |
| The request is `refused` | 400, or 403 when it was not allowed | the failure |
| The request came too slowly, `timeout` | 408 | the failure |
| The request is `too_large` | 413 | the failure |
| `unavailable` | 503, or 429 when the caller asked too often | the failure for 429, otherwise the kind and the code, and the wait when there is one |
| `cancelled` | 499 | the kind, and the code when it is no failure of a peer |
| `broken` | 500 | the kind and the code |
| Any error that nobody made a failure for others to read, such as one of the system | 503 for `unavailable`, and 500 for the rest | the kind, `unavailable` or `broken` |
| Any other failure of a peer that the service itself called | 504 for a `timeout`, 503 for `unavailable`, and 502 for the rest | the kind, and `broken` for the rest |

Where the reason is not told it is empty, and the failure has an `id`, under which the [log](log.md) of the service holds the whole of it. Only one that is `cancelled` has none. A code is told because the service chose it for a person to hear. A failure that names a peer is the failure of that peer, and so is its code. The refusal that a service got from its own database is not the fault of the one who asked.

A failure can also leave the service inside of a [view](view.md). It is cut down in the same way before the view takes it.

## Cases

`body` reads what arrives.

| Field | Meaning |
| --- | --- |
| `limit`, `within` | The largest size and the deadline. |
| `announced` | The size that the sender announces. |
| `chunks`, `size`, `every` | What it sends: this many pieces of this size, one each time after `every`. |
| `expect` | The `size` that was read or the `failure`, the time it `took`, and how many pieces were `read` at most. |

`tries` counts tries under a name.

| Field | Meaning |
| --- | --- |
| `most`, `per` | How many tries are allowed in how much time. |
| `away` | The count cannot be read, and this is what the service said it does then: `admit` or `refuse`. |
| `tries` | When each try comes, `at`, how many come at the same moment, `count`, and its `name`. |
| `expect` | For each entry, how many were `admitted`, and the wait that the refusal names, `retryAfter`, as the least and the most. |

`signature` checks a signed message.

| Field | Meaning |
| --- | --- |
| `signedAt` | When it was signed, counted from now. |
| `changed` | What is not as it was signed: the `body`, the `key`, or the `time`. |
| `signature` | The signature that arrives in place of the right one. |
| `expect` | `admitted` or `refused`. |

`once` does what was asked for under a name.

| Field | Meaning |
| --- | --- |
| `within` | The time that the service states for the work. |
| `asks` | What arrives, `at` which time: the `name`, the `content`, and what the work does when it runs: it ends `after` a time, with an `answer`, a `failure`, or it `dies` with its program. The one who asks can go away, `leaves` after a time, and hears nothing then. |
| `expect` | For each entry the `answer` or the `failure`. `done` is how often the work was begun. |

`status` tells the one who asked.

| Field | Meaning |
| --- | --- |
| `failure` | What happened, with whether it is a `raw` error that the program got from the system, the `peer` it names, and its `retryAfter`. |
| `expect` | The `status`, the `failure` that is told, whose empty `reason` means that none is, and which has an `id` then unless it is `cancelled`, and the `retryAfter` in seconds. |
