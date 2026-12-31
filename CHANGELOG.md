# Changelog

## Unreleased

- the Swift and Expo checks take turns on the same iOS simulator and leave it ready for the next run. both accept a device name or UDID in `PHONE`
- an eleventh boundary, log: a failure is recorded once and by itself, where nobody gets the whole of it any more: work that starts again or is given up, a delivery that never arrives, a stored value that is set aside, and what a service keeps from the one who asked. recording never waits and never fails the program, a file stays within its size, and a report for others holds nothing that can name a person
- a twelfth boundary, language: which of its languages an app speaks with a person, from what they chose, what their system prefers, or what a request accepts. chinese is told apart by its script, also when only the region names it
- a failure that a service cuts down has an `id`, and its log holds the whole failure under it
- the lint points from `console.error`, `eprintln!`, `NSLog` and their like to the log
- breaking: work has a name, as its first argument
- a failure can have a `code` with values, for what the app wants to tell a person: `codes!` in rust, `codes` in typescript, an enum that is a `FailureCode` in swift. `meaning` finds what to say, first by the code, then by what the failure is about, then by its kind, and code that misses one does not compile. so every program shows a failure in the language of the person in front of it
- `request` reads the code out of the answer of a service that uses this package, and a view that leaves a service can be cut down like an answer: `Failure::told` in rust, `told` in typescript
- a 429 says by itself that the caller asked too often
- a link that could not catch up keeps everything about the failure that ended it
- breaking: `about`, that a person was denied or the caller asked too often, is a part of the json of a failure. over a link it is no longer a field beside it, so update both ends together
- breaking: a view that is `stale` or `failed`, and work that is `waiting`, `failed` or `resting`, hold a whole failure in place of a `reason`. a view that is `off` has a code
- breaking: something that work needs is missing with a failure in place of a text
- breaking: a service answers with `{ "failure": … }` in place of `{ "reason": … }`
- breaking: swift: `about` takes the place of `isDenied` and `isBusy`
- the result of a check takes a machine only when a part did not pass, or with `fresh: true`. everyone waits for one machine less, and the table of the times is in those runs

## 0.0.4

- a seventh boundary, link: a connection that stays open, with a server, a helper program or another device. both sides agree on a version first, every question gets one answer, a silent link ends, and whoever opens one catches up before it hears any news. the messages are the same in every language, so one end can be rust and the other swift
- an eighth boundary, delivery: what has to arrive is saved before it is sent, each item is settled by itself, a repeat can be told by its id, and what cannot arrive stays where somebody sees it. it also says which periods are due for something that runs each day
- a ninth boundary, service: the size and the deadline of what arrives, tries that are counted before they are judged, signed messages, requests that are done once, and what the one who asked hears about a failure
- calls that share a `Pace` all respect a wait that the peer named
- the lines of an answer over the network can be followed like those of a program, and a letter that arrives in two pieces stays one letter
- a large file is loaded straight to the disk, with a longest silence, a largest size and a digest, and takes its place only when it is whole
- a request that holds a secret can refuse to be sent on to another address
- a database is brought forward one version at a time, and one of a newer version is refused and left alone
- a program can be followed line by line, for as long as somebody reads, with a longest silence in place of a deadline: `Program::lines` in rust, `follow` in typescript, `lines` in swift. it waits while nobody reads
- a program that has to stop is asked to end first and can tidy up. what still runs 2 seconds later, or when the calling process ends, is ended by force, and nobody waits for that
- a program can get input, and the caller can accept statuses besides zero. the output holds the status
- when a service refuses an access token that still had time left, a `Login` gives another one in its place, refreshed once for everyone: `instead_of` in rust, `insteadOf` in typescript, `current(insteadOf:)` in swift
- a refresh that brings back an access token that has already ended is repeated once, and such a token is never handed out
- a value that a person may not see any more goes away instead of staying as an old one. a request that is answered with 401 or 403 says so by itself
- swift: an item of the keychain cannot be brought to another device with a backup. one that was stored before changes with its next write. the login keychain of a mac has no such setting
- rust: `Program::run_blocking` for code that is not async
- rust: everything but programs and the callers of a local socket works on windows
- the swiftlint rule for work finds only loops over something that can fail, and no longer those that follow a value of the app or count time
- breaking: work counts as recovered after ten minutes and no longer after one, so work that dies every two minutes is given up in the end. the wait still becomes short again after one minute
- breaking: `replace` keeps the permissions of the file it replaces
- breaking: `Output` has a new field, `status`

## 0.0.3

- a swift package for macos, ios and watchos. it follows all six boundaries and runs the same cases as rust and typescript
- the module is called `Boundary`, and a view `Shown`, because apple has a `Foundation` and a `View`
- places for a stored value in files, user defaults and the keychain, and needs for the network and an app in the foreground
- swiftlint rules for apps, which point from a raw call to the type that decides how it fails
- rust: a `Login` finds the login that another process stored while nobody was signed in, and a person can sign in after that
- the check of this repository runs on macos 26, which has the swift that the package needs

## 0.0.2

- a sixth boundary, login: a refresh token is spent once, only the provider ends a login, signing out holds at once, and a refresh that could not be saved is not lost
- `Login` in rust, for any provider and any place that keeps the login, and `openLogin` in typescript, which builds on authical
- a rule for tokens that arrive over the network, and `accept` in typescript, which tells a bad token from keys that cannot be read
- `Failure.from` reads the http status that errors of other packages hold, so an outage is `unavailable` and no longer `broken`
- a rust `Store` can hold an `Option`

## 0.0.1

- the standard for five boundaries: call, work, state, identity, and view, with cases that every implementation runs
- the rust crate and the typescript package that follow it
- parts for web pages, node, electron and react native, and examples of a daemon, a service, an electron app and a phone app
- lint rules for apps, which point from a raw call to the type that decides how it fails
- the standard for ci, and two shared workflows that follow it: one checks an app and one releases it
