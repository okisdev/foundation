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
    tokio::net::UnixStream::connect("app.sock").await
}
EOF
  refuses 'attempt.unix(path)' cargo clippy --quiet -- -D warnings
  refuses 'use `Store`' cargo clippy --quiet -- -D warnings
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
import { call, type View, view } from "@okisdev/foundation";
import { program } from "@okisdev/foundation/node";

const shown: View<string> = view.off("not started");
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
  refuses_line 'Use `openLogin`' 'import { createLoginKeeper } from "authical/keeper"; export const around = createLoginKeeper;'
  refuses_line 'no-floating-promises' 'const later = async () => {}; later(); export {};'
  printf '%s\n' 'import { createServer } from "node:http"; import { readFile } from "node:fs/promises"; export const allowed = [createServer, readFile];' >around.ts
  "$bin/oxlint" --type-aware --deny-warnings --quiet
  echo "typescript: adopted"
}

"$1"
