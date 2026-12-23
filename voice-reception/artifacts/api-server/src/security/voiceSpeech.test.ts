import { describe, expect, it } from "vitest";
import { SpokenTranscript, toVoiceInstructions } from "../lib/voiceSpeechRules";

describe("spoken local currency", () => {
  it("rewrites amounts for speech and restores the spelling in chunked transcripts", () => {
    expect(toVoiceInstructions("costs MZN 800–1,000 or Mt 250.")).toContain("costs 800–1,000 metti-cash or 250 metti-cash.");
    for (const text of ["Ongeveer 250 metti-cash per persoon, kom", "Um", "meet me at 5"]) {
      for (const size of [1, 3, 7, 100]) {
        const transcript = new SpokenTranscript();
        let shown = "";
        for (let i = 0; i < text.length; i += size) shown += transcript.push(text.slice(i, i + size));
        expect(shown + transcript.flush()).toBe(text.replace("metti-cash", "meticais"));
      }
    }
  });
});
