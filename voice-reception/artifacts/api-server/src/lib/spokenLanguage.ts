/** Speech-to-text used only to recognise the guest's language; its text is never stored. */
export const TRANSCRIPTION_MODEL = "gpt-transcribe";

/**
 * Works out which language Marin must answer in. The voice model alone often
 * takes a short Dutch or German question full of place names for English.
 */
export class SpokenLanguage {
  private current?: string;

  constructor(private readonly siteLocale: string) {}

  /** Returns a note for the voice model, or undefined when the language is not known yet. */
  note(transcript: string, languages: unknown): string | undefined {
    const codes = Array.isArray(languages) ? languages.map((entry) => entry?.code) : [];
    // "Ok", a name or a place name is not a change of language.
    const isPhrase = transcript.trim().split(/\s+/).length >= 3 || /[^\u0000-\u024f\s]{4,}/.test(transcript);
    if (isPhrase && codes.length === 1) this.current = this.nameOf(codes[0]) ?? this.current;
    return this.current && `The guest is speaking ${this.current}. Answer entirely in ${this.current}, with a native accent and ${this.current} number words. Do not mention this note.`;
  }

  private nameOf(code: unknown): string | undefined {
    if (typeof code !== "string" || !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(code)) return undefined;
    const sameAsSite = this.siteLocale.toLowerCase().split("-")[0] === code.toLowerCase().split("-")[0];
    try {
      return new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(sameAsSite ? this.siteLocale : code);
    } catch {
      return undefined;
    }
  }
}
