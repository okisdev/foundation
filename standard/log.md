# Log

A log answers the question of someone who was not there: it failed yesterday, on the machine of somebody else. What happened?

## Rules

### log.1 A failure is recorded once, where it ends

Whoever gets a failure decides what comes of it, so a call that fails records nothing: it hands the failure on. It is recorded by the boundary where nobody gets the whole of it any more. That happens by itself, because a line that somebody has to remember is missing on the day it is needed.

| Where it ends | Level | It says |
| --- | --- | --- |
| [Work](work.md) that failed and starts again | `warning` | `it failed and starts again` |
| Work that is given up | `error` | `it failed too often and was given up` |
| A [delivery](delivery.md) that is given up | `error` | `it was never delivered` |
| A [service](service.md) that tells less than it knows | `warning` for `timeout` and `unavailable`, `error` for the rest | `somebody was told less than this` |
| A stored value that cannot be read and is set aside | `error` | `what was stored cannot be read and was set aside` |

A failure that is `cancelled` is what somebody asked for, and is recorded nowhere. Work that rests has not failed. An app records what else it wants to know in the same way.

### log.2 What can name a person stays apart

A record is one JSON object:

```json
{ "at": 1767225600000, "level": "warning", "from": "sync", "says": "it failed and starts again", "with": { "restarts": 2 }, "private": { "folder": "/Users/ada" }, "failure": { "kind": "refused", … } }
```

| Field | Meaning |
| --- | --- |
| `at` | When, in milliseconds since 1970. |
| `level` | `info` for what changed, `warning` for what can pass by itself, `error` for what somebody has to repair. |
| `from` | The part of the program, by the name that stands in its code: that of the work, and otherwise `delivery`, `service`, `state`, or `log`. |
| `says` | What happened, in words that stand in the code and never change. Whatever differs from one time to the next is a value. |
| `with` | Values that say nothing about a person: counts, times, versions. Left out when there are none. |
| `private` | Every other value: paths, names, addresses. Left out when there are none. |
| `failure` | The whole [failure](failure.md), when there is one. |

The log on the machine holds all of it. What is handed to others, such as a report that a person sends, holds no `private`, and of a failure only its `kind`, `attempts`, `about`, `code`, and `id`. The rest are the words of others, and they quote paths and names. Where a platform knows the place in the code at which something unexpected happened, that is the private value `stack`. Whoever adds a value that is not marked as harmless adds a private one.

A secret, such as a password or a token, is no value of a record at all.

### log.3 A person can name the record

A service that tells less than it knows gives the failure an `id`, eight letters and digits that are easy to read aloud, and records the whole failure under it. The one who asked gets the `id` with the failure and can show it. A failure that has an `id` already keeps it, so the logs of all programs on the way hold the same one.

### log.4 A log never harms the program

- Recording does not wait, not even for a disk that hangs. What waits to be written has a limit of 1,000 records.
- A record that finds no room, or that cannot be written, is dropped. The next one that is written comes after a record of level `warning` from `log` that says `records were lost`, with their `count`.
- A log in a file can be read by its owner only, also when the file was there before. It has a largest size, which the app states. The newest records stay. A line that a crash cut off is left out when the log is read, and takes no other line with it.

Until an app says where its records go, they go where the platform shows the errors of a program. A program that another one starts and calls says where, because the end of its error output is the reason that its caller hears.

## Cases

`written` writes one record.

| Field | Meaning |
| --- | --- |
| `record` | What is recorded, at the time 0. |
| `expect` | The JSON of the log, `whole`, and what others get, `shared`. |

`ends` looks at what is recorded by itself.

| Field | Meaning |
| --- | --- |
| `work` | Work from `sync` with this many `restarts`, whose every run fails with `failure` at once, until it is given up. |
| `delivery` | An item for the peer `mail` whose every try fails with `failure`, until it is delivered or given up. It may take as long as `lasts`. |
| `told` | A service tells somebody about this failure. |
| `aside` | A stored value that holds this text is opened. |
| `expect` | The records in order: `level`, `from`, `says`, a `failure` as in every file, and the values `with` it. With `named`, the failure in the record and the one that was told have the same `id`. |

`file` keeps records in a file.

| Field | Meaning |
| --- | --- |
| `size` | The largest size of the log in bytes. |
| `before` | What is in the file at first. |
| `records` | How many are written, each with its number as `n`. |
| `expect` | `last` is the number of the newest one that is read. `least` is how many are read at least. All of them follow one another without a gap, and the files hold no more than `size`. |

`full` records faster than anyone writes.

| Field | Meaning |
| --- | --- |
| `records` | How many are recorded while the place hangs. |
| `expect` | How many are `written` once it goes on, and the `count` that is `lost`. |
