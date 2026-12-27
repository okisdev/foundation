# Failure

A failure is what every other boundary gives when it cannot give an answer. Two readers need it for different things: a person who wants to know what to do now, and someone who repairs the program.

## Rules

### failure.1 A failure has the same shape everywhere

So it can cross from a service to a client, or from one language to another, and keep its meaning.

```json
{ "kind": "refused", "peer": "registry", "reason": "tag latest does not exist", "attempts": 1 }
```

| Kind | Meaning | Can pass by itself |
| --- | --- | --- |
| `timeout` | The deadline came first. | No, the deadline is spent |
| `unavailable` | The peer could not be reached, or said to come back later. | Yes |
| `refused` | The peer answered, and the answer is no. | No |
| `too_large` | The answer passed the size the caller allowed. | No |
| `broken` | The answer arrived and makes no sense. | No |
| `cancelled` | The caller stopped it. | No |

`peer` names the other side. `reason` holds the peer's own words, cut at 2,000 characters. `attempts` counts how often the call was tried. Without one of these four it is no failure.

The two sides can have different versions. What a newer one says beside these four, and an older one cannot read, is left out, and the rest counts.

### failure.2 What decides the next step is part of it

`about` says that a person was `denied`, or that the caller was too `busy` asking. Such a failure needs another answer than the rest of its kind: to sign in, or to wait. It is there only when it is one of the two, and it arrives in every other program, also over HTTP, where 401 and 403 say the one and 429 says the other. There, the status decides the kind.

An `id` is the name under which a [log](log.md) holds the whole failure, when a service told only a part of it. It is there only then, and it arrives in every other program too.

A wait that the peer named stays inside of the program that heard it.

### failure.3 Whoever shows a failure finds the words

`reason` is for the one who repairs the program. It is written in one language, quotes other programs, and changes from one version to the next, so nothing reads it to decide, and nobody has to understand it to go on.

What an app wants to tell a person about a failure has a `code`, which never changes its meaning, and the values that belong into the sentence, each a text or a number:

```json
{ "kind": "refused", "peer": "", "reason": "music is there already", "attempts": 0, "code": "folder_exists", "with": { "name": "music" } }
```

The app declares its codes and their values in one place. What it shows is the first of these that it knows:

1. The `code`, when every value of it is there and is what was declared.
2. `about`.
3. The `kind`.

The last one is always there, so a client that is older than its service still has something to say. Code that finds the words handles every code, both values of `about`, and all six kinds, and does not compile when it misses one.

No sentence for a person crosses from one program to another, because only the side that shows it knows the language. A program that writes to someone who is not there, by mail or by notification, is the side that shows it, so it has to know the [language](language.md) of that person.

The standard uses two codes itself, for what [work](work.md) can miss on every platform: `no_network` and `in_background`.

## Cases

`json` reads a failure and writes it again.

| Field | Meaning |
| --- | --- |
| `json` | What arrives. |
| `expect` | What is written, exactly, or `null` when it is no failure. |

`meaning` finds out what to tell a person. The app of these cases declares three codes: `folder_exists` with the text `name`, `too_many` with the number `count`, and `signed_out` without values.

| Field | Meaning |
| --- | --- |
| `failure` | What happened. |
| `expect` | The `code` and its values, what it is `about`, or the `kind`. |

`answer` reads the answer of a service over HTTP.

| Field | Meaning |
| --- | --- |
| `status`, `body` | What the service answers. |
| `expect` | The failure. |

In every file, an expected `failure` names its `kind`, a part of its `reason`, and what it is `about`, its `code` and its values when it has them.
