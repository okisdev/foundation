/** What a tag such as `zh-Hant-HK` says. */
interface Tag {
  language: string;
  script: string | undefined;
  region: string | undefined;
}

const TRADITIONAL = new Set(["TW", "HK", "MO"]);

/** Read by hand, because not every phone has `Intl.Locale`. */
function tagOf(text: string): Tag | undefined {
  const parts = /^([a-z]{2,3})(?:[-_]([a-z]{4}))?(?:[-_]([a-z]{2}|\d{3}))?(?:[-_][a-z\d]{1,8})*$/i.exec(
    text.trim(),
  );
  if (!parts) return undefined;
  const language = parts[1]!.toLowerCase();
  const region = parts[3]?.toUpperCase();
  const written = parts[2]?.toLowerCase();
  const usual = language === "zh" ? (TRADITIONAL.has(region ?? "") ? "hant" : "hans") : undefined;
  return { language, script: written ?? usual, region };
}

/** One that names no script can have any. */
function sameScript(one: Tag, other: Tag): boolean {
  return !one.script || !other.script || one.script === other.script;
}

export interface LanguageOptions {
  /** What the person chose in the app. Store that, and nothing when they follow their system. */
  chosen?: string | null | undefined;
  /** The languages of their system in order, such as `navigator.languages`. */
  preferred: readonly string[];
}

/**
 * The language to speak with a person, one of those that the app `speaks`. The first of them is for everyone who reads none.
 *
 * ```ts
 * const language = pickLanguage(["en", "de", "zh-Hans"], { chosen: settings.value.language, preferred: navigator.languages });
 * ```
 */
export function pickLanguage<const L extends string>(
  speaks: readonly [L, ...L[]],
  { chosen, preferred }: LanguageOptions,
): L {
  const known = speaks.map((name) => ({ name, tag: tagOf(name) }));
  const wanted = [chosen ?? "", ...preferred].flatMap((one) => tagOf(one) ?? []);
  const find = (fits: (own: Tag, other: Tag) => boolean): L | undefined => {
    for (const one of wanted) {
      const same = known.filter(({ tag }) => tag?.language === one.language && fits(tag, one));
      const nearest = same.find(({ tag }) => tag?.region === one.region) ?? same[0];
      if (nearest) return nearest.name;
    }
    return undefined;
  };
  return find(sameScript) ?? find(() => true) ?? speaks[0];
}
