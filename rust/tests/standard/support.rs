//! What every runner needs.

#![allow(
    clippy::unwrap_used,
    dead_code,
    reason = "a panic is how a test fails, and not every runner needs everything"
)]

use std::{collections::BTreeMap, fmt::Debug, path::Path, process::Command, time::Duration};

use foundation::{About, Code, Failure, Kind};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};

pub fn file(boundary: &str) -> BTreeMap<String, Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../standard")
        .join(format!("{boundary}.json"));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

/// Whether this is the only test in its process. If not, it runs the test in one, because the place of the log is one for the whole process.
#[expect(
    clippy::disallowed_methods,
    reason = "a test binary runs itself, also on Windows"
)]
pub fn alone(test: &str) -> bool {
    const ALONE: &str = "FOUNDATION_TEST_ALONE";
    if std::env::var_os(ALONE).is_some() {
        return true;
    }
    let done = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test])
        .env(ALONE, "1")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&done.stdout);
    assert!(
        done.status.success() && said.contains("1 passed"),
        "{said}{}",
        String::from_utf8_lossy(&done.stderr)
    );
    false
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
pub fn cases<T: DeserializeOwned>(boundary: &str, group: &str) -> Vec<(String, T)> {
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
pub struct Report(pub Vec<String>);

impl Report {
    pub fn equal<T: PartialEq + Debug>(&mut self, name: &str, what: &str, actual: T, expected: T) {
        if actual != expected {
            self.0.push(format!(
                "{name}\n    {what} is {actual:?}, not {expected:?}"
            ));
        }
    }

    pub fn took(&mut self, name: &str, actual: Duration, expected: Option<[u64; 2]>) {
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

    pub fn failure(&mut self, name: &str, actual: Option<&Failure>, expected: Option<&Expected>) {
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
        if let (Some(actual), Some(expected)) = (actual, expected) {
            self.equal(name, "what it is about", actual.about, expected.about);
            let code = expected
                .code
                .as_deref()
                .map(|code| code_of(code, &expected.with));
            self.equal(name, "the code", actual.code.clone(), code);
            if expected.id.is_some() {
                self.equal(name, "the id", &actual.id, &expected.id);
            }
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

    /// Compares the JSON of something that can hold a failure.
    pub fn state(&mut self, name: &str, what: &str, mut actual: Value, mut expected: Value) {
        let taken = |state: &mut Value| state.as_object_mut()?.remove("failure");
        let failure = taken(&mut actual).map(|it| serde_json::from_value::<Failure>(it).unwrap());
        let wanted = taken(&mut expected).map(|it| serde_json::from_value::<Expected>(it).unwrap());
        self.failure(name, failure.as_ref(), wanted.as_ref());
        self.equal(name, what, actual, expected);
    }

    pub fn finish(self) {
        assert!(self.0.is_empty(), "\n{}\n", self.0.join("\n"));
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Expected {
    pub kind: Kind,
    pub reason: Option<String>,
    pub peer: Option<String>,
    pub about: Option<About>,
    pub code: Option<String>,
    #[serde(default)]
    pub with: Map<String, Value>,
    pub id: Option<String>,
}

fn code_of(name: &str, with: &Map<String, Value>) -> Code {
    serde_json::from_value(json!({ "code": name, "with": with })).unwrap()
}

/// A failure that a case makes happen.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Happened {
    pub kind: Kind,
    #[serde(default)]
    pub reason: String,
    pub about: Option<About>,
    pub code: Option<String>,
    #[serde(default)]
    pub with: Map<String, Value>,
    pub peer: Option<String>,
    pub id: Option<String>,
}

impl From<Happened> for Failure {
    fn from(happened: Happened) -> Self {
        let mut failure = Self::new(happened.kind, happened.reason);
        failure.about = happened.about;
        failure.peer = happened.peer.unwrap_or_default();
        failure.id = happened.id;
        failure.code = happened.code.map(|code| code_of(&code, &happened.with));
        failure
    }
}
