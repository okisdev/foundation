use std::{collections::BTreeMap, time::Duration};

use foundation::{
    Identity, Kind, Program,
    identity::{Caller, Match, accept, me},
};
use serde::Deserialize;
use tokio::{io::AsyncReadExt, net::UnixListener};

use crate::{Report, cases};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MatchCase {
    remembered: Identity,
    seen: Identity,
    expect: Match,
}

#[test]
fn matches() {
    let mut report = Report::default();
    for (name, case) in cases::<MatchCase>("identity", "match") {
        let answer = case.remembered.compare(&case.seen);
        report.equal(&name, "the answer", answer, case.expect);
    }
    report.finish();
}

#[tokio::test]
#[expect(clippy::disallowed_methods, reason = "the test plays the caller")]
async fn the_system_names_the_caller() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("service.sock");
    let listener = UnixListener::bind(&path).unwrap();
    let (client, served) = tokio::join!(
        tokio::net::UnixStream::connect(&path),
        accept(&listener, me())
    );
    let served = served.unwrap();
    let caller = Caller::of(&served).unwrap();
    assert_eq!(caller.user(), me());
    assert_eq!(
        caller.process(),
        Some(i32::try_from(std::process::id()).unwrap())
    );
    drop(client);

    let (client, refused) = tokio::join!(
        tokio::net::UnixStream::connect(&path),
        accept(&listener, me() + 1)
    );
    assert_eq!(refused.unwrap_err().kind, Kind::Refused);
    let mut client = client.unwrap();
    assert_eq!(client.read(&mut [0; 1]).await.unwrap(), 0);
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgramCase {
    parent: BTreeMap<String, String>,
    grants: Vec<String>,
    prints: String,
    expect: ProgramExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgramExpect {
    sees: bool,
}

#[tokio::test]
#[expect(clippy::disallowed_methods, reason = "the test plays the parent")]
async fn programs() {
    // A process cannot safely change its own variables, so the parent of the case is a copy of this test.
    const INNER: &str = "FOUNDATION_CASE";
    if let Ok(name) = std::env::var(INNER) {
        let (_, case) = cases::<ProgramCase>("identity", "program")
            .into_iter()
            .find(|(case, _)| *case == name)
            .unwrap();
        let mut program = Program::new("printenv").args([&case.prints]);
        for grant in &case.grants {
            program = program.grant(grant);
        }
        let seen = program.run(Duration::from_secs(10), 1024).await;
        let seen = seen.and_then(foundation::Output::text).ok();
        let given = case.parent.get(&case.prints).cloned();
        assert_eq!(seen, given.filter(|_| case.expect.sees));
        return;
    }
    let mut report = Report::default();
    for (name, case) in cases::<ProgramCase>("identity", "program") {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "identity::programs"])
            .env(INNER, &name)
            .envs(&case.parent)
            .output()
            .unwrap();
        let ran = String::from_utf8_lossy(&output.stdout).contains("1 passed");
        report.equal(&name, "as expected", output.status.success() && ran, true);
    }
    report.finish();
}
