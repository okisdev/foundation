use std::time::Duration;

use foundation::{Code, Failure, Latest, View};
use serde::Deserialize;
use serde_json::Value;
use tokio::time::{Instant, sleep_until};

use crate::{Report, cases, support::Happened};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ViewCase {
    start: Value,
    events: Vec<Event>,
    expect: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Event {
    Load(u64),
    On(u64),
    Value(i64),
    Failure(Happened),
    At(u64),
    Off(Code),
}

#[test]
fn views() {
    let start = |mut state: Value| -> View<i64> {
        if let Some(failure) = state.get_mut("failure") {
            let happened: Happened = serde_json::from_value(failure.take()).unwrap();
            *failure = serde_json::to_value(Failure::from(happened)).unwrap();
        }
        serde_json::from_value(state).unwrap()
    };
    let mut report = Report::default();
    for (name, case) in cases::<ViewCase>("view", "view") {
        let view = case
            .events
            .into_iter()
            .fold(start(case.start), |view, event| match event {
                Event::Load(until) => view.load(until),
                Event::On(until) => view.on(until),
                Event::Value(value) => view.settle(Ok(value)),
                Event::Failure(happened) => view.settle(Err(happened.into())),
                Event::At(now) => view.at(now),
                Event::Off(code) => View::Off { code },
            });
        let actual = serde_json::to_value(&view).unwrap();
        report.state(&name, "the view", actual, case.expect);
    }
    report.finish();
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LatestCase {
    sets: Vec<Set>,
    seen: String,
    at: u64,
    within: u64,
    expect: LatestExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Set {
    at: u64,
    value: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LatestExpect {
    value: String,
    another: bool,
    took: [u64; 2],
}

#[tokio::test(start_paused = true)]
async fn latest() {
    let mut report = Report::default();
    for (name, case) in cases::<LatestCase>("view", "latest") {
        let latest = Latest::new("a".to_owned());
        let earlier = Latest::new("a".to_owned());
        let seen = match case.seen.as_str() {
            "nothing" => None,
            "a" => Some(latest.after(None, Duration::ZERO).await.number),
            "earlier start" => Some(earlier.after(None, Duration::ZERO).await.number),
            other => panic!("{name}: nobody has seen {other}"),
        };
        let started = Instant::now();
        let moment = |at| started + Duration::from_millis(at);
        let change = async {
            for set in case.sets {
                sleep_until(moment(set.at)).await;
                latest.set(set.value);
            }
        };
        let ask = async {
            sleep_until(moment(case.at)).await;
            let answer = latest.after(seen, Duration::from_millis(case.within)).await;
            (answer, moment(case.at).elapsed())
        };
        let ((), (answer, took)) = tokio::join!(change, ask);
        report.took(&name, took, Some(case.expect.took));
        report.equal(&name, "the value", answer.value, case.expect.value);
        let another = Some(answer.number) != seen;
        report.equal(&name, "another", another, case.expect.another);
    }
    report.finish();
}
