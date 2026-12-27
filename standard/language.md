# Language

A program that speaks several languages has to pick one for the person in front of it. The words themselves, plural forms, dates, and numbers are the job of the platform.

## Rules

### language.1 The person decides, then their system, then the app

- A language that the person chose in the app goes first.
- Without a choice, it is the first one of their system that the app speaks. A system names several, in the order in which the person likes them, and all of them count.
- When the app speaks none of them, it is the first language of the app.

The answer is always a language that the app speaks. What is stored is the choice and nothing else. That there is none is stored as that, and not as the language that was picked, because the system can speak another one tomorrow. A choice that the app does not speak any more counts as none.

### language.2 A language counts when the person can read it

A language is named by a tag such as `pt-BR` or `zh-Hant-HK`: the language, sometimes a script, sometimes a region. Upper and lower case mean the same, and so do `-` and `_`. What is no tag is skipped.

- The language has to be the same.
- Among several of the same language, the one with the same region goes first. Another region counts too, because someone from Portugal reads the Portuguese of Brazil better than a language they did not name.
- Another script does not count, as long as the person named something else that the app speaks. Only then does it go before the first language of the app. Chinese without a script is in the traditional one for the regions `TW`, `HK`, and `MO`, and in the simplified one everywhere else. For other languages, a script that one of the two does not name is the same.

### language.3 A request says what its person reads

A service that writes to a person takes their languages from the header `Accept-Language`: the highest `q` first, and those with the same one in their order. One with a `q` of 0, or with one that is no number from 0 to 1, is left out, and so is `*`, which names none. Whoever sends the header can make it as long as they like, so only the first 1,000 characters count, without the entry that this cuts.

A service that answers a program sends a [code](failure.md) and no words, and needs none of this.

## Cases

`pick` picks a language.

| Field | Meaning |
| --- | --- |
| `speaks` | The languages of the app, its first one first. |
| `chosen` | What the person chose in the app. Left out, they chose nothing. |
| `preferred` | The languages of their system. |
| `expect` | The language of the app. |

`accepted` reads the header of a request.

| Field | Meaning |
| --- | --- |
| `header` | What it says, or `null` when it is missing. |
| `expect` | The languages in order. |
