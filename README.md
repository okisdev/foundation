# Foundation

The parts of an app that decide what happens when something goes wrong, and the way of a change to the people who use it, written once and shared by every app that needs them.

A call without a deadline hangs. A task that dies in the background stays dead. A file written halfway is lost. None of these is hard to prevent. They happen because every place in the code has to remember on its own. Here each of them has one type, and that type cannot be used without deciding how it fails.

| Boundary | What it decides | Rust | TypeScript | Swift |
| --- | --- | --- | --- | --- |
| [Failure](standard/failure.md) | What went wrong, what a person hears about it, and what the one who repairs it | `Failure`, `codes!`, `Meaning` | `Failure`, `codes`, `meaning` | `Failure`, `FailureCode`, `Meaning` |
| [Call](standard/call.md) | How long to wait, what to try again, how much to read | `Call`, `Program`, `call::lines`, `call::download` | `call`, `request`, `requestLines`, `download`, `program`, `follow` | `call`, `request`, `requestLines`, `download`, `Program` |
| [Work](standard/work.md) | Who notices that it died or hangs, what then, and what it cannot run without | `Work`, `work::queue` | `work`, `need`, `Queue` | `work`, `Need`, `Queue` |
| [State](standard/state.md) | What is true after a crash or an update | `Store`, `replace`, `bring_forward` | `openStore`, `replace`, `bringForward` | `Store`, `replace`, `bringForward` |
| [Identity](standard/identity.md) | Who this is, and what it may reach | `Identity`, `identity::accept` | `compare`, and `accept` for a token | `Identity`, `Caller`, `accept` |
| [Login](standard/login.md) | Whether someone is still signed in, and who may end that | `Login` | `openLogin` | `Login` |
| [Link](standard/link.md) | Whether both ends understand each other, when a silent connection has ended, and what was missed | `Link` | `openLink` | `Link` |
| [Delivery](standard/delivery.md) | What still has to arrive, and what never did | `delivery::deliver`, `Outbox` | `deliver`, `openOutbox`, `periods` | `deliver`, `Outbox`, `periods` |
| [Service](standard/service.md) | Who may ask, how much and how often, and what they hear | `service` | `/service` | |
| [Language](standard/language.md) | Which of its languages the app speaks with this person | `language::pick` | `pickLanguage` | `pickLanguage` |
| [Log](standard/log.md) | What happened when nobody was there, and what of it may leave the machine | `log`, `log::File` | `log`, and `fileLog` in `/node` | `Log`, `FileLog` |
| [View](standard/view.md) | What a person sees meanwhile, and how a window or a client stays up to date | `View`, `Latest` | `View`, `view`, `Latest` | `Shown`, `Latest` |

[CI](standard/ci.md) decides what is proven before a change is merged and before a version reaches people, and how long that takes. It is the same for every language: [two shared workflows](#check-and-release-it).

## Not a template

A template is copied once. From then on every copy has its own mistakes, and a fix in one of them stays there.

- **The standard** in [standard/](standard/README.md) says what must happen, without naming a language. Its cases are data.
- **The implementations** in [rust/](rust), [typescript/](typescript), and [swift/](swift) are dependencies with a version. All run the same cases, so they behave the same, and a view or a failure sent from one reads the same in the others. What a platform cannot do is listed in its tests with the reason.
- **The examples** are the starting point for a new app. They are small, complete, and run by the check, the phone example before each release, so they cannot rot.

## Use it in an app

### Rust

```toml
[dependencies]
foundation = { git = "https://github.com/okisdev/foundation", tag = "v0.0.4" }
```

Copy [rust/clippy.toml](rust/clippy.toml) into the workspace and run Clippy with `-D warnings`. A raw connection, process, or file write then fails the build and names the type to use. Without an async runtime, add `default-features = false`, which leaves state, identity, and views. A `Login` needs two things from the app: how to talk to the provider, and the place that keeps the login, which can be a `Store`. Call its `close` before the program ends. The feature `download` adds loading a file with its digest. macOS and Linux are supported, and Windows without `Program`, Unix sockets, and the callers behind them.

### TypeScript

```sh
pnpm add https://github.com/okisdev/foundation/releases/download/v0.0.4/okisdev-foundation-0.0.4.tgz
pnpm add -D oxlint oxlint-tsgolint
```

```json
{ "extends": ["./node_modules/@okisdev/foundation/oxlint.json"] }
```

That goes into `.oxlintrc.json`, and `oxlint --type-aware` runs in the check.

`@okisdev/foundation` runs wherever JavaScript does, and has no dependencies. What belongs to one platform, or needs another package, is a part of its own:

| App | Part | What it adds |
| --- | --- | --- |
| Any app that a person signs in to | `/login` | `openLogin` keeps the login that [authical](https://github.com/assistant-ui/authical) got from a Better Auth provider, in any of the places below. Add it with `pnpm add authical` |
| Service or command line, Node 24 or later | `/node` | `fileSlot`, `replace`, and `download` for files, `program` and `follow` for child processes, `talk` and `stdioWire` for a link with one |
| Service of any kind, a Worker included | `/service` | `receive` for a body with a limit, `Tries`, `verify` for signed messages, `once` for repeats, and `responseOf` for what the one who asked hears |
| Web page | `/web` | `network` and `visible`, which work in a page can need. `localStorage` is a place for `textSlot` |
| Electron | `/electron/main` | `serve` answers the calls of pages and says which page may call, `pageOf` brings back a page that crashed or hangs, `awake` and `network` |
| | `/electron/preload`, `/electron/window` | `bridge` and `connect`, the way of a page to its app with a deadline, a way to cancel, and failures that keep their kind |
| React Native with Expo | `/react-native` | `foreground` and `network`. `expo-sqlite/kv-store` or `AsyncStorage` is a place for `textSlot` |

In an Electron app, bundle the preload script into one file of its own. The sandbox lets it load no other, not even one that it shares with the app, and only starting the app shows that.

A service that receives a token checks it with `accept` and a verifier, such as `createTokenVerifier` from `authical/verify`.

### Swift

```swift
.package(url: "https://github.com/okisdev/foundation", exact: "0.0.4")
```

The product and the module are called `Boundary`, because `Foundation` belongs to Apple. It supports macOS 15, iOS 18, and watchOS 11, and needs Swift 6.3. For the same reason a view is called `Shown`: SwiftUI has a `View`.

- A `Store` keeps its value in a `FileSlot`, a `DefaultsSlot`, or a `KeychainSlot`, and a view of SwiftUI that reads it is drawn again when it changes.
- A `Login` needs a `LoginProvider` of the app and one of those slots. Call its `close` before the process ends.
- A `Link` goes over a `WebSocketWire`, a `LineWire` for a socket or the input and output of the program itself, or `Program.talk`.
- `Program` is for macOS. `Need.network()` is everywhere but on a watch, which tells apps nothing about its network, and `Need.foreground()` where the system freezes an app in the background.

Name the rules of [swift/swiftlint.yml](swift/swiftlint.yml) in the `.swiftlint.yml` of the app and run [SwiftLint](https://github.com/realm/SwiftLint) with `--strict`. A raw request, process, file write, or keychain item then fails the check and names the type to use.

```yml
parent_config: .build/checkouts/foundation/swift/swiftlint.yml
```

That is the copy that comes with the package, so it always has the version of the package and needs no network. Run `swift package resolve` before the check. A project of Xcode keeps its packages elsewhere and names the address instead. SwiftLint then adds the folder of its cache to `.gitignore`.

```yml
parent_config: https://raw.githubusercontent.com/okisdev/foundation/v0.0.4/swift/swiftlint.yml
```

### What a person reads

A failure has a `reason` for the one who repairs the program, and a [code](standard/failure.md) for the person in front of it. Declare the codes of the app in one place that its service and its clients share, and let one function in each client find the words with `meaning`, in the string catalog or the message files that the app has already. It does not compile when it misses a code or a kind.

Which language that is, `pickLanguage` finds out from what the person chose and what their system prefers. Store only what they chose. In an Apple app the system picks the language of the string catalog by itself, so it is for texts that come from elsewhere.

### What happened when nobody was there

Work that fails, a delivery that is given up, a stored value that cannot be read, and whatever a service keeps from the one who asked are in the [log](standard/log.md) by themselves. Say once at the start where it goes: into a file with a largest size, or into a place of the app, such as the one that its other packages write to. Until then it goes where the platform shows errors.

An app adds what else it wants to know in the same way, and says of each value whether it can name a person. A report that somebody sends holds only the others. A service gives a failure an `id` when it says less than it knows. Show it, and a person who asks for help can name the record.

How an app looks is not decided here. A design system answers that, and shows a `View` with its own components.

### A new app

1. Start from the example of its kind. Each is small, complete, and has the boundaries it needs in it.

   | App | Example |
   | --- | --- |
   | Daemon or command line in Rust | [rust/examples/daemon.rs](rust/examples/daemon.rs) |
   | Helper program that an app talks to, in Rust | [rust/examples/link.rs](rust/examples/link.rs) |
   | Service in TypeScript | [typescript/examples/service.ts](typescript/examples/service.ts) |
   | Mac, iPhone, or watch, in Swift | [swift/Examples/Folders](swift/Examples/Folders/main.swift) |
   | Electron | [typescript/examples/window](typescript/examples/window) |
   | Phone, with Expo | [typescript/examples/phone](typescript/examples/phone) |

2. Turn the lint on and [add the CI](#check-and-release-it) before the first feature, so that no way around a boundary ever gets in.
3. Put this line into the contributor rules of the app:

   > Every call, background task, stored value, identity check, login, open connection, delivery, answered request, and shown state goes through [foundation](https://github.com/okisdev/foundation). Read its `standard/` before adding a boundary it does not cover.

### An app that exists

1. Add the dependency and the lint. What the lint reports is the list of places that decide for themselves today.
2. Move one boundary at a time, and the one that failed last first. Allow the remaining places with a reason, so that the list only gets shorter.
3. Stored data needs no conversion. JSON from before is version 0, and one step brings it forward.

When an app needs something that is missing here, change it here first. A second copy is how this starts again.

### Two programs that talk

A [link](standard/link.md) sends the same messages in every language, so one end can be an app in Swift or Electron and the other a helper in Rust. The app starts it with `talk` and opens a `Link` over that. The helper opens its end over its own input and output. Over a network it is a WebSocket. Open the link inside of `work` that may be restarted any number of times, and it comes back by itself and catches up.

## Check and release it

[standard/ci.md](standard/ci.md) says what CI has to hold, what runs when, and how to make it faster. Two shared workflows do it, so an app needs one short file, `.github/workflows/ci.yml`:

```yaml
name: ci

on:
  pull_request:
  push:
    branches: [main]
    tags: ["v*"]

permissions: {}

jobs:
  check:
    permissions:
      actions: read
      contents: read
    uses: okisdev/foundation/.github/workflows/check.yml@<commit> # v0.0.4
    with:
      minutes: 10
      first: |
        [
          { "run": "make lint", "runner": "linux" },
          { "run": "make test", "runner": "linux", "paths": ":!*.md" }
        ]
      then: |
        [{ "run": "make test-macos", "runner": "macos", "paths": "apps/macos packages Makefile" }]

  release:
    if: startsWith(github.ref, 'refs/tags/')
    needs: check
    permissions:
      contents: write
      id-token: write
    uses: okisdev/foundation/.github/workflows/release.yml@<commit> # v0.0.4
    with:
      minutes: 10
      npm: true
      build: |
        [{ "run": "make dist", "runner": "linux" }]
      verify: |
        [{ "run": "npx --yes \"app@$VERSION\" --version", "runner": "linux" }]
```

A part is a command on a machine:

| Field | Meaning |
| --- | --- |
| `run` | The command, the same as on a laptop. The check is called after it, so several steps go into one command of the repository, such as `make check`. In a check and a build, the tools of the `mise.toml` are there. A check also has the parent commit, `HEAD^`. A build gets the `VERSION` and leaves its files in `dist/`. What verifies a release starts with the `VERSION` and the published files, and with nothing of the repository. |
| `runner` | `linux`, `linux-arm64`, `macos`, or `windows`. The first part of `first` also names the machine for the bookkeeping, so let it be `linux`. |
| `paths` | The files it depends on, as Git pathspecs with spaces between them, the one that says what the command does included. Without it, all files. |
| `cache`, `lock` | Folders to keep between runs, and the files that decide what is in them. Leave both out until the table of a run with `fresh: true` shows that preparing takes longer than a cache would. |

- **Before a merge**, require the check named `check / result` and no other.
- **To release**, raise the version, push it to the main branch, and push the tag `v<version>`. A preview is called `v1.2.0-beta.3`, and only those who ask for `next` get it. `make dist` leaves the files in `dist/`, named after what they are for. The part of `CHANGELOG.md` under that version becomes the notes.
- **For npm**, name `ci.yml` as the [trusted publisher](https://docs.npmjs.com/trusted-publishers) of the package, with the environment `release`, and allow it to publish and to manage dist-tags. No token is stored anywhere.
- **What follows a release**, such as a Homebrew formula, is a job of the app with `needs: release`.
- **To go back**, run `npm dist-tag add app@<version> latest` and `gh release edit v<version> --latest`.
- **To run everything again**, a workflow that runs at night passes `fresh: true`. That run also ends with a table of where the time went.
- **On machines of your own**, pass `machines`, which says what label each name stands for, such as `{ "linux": "my-linux", "macos": "my-mac" }`. It replaces the whole table, so it has every name that a part uses. Do that in one private workflow that calls these two, and let your private repositories call that one. Then a machine is replaced in one place, and no public repository can reach it. What publishes stays on machines of GitHub, because npm accepts no others.

A job of your own beside them follows the same rules. [actionlint](https://github.com/rhysd/actionlint) and [zizmor](https://docs.zizmor.sh) find most of what breaks them, and the last line finds a job without a time limit. This belongs into the lint of the app:

```sh
actionlint
zizmor --quiet --offline .github
yq 'explode(.) | [.jobs[] | select((has("uses") or has("timeout-minutes")) | not) | key] | (length == 0 or error("no time limit: " + join(", ")))' .github/workflows/*.yml
```

## Layout

```text
standard/      What must happen: one .md with rules and one .json with cases per boundary
rust/          The crate: src/ and tests/standard/ have one file per boundary
typescript/    The package: src/ and test/ have one file per boundary, and src/ one folder per platform
swift/         The Swift package: Sources/ and Tests/ have one file per boundary, and Sources/ a folder for what only Apple has
Package.swift  Its manifest, which SwiftPM looks for nowhere else
.github/       The shared workflows, and foundation.yml, which uses them for this repository
scripts/       Checks that belong to no language, and the cases of the workflows
```

## Add a language

1. Create a folder named after it, with one file per boundary.
2. Write a test runner that reads `standard/*.json` and runs every case. Let it fail on a field it does not know and on a group it does not run.
3. Use what the language already has. Its own way to pass a deadline along beats a new one.
4. Add it to the `check` target, the table above, and [scripts/adoption.sh](scripts/adoption.sh).

## Development

[mise](https://mise.jdx.dev) installs the tools. `make check` runs the checks for the host, including the Electron example in real windows. On a Mac with Xcode it also checks Swift. CI runs the simulator checks separately. [AGENTS.md](AGENTS.md) has the rules for a change, and [CHANGELOG.md](CHANGELOG.md) what each version brought.

### Running checks on an iOS simulator

`make swift-phone` runs the Swift cases. `make phone` runs the Expo example against the packed library.

Use [the simulator command](scripts/simulator.py) with Python 3.9 or later and Xcode. Give it the time limit in seconds and the command to run. The limit covers waiting for another check, starting the device and running the command. The command gets the device identifier in `PHONE`.

```sh
make swift-phone
make phone
python3 -I scripts/simulator.py 900 sh -c 'exec xcodebuild -scheme foundation-Package -destination "id=$PHONE" -parallel-testing-enabled NO test'
```

By default the checks prefer an available iPhone that is already running and has its original name. Set `PHONE` to an exact name or a UDID to use a particular device. Use a UDID when names repeat. Keep a device that needs separate state under its own name.

Commands using the same device under the same account take turns, including across checkouts. The device stays up after the command exits. Commands outside this tool do not take the lock. CI runs the two checks on separate disposable machines.

Each run reports whether it requested a start, the time to get the device, the time until it was ready, and the time the command took. `child_cpu` counts CPU seconds in the command and helper processes. It excludes the system services that run the simulator.

## License

[MIT](LICENSE)
