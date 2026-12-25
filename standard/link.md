# Link

A link is a connection that stays open while both sides ask, answer, and tell each other things: with a server, a program in the background, a helper that runs beside an app, or another device.

## Rules

### link.1 Both sides say first which versions they speak

The two ends of a link are updated at different times. So the first message of each side names every version it speaks, and both take the highest one they share. Without one, the link ends as `refused`, and the reason names the versions of both, because then a person can see which side is old. Nothing else is sent or answered before that. A side that does not say it in time, or says something else first, ends the link too.

### link.2 Every question gets one answer

- The one who asks states a deadline. When it comes first, the question is withdrawn, and the work on it stops.
- When the link ends, every open question fails at once.
- What cannot be answered is answered with a [failure](README.md#failures), also when the question makes no sense or the program that should answer it crashed over it. A question that is dropped without a word leaves the other side waiting.
- One side works on 100 questions of the other at most. The next one is answered as `unavailable`. When 100 of those answers wait because the other side takes none, the link ends.
- What nobody waits for any more is not sent, as far as it has not been sent already.

### link.3 A silent link has ended

A connection can be dead without either side being told. So each side states the longest silence it accepts, and the other sends something at least three times as often, a sign of life when there is nothing to say. Silence past that ends the link. It is counted between whole messages, because not every connection shows the pieces of one, so the longest message has to fit through the connection within it. A side that ends the link says why, when the connection still carries it. Then it waits up to a second for the other side to close the connection, because a program there may have to tidy up before it is stopped. A program at the other end that dies cannot, so its last words are the reason, and it is `unavailable`, because one that is started again can work.

### link.4 Whoever opens a link catches up first

What was told while the link was down is lost. So each time a link opens, the program first asks for what is true now, and only then hears what is told. News that arrives while it catches up waits for that. When catching up fails, the link ends, because everything told after that would build on a gap. A side that needs nothing from the other says so.

News is taken in order, one after another. When 100 wait, the link ends, and the next one catches up. Nothing is dropped in silence.

### link.5 A message has a largest size

Each side states the longest message it takes. A longer one ends the link, and over a stream of bytes it does so before all of it was read. One that is nested more than 100 levels deep can end it too, because taking it apart uses up the stack of some programs.

## A link ends, and work opens it again

A link does not come back by itself. It runs inside of [work](work.md) that may be restarted any number of times. The work waits between two tries, says what stands in the way, and rests without a network. The link gives a sign of life to that work for each message that arrives.

## Messages

A message is one JSON object. Over a stream of bytes, such as a socket or the input and output of a program, it is one line. Over a WebSocket, it is one text message.

| Message | Meaning |
| --- | --- |
| `{ "hello": { "versions": [1, 2], "quiet": 30000 } }` | The first message of each side: the versions it speaks, and the longest silence it accepts, in whole milliseconds. |
| `{ "id": 1, "ask": … }` | A question. Each side counts its own from 1. |
| `{ "id": 1, "answer": … }` | The answer to the question of the other side with this number. |
| `{ "id": 1, "failure": { "kind": "refused", … } }` | The question failed. With `"denied": true` beside it, it says that a person may not see or do this. |
| `{ "id": 1, "cancel": true }` | Nobody waits for the answer any more. |
| `{ "news": … }` | Something the other side did not ask for. |
| `{ "alive": true }` | A sign of life. |
| `{ "bye": "…" }` | The link ends for this reason. For the side that hears it, the other one is `unavailable`. |

An answer to a question that was withdrawn is dropped. Anything that is none of these messages ends the link as `broken`.

## Cases

`link` opens one link to a scripted peer. The messages are written down as they cross the link, so that every implementation understands every other one.

| Field | Meaning |
| --- | --- |
| `versions`, `quiet`, `limit` | What this side speaks, the longest silence it accepts, and the longest message in bytes. |
| `within` | How long opening may take, up to the first message of the peer. |
| `peer` | What the peer does, `at` which time: it sends this as `message`, this very `text`, it is `closed`, or it is `cut`. |
| `catchUp` | The question that is asked when the link has opened. Left out, there is nothing to catch up with. |
| `answers` | What this side does with a question: `with` a value or a `failure`, which can be `denied`, or `crash` with these words, `after` a time. |
| `do` | What happens here, `at` which time: `ask` a question `within` a time, `tell` news, or `close`. |
| `at` | When to look. |
| `expect` | `version` is the one that was agreed on. `answers` has the `answer` or `failure` of each question in `do` and the time it `took`. `news` is what was heard, in order. `sent` are all messages of this side in order, except for the signs of life. `signs` is the least and the most number of those. `stopped` says that the work on a question was told to stop. `ended` is how the link ended: the time `at` which it did, the least and the most, and the `failure`, which is missing when this side closed it. Without `ended` the link is still open. |
