//! Runs every case of the standard against this crate.

#![allow(
    clippy::unwrap_used,
    reason = "a panic is how a test fails, in its helpers too"
)]

mod call;
mod identity;
mod login;
mod state;
mod view;
mod work;

use std::{collections::BTreeMap, fmt::Debug, path::Path, time::Duration};

use foundation::{Failure, Kind};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;

const RUNNERS: [&str; 7] = [
    include_str!("call.rs"),
    include_str!("identity.rs"),
    include_str!("login.rs"),
    include_str!("state.rs"),
    include_str!("view.rs"),
    include_str!("work.rs"),
    // Runs `identity.caller`.
    include_str!("../../src/identity.rs"),
];

/// The groups that this crate cannot run, with the reason.
const UNSUPPORTED: [(&str, &str); 1] = [(
    "identity.token",
    "the crate has no cryptography, so a service checks a token with a crate for that",
)];

fn file(boundary: &str) -> BTreeMap<String, Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../standard")
        .join(format!("{boundary}.json"));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn every_group_of_the_standard_is_run() {
    for boundary in ["call", "identity", "login", "state", "view", "work"] {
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

#[derive(Deserialize)]
struct Case<T> {
    id: String,
    #[serde(rename = "rule")]
    _rule: String,
    says: String,
    #[serde(flatten)]
    fields: T,
}

/// The cases of one group. `T` denies unknown fields, so that a field this crate does not check yet fails the test.
fn cases<T: DeserializeOwned>(boundary: &str, group: &str) -> Vec<(String, T)> {
    let Value::Array(cases) = file(boundary).remove(group).unwrap() else {
        panic!("{boundary}.{group} is not a list");
    };
    assert!(!cases.is_empty());
    cases
        .into_iter()
        .map(|case| {
            let case: Case<Value> = serde_json::from_value(case).unwrap();
            let name = format!("{}: {}", case.id, case.says);
            match serde_json::from_value(case.fields) {
                Ok(fields) => (name, fields),
                Err(error) => panic!("{name}: {error}"),
            }
        })
        .collect()
}

/// Every check of one case, so that one run shows everything that is wrong.
#[derive(Default)]
struct Report(Vec<String>);

impl Report {
    fn equal<T: PartialEq + Debug>(&mut self, name: &str, what: &str, actual: T, expected: T) {
        if actual != expected {
            self.0.push(format!(
                "{name}\n    {what} is {actual:?}, not {expected:?}"
            ));
        }
    }

    fn took(&mut self, name: &str, actual: Duration, expected: Option<[u64; 2]>) {
        // The clock of the runtime counts whole milliseconds and rounds up.
        const ROUNDING: u64 = 2;
        if let Some([least, most]) = expected {
            let actual = u64::try_from(actual.as_millis()).unwrap();
            if actual < least || actual > most + ROUNDING {
                self.0.push(format!(
                    "{name}\n    it took {actual} ms, not {least} to {most}"
                ));
            }
        }
    }

    fn failure(&mut self, name: &str, actual: Option<&Failure>, expected: Option<&Expected>) {
        self.equal(
            name,
            "the failure",
            actual.map(|failure| failure.kind),
            expected.map(|expected| expected.kind),
        );
        if let (
            Some(actual),
            Some(Expected {
                reason: Some(part), ..
            }),
        ) = (actual, expected)
            && !actual.reason.contains(part)
        {
            self.0.push(format!(
                "{name}\n    the reason is {:?}, without {part:?}",
                actual.reason
            ));
        }
        if let (
            Some(actual),
            Some(Expected {
                peer: Some(peer), ..
            }),
        ) = (actual, expected)
        {
            self.equal(name, "the peer", &actual.peer, peer);
        }
    }

    fn finish(self) {
        assert!(self.0.is_empty(), "\n{}\n", self.0.join("\n"));
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expected {
    kind: Kind,
    reason: Option<String>,
    peer: Option<String>,
}
