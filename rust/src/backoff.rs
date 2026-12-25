use std::{
    hash::{BuildHasher, RandomState},
    time::Duration,
};

const FIRST: Duration = Duration::from_millis(100);

/// The wait after the given failure in a row: 100 ms doubling up to `longest`, at a random length between half of that and all of it.
pub(crate) fn wait(failures: u32, longest: Duration) -> Duration {
    wait_from(FIRST, failures, longest)
}

/// The same with another first wait.
pub(crate) fn wait_from(first: Duration, failures: u32, longest: Duration) -> Duration {
    let millis = |time: Duration| u64::try_from(time.as_millis()).unwrap_or(u64::MAX);
    let longest = millis(longest);
    let full = millis(first)
        .saturating_mul(1u64 << failures.saturating_sub(1).min(32))
        .min(longest);
    let half = full / 2;
    Duration::from_millis(half + RandomState::new().hash_one(failures) % (full - half + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_double_up_to_the_longest_and_differ() {
        let longest = Duration::from_secs(5);
        for (failures, full) in [(1, 100), (2, 200), (3, 400), (7, 5000), (u32::MAX, 5000)] {
            let waits: Vec<_> = (0..200).map(|_| wait(failures, longest)).collect();
            assert!(waits.iter().all(|wait| {
                (Duration::from_millis(full / 2)..=Duration::from_millis(full)).contains(wait)
            }));
            assert!(waits.iter().any(|wait| wait != &waits[0]));
        }
    }
}
