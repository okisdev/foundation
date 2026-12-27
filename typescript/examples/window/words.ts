import {
  type Code,
  codeMeaning,
  type FailureData,
  type Handlers,
  meaning,
  pickLanguage,
} from "@okisdev/foundation";

import { told } from "./calls.ts";

const english: Handlers<typeof told, string> = {
  codes: {
    no_folders: () => "No folder was added yet.",
    bad_name: ({ name }) => `“${name}” cannot be the name of a folder.`,
  },
  denied: () => "You may not do that.",
  busy: () => "That was too often. Wait a moment.",
  timeout: () => "It took too long. Try again.",
  unavailable: () => "It is not there right now. It comes back by itself.",
  refused: () => "That is not possible.",
  too_large: () => "That is too much at once.",
  broken: () => "Something is wrong with the app.",
  cancelled: () => "It was cancelled.",
};

const german: Handlers<typeof told, string> = {
  codes: {
    no_folders: () => "Noch kein Ordner angelegt.",
    bad_name: ({ name }) => `„${name}“ kann kein Ordner heißen.`,
  },
  denied: () => "Das darfst du nicht.",
  busy: () => "Das war zu oft. Warte einen Moment.",
  timeout: () => "Es hat zu lange gedauert. Versuche es noch einmal.",
  unavailable: () => "Gerade nicht erreichbar. Es kommt von selbst zurück.",
  refused: () => "Das geht nicht.",
  too_large: () => "Das ist zu viel auf einmal.",
  broken: () => "Mit der App stimmt etwas nicht.",
  cancelled: () => "Es wurde abgebrochen.",
};

const language = { en: english, de: german }[pickLanguage(["en", "de"], { preferred: navigator.languages })];

export const words = (failure: FailureData): string => meaning(failure, told, language);
export const codeWords = (code: Code): string => codeMeaning(code, told, language.codes) ?? code.code;
