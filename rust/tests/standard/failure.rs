use foundation::{About, Failure, Kind, Meaning, codes};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{Report, cases, support::Happened};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JsonCase {
    json: Value,
    expect: Value,
}

#[test]
fn json() {
    let mut report = Report::default();
    for (name, case) in cases::<JsonCase>("failure", "json") {
        let failure = serde_json::from_value::<Failure>(case.json).ok();
        let actual = serde_json::to_value(failure).unwrap();
        report.equal(&name, "the failure", actual, case.expect);
    }
    report.finish();
}

codes! {
    enum Problem {
        FolderExists { name: String } = "folder_exists",
        TooMany { count: u32 } = "too_many",
        SignedOut = "signed_out",
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MeaningCase {
    failure: Happened,
    expect: Value,
}

#[test]
fn meanings() {
    let mut report = Report::default();
    for (name, case) in cases::<MeaningCase>("failure", "meaning") {
        let actual = match Failure::from(case.failure).meaning() {
            Meaning::Code(Problem::FolderExists { name }) => {
                json!({ "code": "folder_exists", "with": { "name": name } })
            }
            Meaning::Code(Problem::TooMany { count }) => {
                json!({ "code": "too_many", "with": { "count": count } })
            }
            Meaning::Code(Problem::SignedOut) => json!({ "code": "signed_out" }),
            Meaning::Denied => json!({ "about": About::Denied }),
            Meaning::Busy => json!({ "about": About::Busy }),
            Meaning::Timeout => json!({ "kind": Kind::Timeout }),
            Meaning::Unavailable => json!({ "kind": Kind::Unavailable }),
            Meaning::Refused => json!({ "kind": Kind::Refused }),
            Meaning::TooLarge => json!({ "kind": Kind::TooLarge }),
            Meaning::Broken => json!({ "kind": Kind::Broken }),
            Meaning::Cancelled => json!({ "kind": Kind::Cancelled }),
        };
        report.equal(&name, "the meaning", actual, case.expect);
    }
    report.finish();
}

#[test]
fn a_code_is_written_as_it_is_read() {
    let failure = Failure::refused("music is there already").coded(Problem::FolderExists {
        name: "music".to_owned(),
    });
    let expected = json!({
        "kind": "refused", "peer": "", "reason": "music is there already", "attempts": 0,
        "code": "folder_exists", "with": { "name": "music" },
    });
    assert_eq!(serde_json::to_value(failure).unwrap(), expected);
}

#[test]
fn a_number_that_does_not_fit_is_not_the_code() {
    for count in [json!(-1), json!(1.5), json!(u64::MAX)] {
        let arrived = json!({
            "kind": "refused", "peer": "", "reason": "", "attempts": 0,
            "code": "too_many", "with": { "count": count },
        });
        let failure: Failure = serde_json::from_value(arrived).unwrap();
        assert!(matches!(failure.meaning::<Problem>(), Meaning::Refused));
    }
}
