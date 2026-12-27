/** Whoever asks decides how long the header is. */
const MOST = 1000;

/** The languages of the one who asked, from the header `Accept-Language`, for `pickLanguage`. A service that answers a program needs none, because it sends codes. */
export function acceptedLanguages(header: string | null | undefined): string[] {
  const text = header ?? "";
  const entries = text.slice(0, MOST).split(",");
  if (text.length > MOST) entries.pop();
  return entries
    .flatMap((entry) => {
      const [tag = "", ...parameters] = entry.split(";").map((part) => part.trim());
      const weight = parameters.find((one) => /^q=/i.test(one))?.slice(2) ?? "1";
      // `Number` also reads what is no weight, such as `0x1`.
      const wanted = /^[\d.]+$/.test(weight) ? Number(weight) : 0;
      return tag !== "" && tag !== "*" && wanted > 0 && wanted <= 1 ? [{ tag, wanted }] : [];
    })
    .toSorted((one, other) => other.wanted - one.wanted)
    .map(({ tag }) => tag);
}
