//! Runs every case of the standard against this crate.

#![allow(
    clippy::unwrap_used,
    reason = "a panic is how a test fails, in its helpers too"
)]

mod call;
mod failure;
mod identity;
mod language;
mod link;
mod log;
mod login;
mod service;
mod state;
mod support;
mod view;
mod work;

use support::{Expected, Report, cases, file};

const RUNNERS: [&str; 14] = [
    include_str!("call.rs"),
    include_str!("failure.rs"),
    include_str!("identity.rs"),
    include_str!("language.rs"),
    include_str!("link.rs"),
    include_str!("log.rs"),
    include_str!("login.rs"),
    include_str!("service.rs"),
    include_str!("state.rs"),
    include_str!("view.rs"),
    include_str!("work.rs"),
    // It needs a time of day that the test sets, so the crate runs it.
    include_str!("delivery.rs"),
    // Runs `language.pick`, because an app names its languages in the code.
    include_str!("../../src/language.rs"),
    // Runs `identity.caller`.
    include_str!("../../src/identity.rs"),
];

/// The groups that this crate cannot run, with the reason.
const UNSUPPORTED: [(&str, &str); 4] = [
    (
        "failure.answer",
        "the crate has no HTTP client, so the one of the app reads the answer",
    ),
    (
        "call.redirect",
        "the crate has no HTTP client, so the one of the app is told what to do with a redirect",
    ),
    (
        "identity.token",
        "the crate has no cryptography, so a service checks a token with a crate for that",
    ),
    (
        "service.signature",
        "the crate has no cryptography, so a service checks a signature with a crate for that",
    ),
];

#[test]
fn every_group_of_the_standard_is_run() {
    let boundaries = [
        "call", "delivery", "failure", "identity", "language", "link", "log", "login", "service",
        "state", "view", "work",
    ];
    for boundary in boundaries {
        for group in file(boundary).keys() {
            let name = format!("{boundary}.{group}");
            if UNSUPPORTED.iter().any(|(group, _)| *group == name) {
                continue;
            }
            let runs = [
                format!(">(\"{boundary}\", \"{group}\")"),
                format!("`{boundary}.{group}` of the standard"),
            ];
            let run = RUNNERS
                .iter()
                .any(|runner| runs.iter().any(|run| runner.contains(run)));
            assert!(run, "nothing runs {boundary}.{group}");
        }
    }
}
