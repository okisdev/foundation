# Changelog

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
