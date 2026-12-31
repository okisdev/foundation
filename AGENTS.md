# foundation

A language neutral standard for the boundaries of an app, with one implementation per language. README.md is for the people who use it.

## Commands

- `make check`: the host checks, before a change is done. CI runs the same and adds the two simulator checks below.
- `make consistency`: after a change in `standard/`, a version, or a link.
- `make ci`: after a change in `.github/`, `standard/ci.*`, `scripts/simulator.py`, or the workflow that README.md shows. It takes the scripts out of the shared workflows and runs them, so nothing is published.
- `cd rust && cargo test --all-features <boundary>`: the cases and tests of one boundary in Rust.
- `cd typescript && pnpm vitest run test/<boundary>.test.ts`: the cases of one boundary in TypeScript.
- `xcrun swift test --filter <boundary>`: the cases of one boundary in Swift.
- `make links`: after a change in how a link sends its messages. Programs of every language that the machine builds talk to each other.
- `make swift`: after a change in `swift/`. It also builds for iOS and watchOS, whose parts the tests on a Mac do not compile.
- `make swift-phone`: after a change in what only iOS has. It runs the cases on the device selected by `scripts/simulator.py`.
- `make adoption`: after a change in a lint file, an export, or a public name.
- `cd typescript && pnpm build && pnpm test-window`: after a change in `src/electron` or the window example. It opens real windows that nobody sees.
- `make phone`: after a change in anything a phone uses. It uses the same simulator command. Set `PHONE` to an exact name or UDID when a check needs a particular device.

## Changing behavior

- Start in `standard/`: the rule, then a case that fails without it, then every implementation in the same change.
- Keep the standard free of languages, products, and past incidents. A rule says what must happen and why.
- A case is data. When a runner needs to know its name, the case lacks a field.
- A runner fails on a field or a group it does not know, because a case that is not checked looks like one that passes.
- What a platform cannot do is listed in its runner with the reason, never left out.

## Changing code

- One file per boundary, with the same name in `standard/`, `src/`, and the tests of every language. A name that the platform has already, as `View` in SwiftUI, gets another one there. What only one platform has goes into a folder named after it, and is a part of the package with its own export.
- A platform part holds the way to the platform and nothing else. A rule that would hold on another platform too belongs in the standard.
- When a call crosses to another process, the cases of `call.call` run through that crossing as well.
- Make the wrong use impossible to write before documenting it: a required argument, a type that exists only after the check, an operation that can run only once.
- Take the deadline, the size limit, and the longest silence as arguments without a default. Only the caller knows them.
- The JSON of `Failure`, `Status`, and `View` is the same in every language. A change to it is marked as breaking in CHANGELOG.md.
- A raw call is allowed in the one function that wraps it, with the reason beside it.
- A decision of a shared workflow belongs into a script with an `id`, where a case can reach it, and not into an `if`. The scripts run on the Bash 3.2 of macOS too.
- Never try a script of the release outside `make ci`, because the real `npm` and `gh` would publish.
- A failure that nobody gets the whole of is recorded there, and nowhere else. What it says is a constant, and a value that can name a person is private.
- In Swift, take the time, the timers, and new tasks from `Time.swift`, because the cases run on a virtual clock that sees no others.
- Add a dependency only when the standard library cannot do it. The TypeScript package has none, and `/login` takes `authical` from the app, because `authical` tells its errors apart by their class and two copies would not know each other's.

## Releasing

- Until a release, changes wait in CHANGELOG.md under `Unreleased`, and the version stays. A version is always 0.0.Y, also after a breaking change.
- One version covers the standard and every implementation. Raise it in `rust/Cargo.toml`, `typescript/package.json`, `README.md`, `CHANGELOG.md`, and the phone example together. Swift takes its version from the tag. `make consistency` compares them.
- A pushed tag `v<version>` runs the check and the release, with the TypeScript package as its file. Rust uses the tag itself, and an app names the commit of the tag for the shared workflows.
