use foundation::language::accepted;
use serde::Deserialize;

use crate::{Report, cases};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcceptedCase {
    header: Option<String>,
    expect: Vec<String>,
}

#[test]
fn languages_of_a_request() {
    let mut report = Report::default();
    for (name, case) in cases::<AcceptedCase>("language", "accepted") {
        let actual = accepted(case.header.as_deref());
        report.equal(
            &name,
            "the languages",
            actual,
            case.expect.iter().map(String::as_str).collect(),
        );
    }
    report.finish();
}
