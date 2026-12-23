/**
 * How Marin says things aloud. Voice sessions only.
 *
 * The voice model reads "meticais" as "meti-ca-is" even when told otherwise, so
 * voice instructions use a sound spelling and transcripts are changed back.
 */
const SPOKEN_CURRENCY = "metti-cash";
const SPOKEN_CURRENCY_PATTERN = /me[ht]?ti[- ]?cash/gi;

const VOICE_SPEECH_RULES = `

SPOKEN LENGTH: Answer in at most two short sentences and 40 words in total. Give only the facts that answer the question and leave out side details; the guest can ask for more. Longer answers are cut off mid-sentence.

SPOKEN NUMBERS: Say every number, price, date, time and phone number with the number words of the language you are speaking, never in English inside another language. Read phone numbers one digit at a time in short groups. For example, +258 84 418 2252 in Dutch is "plus twee vijf acht, acht vier, vier een acht, twee twee vijf twee"; in German it is "plus zwei fünf acht, acht vier, vier eins acht, zwei zwei fünf zwei".

LOCAL CURRENCY: The Mozambican currency, MZN or Mt, is always spoken as "${SPOKEN_CURRENCY}", in every language, after the amount: "250 ${SPOKEN_CURRENCY}". Use exactly that word and never "meticais", "metical", "MZN" or "Mt". Its ending sounds like the English word "cash". Never tell the guest how you pronounce this or any other word.

SPOKEN LANGUAGE (highest priority, check before every reply): These instructions are in English, but that says nothing about the guest. Listen to which language the guest's latest question was spoken in and answer in that language from the first word to the last, with its native accent. This applies to the first question too, whatever language your greeting was in. If the question was "Hoe kom ik van Maputo naar jullie?", answer in Dutch; "Was kostet das?", in German; "Combien ça coûte ?", in French; "How much is it?", in English. Place names and words like "chapa" do not make a question English. Translate ordinary words such as "fishing harbour" too.`;

export function toVoiceInstructions(prompt: string): string {
  return prompt
    .replace(/\b(?:MZN|Mt) (\d[\d,]*(?:–\d[\d,]*)?)/g, `$1 ${SPOKEN_CURRENCY}`)
    + VOICE_SPEECH_RULES;
}

/** Restores the real spelling in a streamed transcript, even when the word spans several chunks. */
export class SpokenTranscript {
  private held = "";

  push(delta: string): string {
    const text = (this.held + delta).replace(SPOKEN_CURRENCY_PATTERN, "meticais");
    const tail = /m(?:e(?:[ht]?(?:t(?:i(?:[- ]?(?:c(?:a(?:s)?)?)?)?)?)?)?)?$/i.exec(text)?.[0] ?? "";
    this.held = tail;
    return text.slice(0, text.length - tail.length);
  }

  flush(): string {
    const text = this.held;
    this.held = "";
    return text;
  }
}
