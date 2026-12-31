# CI

CI stands between a change and the people who get it. Two things measure it: what can get past it, and how long everyone waits for its answer.

## Rules

### ci.1 CI runs the commands that a person runs

A workflow says on which machine, in which order, and for how long. What is checked is a command of the repository that works on a laptop too, and the versions of the tools stand in the repository as well. A failure can then be repeated without a push. A command that fails in the middle fails.

### ci.2 Every part has a time limit, and the longest part is what everyone waits for

A check consists of parts that run side by side. The owner states the longest that one part may take, and a part that takes longer fails. Ten minutes is a good limit to begin with. A run of everything, and one where a part did not pass, ends with a table of every part, the slowest first, with the time of its command and its wait for a machine, because only what is measured gets shorter.

### ci.3 What is proven is not proven again

The same command on the same files, tools, and kind of machine has the same result. A part that passed leaves a proof for seven days, and a later run takes the proof instead of running the part. This way a merge does not repeat its pull request, and a release does not repeat both. A part can name the files it depends on, and a change elsewhere does not run it.

In doubt the part runs: when the proof is old, when nobody answers, or when it comes from a fork, whose owner can write anything into it. A part whose files match nothing fails, because it would count as proven forever.

### ci.4 Cheap parts go first, and nobody works on what is outdated

A part on a machine that is expensive or hard to get starts when everything else has passed. A new push to a pull request ends the run before it. A run on the main branch or of a release is never ended, because someone relies on that very commit.

### ci.5 What did not run did not pass

A merge requires one result. It is there on every path, and it is good only when every part passed or was proven. A part that was skipped, cancelled, or never got a machine makes it bad, although most services count a skipped part as passed. The result itself takes a machine only when there is something bad to say, because then everyone waits for one machine less.

### ci.6 A check holds nothing worth stealing

It runs code that nobody has read yet. So it may read the repository and nothing else: no secrets, no right to write, no credentials left on the disk. Actions are pinned to a commit, because a tag can be moved to other code. A machine of your own runs private repositories only, and is thrown away after each job.

### ci.7 A cache earns its place

A cache is worth it when restoring and saving it take less time than it saves. It names the files that decide what is in it. The main branch alone writes it, so that every pull request starts from the same one, and the main branch runs a part again when its cache is missing. A release uses none, so that nothing gets into it from outside its commit.

### ci.8 A release is built once, from a commit on the main branch

What was built is what is published, fetched, and used. Nothing builds it a second time. The version of the tag and the version inside the package are the same. The step that has the right to publish runs nothing from the repository.

### ci.9 Publishing can be repeated

Sooner or later it breaks halfway. The next try publishes what is missing and leaves alone what is there. Other bytes under the same version are refused, and that is found out before the first file goes out.

### ci.10 People get a version after it was used from where they get it

It is published under a name that nobody installs by default. An empty machine fetches it like everyone else, compares it with what was built, and uses it. Only then it becomes the default, unless a newer one already is. If it turns out bad later, the default goes back to the version before, which is still there. Nothing has to be built for that.

### ci.11 A check borrows an environment for as long as it needs it

Starting an environment for every command can cost more than the checks themselves. Reuse a compatible one on the same machine within the same trust boundary. Respect an explicit choice, including a separate environment for a check that needs isolation. Fail if that choice is missing or ambiguous. Never reset or stop a shared environment.

Only one command at a time may control a device. Wait within the caller's deadline, check readiness after getting exclusive use, and release it on success, failure or cancellation. A failed start must be visible and must not run the check. A later invocation checks the actual state again. Report starts, time spent waiting and running, and the work the command used. Separate jobs keep their own machines.

## What runs when

| Event | What runs |
| --- | --- |
| Pull request | Everything a merge needs, within the limit. |
| Push to the main branch | The same parts. Most are proven by then, and the caches are written. |
| Version tag | The same parts, then the release. |
| Every night | What is too slow for a pull request, and everything again without proofs, because dependencies, services, and machines change without a commit. Only when someone reads the result. |

## Making it faster

Start with the table of a run of everything. Go down this list and stop when the longest part is short enough.

1. **Do not run it.** Name the files a part depends on. Inside a command, let the build tool pick what changed since `HEAD^`.
2. **Make the longest command shorter.** When nearly all of a part is its command, neither a cache nor a bigger machine helps much. Find the slowest tests. They usually sleep, start the same thing again for each test, or wait for each other.
3. **Split the longest part,** by measured time and not by the number of files. Stop when the next part is as long, because everyone waits for that one then.
4. **Do more on one machine before taking another.** Each machine costs its preparation, sometimes a wait, and often a full minute on the bill. Commands of a few seconds belong together, and those that do not depend on each other run side by side.
5. **Prepare less.** Install only what the part needs. On machines of your own, put the tools into the image.
6. **Do not wait on a machine.** A store or a registry that takes its time gets a part of its own at the end, never one that others wait for.
7. **Take a bigger machine last,** and only after seeing the command use all cores of the present one.

A test that fails now and then costs a whole run each time. Repair or remove it the day it shows up. Repeating it automatically hides the race that it found. Only downloads are tried again.

## Cases

They run the shared commands and workflow scripts against local substitutes for external services and devices.

| Group | What it does | Fields |
| --- | --- | --- |
| `environment` | Runs a command against a `pool` of devices. Each entry is `ready`, `off`, `starting`, `reserved`, `other` or `unavailable`. `target` selects a name or an identifier, `repeat` repeats the command and `fault` interrupts a step. A `contender` asks for a device while the first command holds one. | Whether the commands `passed`, exit `codes`, devices `used` by position, `starts`, `waited`, `measured`, whether the hung process was `terminated`, and why a check `stops` |
| `command` | Runs `run` in each job that runs a command of the app. | `passes` |
| `tools` | Prepares a `machine` that comes `with mise` or `without`. | What the machine `brings`, and what the command then sees |
| `part` | Decides whether `part` runs for `files`. `proven` says that it passed before, by a `stranger` or too long ago when it says so. Then `changes` are made to the files and `changedPart` to the part. `on` is `main` or a pull request, `cached` says that the main branch has the cache, `fresh` asks for everything, `silent` means that GitHub does not answer, and `windows` that the tools end their lines as they do there. `list` is given instead of a list with the part, and `machines` are the labels behind the names. | Whether it `runs` and `prepares` its machine, or why it `stops` |
| `runs` | Starts a `first` and a `second` run, `of` the check or of the step that promotes a release. | Whether the second `ends` the first, or `waits` for it |
| `result` | Judges the results of the `first` parts, of finding out what is `left`, and of the parts that come `then`, of which `wanted` were asked for. `fresh` asks for everything. | Whether it `runs` on a machine, and whether it `passes` |
| `times` | Reads the `jobs` of a run. | The `rows` of the table |
| `workflow` | Lints a workflow of an app. | The `problem` |
| `release` | Releases `tag`, which stands to the main branch as `standing` says. Each of the `parts` built the files it lists. `npm`, `assets`, and `latest` are what is published already, where `same` stands for the bytes that were built. `lost` means that npm takes a package and the answer gets lost, `unreachable` that it does not answer, `slow` how often a new version is not there yet, and `corrupt` where people get other bytes. `away` means that GitHub does not answer, from the beginning or only `at the end`, `moved` that the tag moves meanwhile, and `draft` that the release was never published. `minutes` is the limit, `verify` the command that uses the release, `verifyParts` what the app gives as its list, `machines` the labels behind the names, and `changelog` can be missing. | Where it `stops` and what it `says`, the `tags` on npm, the `latest` release, its `notes`, and the `writes` in their order |
