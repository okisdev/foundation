# State

State is anything that must still be true after the process ends: settings, a session, a list of what should be running.

## Rules

### state.1 A save happens completely or not at all

A crash, a full disk, or a lost battery leaves the old content or the new content, never a part of either. A save that fails says so and changes nothing, in the file and in memory. A value that could not be read back, or that the format would change without a word, is refused before it is written. Saving what is already there writes nothing. Of two changes that one program makes at the same moment, the second starts from what the first one saved. A path that is a link stays one, and the file behind it is replaced. A crash can leave a file that ends in `.new`, which nothing reads.

### state.2 Stored data knows its version and its owner

Data is stored as `{ "version": 2, "data": … }`, and a type cannot be stored without stating its version.

- Older data is brought forward one version at a time. A missing step is a failure, not a guess.
- Newer data is refused and left alone, because the person went back to an older build and will return to the newer one.
- Valid JSON without a version is version 0, so that an app can adopt this rule without losing what it stored before.
- Data that cannot be read is moved aside under another name and reported, and the program starts from its initial value. It is never overwritten, because it may be the only copy.
- One program owns a stored value. A save that finds something else than what it last read or wrote is refused, because another program, often another version of the same one, put it there. The program opens the value again and decides. When it finds nothing, it saves, because there is nothing to lose.

### state.3 What is wanted is saved first, and one pass makes it true

Save what should be the case before doing anything about it. Then compare it with what is the case, and do the difference: removals first, then additions and changes.

- One item that fails does not stop the others.
- What failed is still wanted, so the next pass tries it again. That holds after a restart too, because the pass starts from what was saved and from what it finds, never from what it remembers doing.
- When what is the case cannot be read, the pass does nothing.
- When what is wanted was never saved, or could not be read, the pass does nothing until it is saved. An empty wish would remove everything.

Run the pass when the program starts, after each change, and again while anything is pending.

## Cases

`file` opens a stored value. Every case uses the same type: version 2 is `{ "name": string }`, version 1 was `{ "title": string }`, there is no step from version 0, and the initial value is `{ "name": "new" }`.

| Field | Meaning |
| --- | --- |
| `stored` | The exact content of the file, or `null` when there is none. |
| `set` | A value saved after opening. |
| `meanwhile` | What another program stores between opening and saving, or `null` when somebody removes the file. |
| `linked` | The path is a symbolic link to the file. |
| `blocked` | The folder cannot be written to while the value is saved. |
| `expect` | `value` in memory afterwards, or the `failure` to open. `after` is the content of the file, compared as JSON. `written` says whether the file was replaced. `setAside` says that the old content is kept under another name. `saveFails` says that the save reported a failure. `private` says that only its owner can read the file. `linked` says that the path is still a link. |

`crash` kills a program again and again while it saves.

| Field | Meaning |
| --- | --- |
| `letters` | The program saves `{ "name": … }` without a pause, where the name is this many times `a`, then this many times `b`, and so on. |
| `kills` | How often it is started and killed at a random moment. After each one the file opens, holds one whole name, and nothing was set aside. |

`reconcile` runs passes over a small world of named items. Before each pass, what is wanted is read from storage again, as it is after a restart.

| Field | Meaning |
| --- | --- |
| `wanted`, `actual` | What should be the case, and what is. |
| `wantedStored` | The exact content of the storage instead of `wanted`, or `null` when nothing was ever saved. |
| `fails` | How many times each step fails before it works: `list`, `remove <name>`, or `apply <name>`. |
| `passes` | How many passes run. |
| `expect` | `actual` and the `pending` names after the last pass, the `steps` that were taken in order, or the `failure` of the pass. |
