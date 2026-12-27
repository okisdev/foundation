# Delivery

A delivery is something that has to arrive even when nobody is there to see that it does: a message, a webhook, a job for another program, an event for the statistics.

## Rules

### delivery.1 What has to arrive is saved before it is sent

It is saved together with what caused it, in the same change where the storage can do that. A program that dies right after the change then still knows what it owes. The room for what waits is stated, and an item that finds none is a failure for the one who brings it.

### delivery.2 It is done when it has arrived, and not before

- Each item is settled by itself, right after its try. A program that dies in the middle of ten repeats one at most, and not all of them.
- A try is written down before it is made, and with it the time after which somebody else may make the next one. So two programs do not send the same item at the same time, and an item that ends its program each time does not do that for ever.
- An item that arrived is removed. One that did not is kept, with the reason.

### delivery.3 The other side can tell a repeat

A program can die after an item arrived and before that was written down. No sender can prevent that. So each item has one id for all of its tries, and it is sent along. The receiver does the thing [once](service.md).

An item with the id of one that waits is the same item, and is not added again. The id of one that was given up is refused, because nobody would try it and the one who brings it would not know.

### delivery.4 What cannot arrive is given up where somebody sees it

- A refusal ends the tries at once, and so does an answer that is too large. Anything else is tried again. A try that was cut off because the program ends says nothing about the item, which waits as before.
- The first wait is 1 s and doubles up to 1 h, at a random length between half of that and all of it. A wait that the peer names is the least, but nothing waits longer than a day.
- The owner states how long an item may be tried in all. After that it is given up. When that time ended while no program ran, the item gets one last try, unless its program ended in the middle of the one before.
- An item is given up once. Of two that try it at the same moment, only one saves that, because a change counts only for an item that nobody has changed or given up meanwhile.
- An item that was given up stays, with its last failure, until somebody tries it again or removes it. Success is never reported for it.

The time is the time of day, because it has to outlive the program. A clock that was set back would let an item wait for years, so one that would wait longer than a day from now is due.

### delivery.5 What the clock starts is counted from what was done

A program that runs something each day can be off at that moment, or fail. So it does not ask what time it is but which periods have ended since the last one that was done. Each of them is done and written down by itself, the oldest first. A last one that lies in the future came from a clock that was wrong, and does not count. After a long absence, the owner states how many of them are still worth doing, and gets the newest ones.

## Cases

`outbox` holds items and sends them in passes. The time of day starts at 0.

| Field | Meaning |
| --- | --- |
| `stored` | What waits at the start: the `id`, when it was added, `since`, when it is due, `at`, its `tries`, and its `failure` when it was given up. Each field but the `id` is 0 or nothing when left out. |
| `room` | How many items fit. |
| `within`, `lasts` | How long one try may take, and how long an item is tried in all. |
| `peer` | What happens to each item, by its id, one step for each try. The last one repeats. `after` delays it, `arrives`, `unavailable` and `refused` are how it ends, `retryAfter` is a wait that the peer names, `hang` never ends, and `dies` ends the program in the middle of the try. |
| `do` | What happens, `at` which time: `add` an item with this id, make a `pass`, two passes at `once`, as two programs do, `again` for an item that was given up, or `remove` it. |
| `expect` | `sent` are the ids in the order in which they were tried. `waiting` are the items that still wait, each with its `tries` and the least and the most time at which it is `due`. `lost` are those that were given up, each with the `kind` of its failure. `next` is the least and the most time until the last pass wants another one, or `null` when nothing waits. `failure` is what the last `add` failed with. |

`periods` names what is due.

| Field | Meaning |
| --- | --- |
| `done` | The start of the last period that was done, or `null` when there was none. |
| `now` | The time of day. |
| `every`, `offset` | How long a period is, and when the first one starts, in milliseconds since 1970. |
| `most` | How many are worth doing. |
| `expect` | The starts of the periods that are due, the oldest first. |
