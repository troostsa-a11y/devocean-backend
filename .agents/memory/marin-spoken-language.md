---
name: Marin spoken language and pronunciation
description: What makes the voice model switch language, read digits and say "meticais" correctly; read before changing voice instructions or voice model.
---

- "Meticais" must sound like "mehti cash" (owner's instruction). Pronunciation notes do not work: the model still says "meti-ca-is". Feed it the sound spelling "metti-cash" and restore "meticais" in transcripts. Not "mehti-cash": the h becomes a hard "ch" in German and Dutch.
- Prompt rules cannot make the voice model answer in the guest's language reliably: it mishears short questions full of place names as English (or Dutch as German). A separate transcription model detects the language each turn and the relay tells the model before requesting the answer, so automatic responses must stay off. Costs about half a second per turn.
- Test language with several different synthetic voices; one clip passing proves little.
- Tie any accent instruction to one language. An unconditional "East African English accent" leaked into Dutch.
- Number words need an explicit rule with a spelled-out phone number, or digits stay English.
- **Why:** owner heard all four faults in a live Dutch call (December 2026).
- **How to apply:** keep spoken answers short; the output cap covers audio, and long answers are cut off mid-sentence. Live tests share the organisation's per-minute voice token limit with guests, so run them one at a time.
