//! Which of its languages a program speaks with a person. The words, plural forms, dates, and numbers are the job of the crate that has them.

/// Whoever asks decides how long the header is.
const MOST: usize = 1000;

/// What a tag such as `zh-Hant-HK` says.
struct Tag {
    language: String,
    script: Option<String>,
    region: Option<String>,
}

impl Tag {
    fn read(text: &str) -> Option<Self> {
        let mut parts = text.trim().split(['-', '_']).peekable();
        let letters = |part: &str, count: usize| {
            part.len() == count && part.bytes().all(|byte| byte.is_ascii_alphabetic())
        };
        let language = parts
            .next()
            .filter(|part| letters(part, 2) || letters(part, 3))?
            .to_ascii_lowercase();
        let script = parts
            .next_if(|part| letters(part, 4))
            .map(str::to_ascii_lowercase);
        let region = parts
            .next_if(|part| {
                letters(part, 2)
                    || (part.len() == 3 && part.bytes().all(|byte| byte.is_ascii_digit()))
            })
            .map(str::to_ascii_uppercase);
        let is_part = |part: &str| {
            (1..=8).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_alphanumeric())
        };
        if !parts.all(is_part) {
            return None;
        }
        let script = script.or_else(|| {
            let is_traditional = matches!(region.as_deref(), Some("TW" | "HK" | "MO"));
            let usual = if is_traditional { "hant" } else { "hans" };
            (language == "zh").then(|| usual.to_owned())
        });
        Some(Self {
            language,
            script,
            region,
        })
    }

    /// One that names no script can have any.
    fn has_script_of(&self, other: &Self) -> bool {
        self.script.is_none() || other.script.is_none() || self.script == other.script
    }
}

/// The language to speak with a person, one of those that the app `speaks`. The first of them is for everyone who reads none, so there is always one.
///
/// `chosen` is what the person chose in the app. Store that, and nothing when they follow their system. `preferred` are the languages of their system in order, or those that a request [accepts](accepted).
///
/// ```
/// let language = foundation::language::pick(["en", "de", "zh-Hans"], None, ["de-AT", "en"]);
/// assert_eq!(language, "de");
/// ```
pub fn pick<'speaks, const SPOKEN: usize>(
    speaks: [&'speaks str; SPOKEN],
    chosen: Option<&str>,
    preferred: impl IntoIterator<Item: AsRef<str>>,
) -> &'speaks str {
    const { assert!(SPOKEN > 0, "an app speaks at least one language") };
    pick_from(speaks[0], &speaks, chosen, preferred)
}

fn pick_from<'speaks>(
    first: &'speaks str,
    speaks: &[&'speaks str],
    chosen: Option<&str>,
    preferred: impl IntoIterator<Item: AsRef<str>>,
) -> &'speaks str {
    let known: Vec<_> = speaks
        .iter()
        .filter_map(|name| Some((*name, Tag::read(name)?)))
        .collect();
    let mut wanted: Vec<_> = chosen.and_then(Tag::read).into_iter().collect();
    wanted.extend(
        preferred
            .into_iter()
            .filter_map(|one| Tag::read(one.as_ref())),
    );
    let find = |any_script: bool| {
        wanted.iter().find_map(|one| {
            let same = || {
                known.iter().filter(|(_, tag)| {
                    tag.language == one.language && (any_script || tag.has_script_of(one))
                })
            };
            same()
                .find(|(_, tag)| tag.region == one.region)
                .or_else(|| same().next())
                .map(|(name, _)| *name)
        })
    };
    find(false).or_else(|| find(true)).unwrap_or(first)
}

/// The languages of the one who asked, from the header `Accept-Language`, for [`pick`]. A service that answers a program needs none, because it sends codes.
pub fn accepted(header: Option<&str>) -> Vec<&str> {
    let header = header.unwrap_or_default();
    // Without the entry that this cuts.
    let header = match header.char_indices().nth(MOST) {
        Some((end, _)) => header[..end]
            .rsplit_once(',')
            .map_or("", |(whole, _)| whole),
        None => header,
    };
    let mut entries: Vec<_> = header
        .split(',')
        .filter_map(|entry| {
            let mut parts = entry.split(';').map(str::trim);
            let tag = parts.next().filter(|tag| !tag.is_empty() && *tag != "*")?;
            let weight =
                parts.find_map(|part| part.strip_prefix("q=").or_else(|| part.strip_prefix("Q=")));
            let weight = weight.unwrap_or("1");
            // `parse` also reads what is no weight, such as `inf`.
            if !weight
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b'.')
            {
                return None;
            }
            let weight: f32 = weight.parse().ok()?;
            (weight > 0.0 && weight <= 1.0).then_some((tag, weight))
        })
        .collect();
    entries.sort_by(|(_, one), (_, other)| other.total_cmp(one));
    entries.into_iter().map(|(tag, _)| tag).collect()
}

/// Runs `language.pick` of the standard.
#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::pick_from;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Pick {
        id: String,
        #[serde(rename = "rule")]
        _rule: String,
        #[serde(rename = "says")]
        _says: String,
        speaks: Vec<String>,
        chosen: Option<String>,
        preferred: Vec<String>,
        expect: String,
    }

    #[derive(Deserialize)]
    struct File {
        pick: Vec<Pick>,
    }

    #[test]
    fn picks() -> Result<(), serde_json::Error> {
        let file: File = serde_json::from_str(include_str!("../../standard/language.json"))?;
        assert!(!file.pick.is_empty());
        for case in file.pick {
            let speaks: Vec<_> = case.speaks.iter().map(String::as_str).collect();
            let picked = pick_from(speaks[0], &speaks, case.chosen.as_deref(), &case.preferred);
            assert_eq!(picked, case.expect, "{}", case.id);
        }
        Ok(())
    }
}
