#!/bin/sh
# Builds a small app in the language it is given from what is shipped. It compiles, runs, and passes its lint, and fails it once it goes around a boundary.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
app=$(mktemp -d "$root/.adoption-XXXXXX")
trap 'rm -rf "${app:?}"' EXIT

refuses() {
  expected=$1
  shift
  if "$@" >"$app/output" 2>&1; then
    echo "nothing stopped an app that went around a boundary: $*" >&2
    exit 1
  fi
  grep -q "$expected" "$app/output" || { cat "$app/output" >&2; exit 1; }
}

rust() {
  mkdir "$app/src"
  cd "$app"
  cp "$root/rust/clippy.toml" .
  cat >Cargo.toml <<EOF
[package]
name = "app"
version = "0.0.0"
edition = "2024"

[dependencies]
foundation = { path = "$root/rust" }
tokio = { version = "1", features = ["macros", "rt"] }

[workspace]
EOF
  cp "$root/rust/Cargo.lock" .
  cat >src/main.rs <<'EOF'
use std::time::Duration;

use foundation::{Failure, Program};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Failure> {
    let program = Program::new("printf").args(["adopted"]);
    let output = program.run(Duration::from_secs(5), 1024).await?;
    println!("{}", output.text()?);
    Ok(())
}
EOF
  export CARGO_TARGET_DIR="$root/rust/target/adoption"
  cargo clippy --quiet -- -D warnings
  test "$(cargo run --quiet)" = adopted
  cat >>src/main.rs <<'EOF'

pub async fn around() -> std::io::Result<tokio::net::UnixStream> {
    std::fs::write("state.json", "{}")?;
    eprintln!("around");
    tokio::net::UnixStream::connect("app.sock").await
}
EOF
  refuses 'attempt.unix(path)' cargo clippy --quiet -- -D warnings
  refuses 'use `Store`' cargo clippy --quiet -- -D warnings
  refuses 'use `log' cargo clippy --quiet -- -D warnings
  echo "rust: adopted"
}

typescript() {
  cd "$root/typescript"
  # Without the scripts, because one of them builds the package again while others read it.
  pnpm pack --config.ignore-scripts=true --pack-destination "$app" >/dev/null
  electron=$(node -p "require('electron/package.json').version")
  cd "$app"
  cat >package.json <<EOF
{
  "name": "app",
  "private": true,
  "type": "module",
  "dependencies": {
    "@okisdev/foundation": "file:$(ls ./*.tgz)",
    "authical": "file:$root/typescript/node_modules/authical",
    "electron": "$electron"
  }
}
EOF
  pnpm install --prefer-offline --silent
  cat >.oxlintrc.json <<'EOF'
{ "extends": ["./node_modules/@okisdev/foundation/oxlint.json"] }
EOF
  cat >tsconfig.json <<'EOF'
{ "compilerOptions": { "strict": true, "module": "NodeNext", "target": "ES2023", "noEmit": true, "types": [] }, "include": ["*.ts"] }
EOF
  cat >app.ts <<'EOF'
import { call, codes, type View, view } from "@okisdev/foundation";
import { program } from "@okisdev/foundation/node";
import { replyOf } from "@okisdev/foundation/service";

if (replyOf(new Error("inside")).failure.reason !== "") throw new Error("it told too much");
const told = codes({ not_started: {} });
const shown: View<string> = view.off(told.not_started());
const output = await call("program", { within: 5000 }, ({ signal }) =>
  program("printf", ["adopted"], { within: 5000, limit: 1024, signal }),
);
console.log(shown.state === "off" ? output.text() : shown.state);
EOF
  cat >window.ts <<'EOF'
import { serve } from "@okisdev/foundation/electron/main";
import { BrowserWindow, ipcMain } from "electron";

interface Calls {
  save(text: string): number;
}

const window = new BrowserWindow();
const save = { parse: String, run: (text: string) => text.length };
serve<Calls>(ipcMain, { from: (frame) => frame === window.webContents.mainFrame }, { save });
// @ts-expect-error -- the types of Electron are found from inside the package
serve<Calls>(ipcMain, { from: (frame) => frame.nothing }, { save });
EOF
  cat >login.ts <<'EOF'
import { type Login, openLogin } from "@okisdev/foundation/login";
import { fileSlot } from "@okisdev/foundation/node";

const device = { issuer: "https://accounts.example.com", clientId: "app" };
const options = { peer: "Example", device, within: 5000, early: 300_000 };
const login: Login = await openLogin(fileSlot("login.json"), { ...options, lock: null });
console.log((await login.current()) === null ? "nobody" : "somebody");
// @ts-expect-error -- whether other processes share the login has to be decided
await openLogin(fileSlot("login.json"), options);
EOF
  bin="$root/typescript/node_modules/.bin"
  export OXLINT_TSGOLINT_PATH="$bin/tsgolint"
  "$bin/tsc"
  "$bin/oxlint" --type-aware --deny-warnings --quiet
  test "$(node app.ts)" = adopted
  test "$(node login.ts)" = nobody
  refuses_line() {
    printf '%s\n' "$2" >around.ts
    refuses "$1" "$bin/oxlint" --type-aware --deny-warnings --format default
  }
  refuses_line 'Use `request`' 'export const around = () => fetch("https://example.com");'
  refuses_line 'Use `request`' 'export const around = () => globalThis.fetch("https://example.com");'
  refuses_line 'Use `request`' 'import https from "node:https"; export const around = https;'
  refuses_line 'Use `request`' 'import { request } from "node:http"; export const around = request;'
  refuses_line 'inside `call`' 'import { connect } from "node:net"; export const around = connect;'
  refuses_line 'Use `program`' 'import { exec } from "child_process"; export const around = exec;'
  refuses_line 'Use `openStore`' 'import { writeFile } from "node:fs/promises"; export const around = writeFile;'
  refuses_line 'Use `openStore`' 'import fs from "node:fs"; export const around = fs;'
  refuses_line 'Use `openStore`' 'import * as fs from "fs"; export const around = fs;'
  refuses_line 'Use `openStore`' 'import { promises } from "node:fs"; export const around = promises;'
  refuses_line 'Use `connect`' 'import { ipcRenderer } from "electron"; export const around = () => ipcRenderer.invoke("save");'
  refuses_line 'Use `serve`' 'import { ipcMain } from "electron"; ipcMain.handle("save", () => 1);'
  refuses_line 'with `textSlot`' 'localStorage.setItem("a", "b"); export {};'
  refuses_line 'Use `log`' 'console.error("around"); export {};'
  refuses_line 'Use `openLogin`' 'import { createLoginKeeper } from "authical/keeper"; export const around = createLoginKeeper;'
  refuses_line 'no-floating-promises' 'const later = async () => {}; later(); export {};'
  printf '%s\n' 'import { createServer } from "node:http"; import { readFile } from "node:fs/promises"; export const allowed = [createServer, readFile];' >around.ts
  "$bin/oxlint" --type-aware --deny-warnings --quiet
  echo "typescript: adopted"
}

swift() {
  mkdir -p "$app/Sources/App"
  cd "$app"
  cat >Package.swift <<EOF
// swift-tools-version: 6.3
import PackageDescription

let package = Package(
    name: "App", platforms: [.macOS(.v15)], dependencies: [.package(name: "foundation", path: "$root")],
    targets: [
        .executableTarget(
            name: "App", dependencies: [.product(name: "Boundary", package: "foundation")],
            swiftSettings: [.defaultIsolation(MainActor.self), .treatAllWarnings(as: .error)])
    ])
EOF
  # SwiftUI is here because it has many names of its own, and the main actor because apps begin on it.
  cat >Sources/App/main.swift <<'EOF'
import Boundary
import Foundation
import SwiftUI

struct Settings: Stored {
    nonisolated static let version = 1
    var theme = "light"
}

struct Page: View {
    let settings: Store<Settings>
    let shown: Shown<String>
    var body: some View { Text(settings.value.theme) }
}

let settings = try Store(FileSlot(URL(filePath: "settings.json")), initial: Settings())
let output = try await call("program", within: .seconds(5)) { _ in
    try await Program("printf", ["adopted"]).run(within: .seconds(5), limit: 1024)
}
let page = Page(settings: settings, shown: .ready(try output.text()))
print(page.shown.value ?? "nothing")
EOF
  printf 'parent_config: %s\n' "$root/swift/swiftlint.yml" >.swiftlint.yml
  lint() { mise exec -C "$root" -- swiftlint lint --quiet --strict --config "$app/.swiftlint.yml" "$app/Sources"; }
  test "$(xcrun swift run --quiet App)" = adopted
  lint
  refuses_line() {
    printf 'import Foundation\n%s\n' "$2" >Sources/App/Around.swift
    refuses "$1" lint
  }
  refuses_line 'Use `request`' 'func around(_ url: URL) async throws { _ = try await URLSession.shared.data(from: url) }'
  refuses_line 'Use `request`' 'func around(_ url: URL) async throws { _ = try await URLSession(configuration: .default).data(from: url) }'
  refuses_line 'Use `Program`' 'func around() throws { try Process().run() }'
  refuses_line 'Use `Program`' 'func around(_ url: URL) throws { _ = try Process.run(url, arguments: []) }'
  refuses_line 'inside `call`' 'func around() { NWConnection(host: "a", port: 1, using: .tcp).start(queue: .main) }'
  refuses_line 'Use `Store`' 'func around(_ url: URL) throws { try Data().write(to: url, options: .atomic) }'
  refuses_line 'with `KeychainSlot`' 'func around(_ item: CFDictionary) { SecItemAdd(item, nil) }'
  refuses_line 'Use `Log`' 'func around() { NSLog("around") }'
  refuses_line 'Use `work`' 'func around() { Task { while true { try? await sync() } } }'
  refuses_line 'Use `work`' 'func around() { Task { while true { try? await sync() } } }
func other() { continuation.finish() }'
  refuses_line 'Use `work`' 'func around() { Task { do { for try await one in stream { use(one) } } catch {} } }'
  printf '%s\n' 'import Foundation' '// Process() is only a word here.' 'func allowed(_ url: URL) throws -> Data { try Data(contentsOf: url) }' 'func cached(_ key: String) -> Data? { Cache.shared.data(for: key) }' 'func add(_ value: String, _ out: inout String) { value.write(to: &out) }' 'func follow() { Task { for await one in changes { show(one) } } }' 'func tick() { Task { while !Task.isCancelled { try? await Task.sleep(for: .seconds(1)); count += 1 } } }' 'func tock() { Task { while !Task.isCancelled { try? await Task.sleep(for: .seconds(1)) } } }' 'func other() async throws { try await fetch() }' 'func events() -> AsyncThrowingStream<Int, any Error> { AsyncThrowingStream { continuation in Task { do { for try await one in stream { continuation.yield(one) } } catch { continuation.finish(throwing: error) } } } }' >Sources/App/Around.swift
  lint
  echo "swift: adopted"
}

"$1"
