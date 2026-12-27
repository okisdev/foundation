# View

A view is what a person sees of something that takes time or can fail: a list, a status, a page.

## Rules

### view.1 A view is in one of five states, and each one is shown

| State | What a person sees |
| --- | --- |
| `{ "state": "off", "code": "…" }` | It is turned off or not supported here, and how to turn it on. |
| `{ "state": "loading", "until": 5000 }` | It is on its way. |
| `{ "state": "ready", "value": … }` | The value. |
| `{ "state": "stale", "value": …, "failure": … }` | The last value, and why it is not newer. |
| `{ "state": "failed", "failure": … }` | What went wrong, and a way to try again. |

`off` is a state of its own, because something that will never arrive must not look as if it were on its way. Asking for the value does not leave it, only turning it on does. It is no failure, so it has a code and its values, as [failure.3](failure.md) describes them, and nothing else. `stale` and `failed` hold the whole [failure](failure.md), so that whoever shows it can tell a person who has to sign in from one who has to wait. Code that shows a view handles all five, and does not compile when it misses one.

### view.2 Loading ends

`until` is the moment, in milliseconds since 1970, after which loading counts as failed. Asking again while something is loading does not move it, because a person who presses the button twice would otherwise wait forever.

### view.3 A good value stays until there is a better one

A refresh that fails keeps the last value and says why it is old. A refresh that is on its way changes nothing on the screen. An answer that arrives after the thing was turned off is dropped.

One failure takes the value away: the one that says that this person may not see it, or not any more. The view is `failed` then, whatever it showed before.

### view.4 Whoever follows a value gets the newest one, and never a message that can be missed

A window, a page, or a phone that shows a value of another program asks for it with the number of the one it has seen. The answer is the newest value with its number: at once when it is another one, and otherwise when it changes or the wait is over. A program that sends a message on each change instead shows an old value to everyone who was not there: a window that is still loading, or a phone that was asleep.

```json
{ "number": 7, "value": { "state": "ready", "value": 3 } }
```

A number means nothing but "another one". Each start of a program begins at a random one, so that a client that has seen a number of an earlier start is not taken for up to date.

## Cases

`view` starts from one state and applies `events` in order.

| Event | Meaning |
| --- | --- |
| `{ "load": 5000 }` | Someone asks for the value and allows it until then. |
| `{ "on": 5000 }` | It is turned on, and the value is allowed until then. |
| `{ "value": … }` | The value arrives. |
| `{ "failure": … }` | It fails like this. |
| `{ "at": 6000 }` | Time passes to this moment. |
| `{ "off": … }` | It is turned off, with this `code` and its values. |

`expect` is the state afterwards, exactly as it is written here, and its `failure` as in every file.

`latest` follows a value that begins as `a`.

| Field | Meaning |
| --- | --- |
| `sets` | The values it changes to, and when. |
| `seen` | What the follower has seen: `nothing`, `a`, or a value of an `earlier start` of the program. |
| `at`, `within` | When it asks, and how long the answer may take. |
| `expect` | The `value`, whether it is `another` one than the follower has seen, and the time it `took`. |
